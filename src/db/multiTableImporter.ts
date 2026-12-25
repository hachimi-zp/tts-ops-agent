import { getDb } from "./index.js";
import {
  HEADER_ALIASES,
  cleanTextCell,
  isBlankCsvLine,
  parseCsvLine,
  resolveHeaderIndex,
  trimTrailingEmptyHeaders,
  type CanonicalField,
} from "./csvImporter.js";
import {
  addValueToCustomBucket,
  collectEventPivotMetricDefs,
  finalizeCustomBuckets,
  inspectTableSemantics,
  LedgerReconciliationTracker,
  mergeCustomBucketMaps,
  parseStrictNumberCell,
  type CandidateNumericColumn,
  type CustomMetricBucket,
  type SuggestedEventPivot,
} from "./eventPivot.js";
import { safeUpsertUsageRows } from "./safeUpsert.js";
import {
  generateBatchId,
  recordImportBatch,
  savePreImportBatchSnapshot,
} from "./importBatchService.js";
import { inferPeriodFromFileName, normalizePeriodLabel } from "../rules/weekUtils.js";
import {
  clearCustomMetricDefinitions,
  MAX_CUSTOM_METRICS,
  saveCustomMetricDefinitions,
} from "../rules/customMetricsService.js";
import type {
  CustomMetricColumnConfig,
  CustomMetricDefinition,
  EventPivotConfig,
  EventValueMapping,
  ImportQualityReport,
  ImportRowIssue,
} from "../types.js";

export type MultiTableRole = "auto" | "dimension" | "fact";
export type MultiTableJoinStrategy = "fact_left" | "inner";

export interface MultiTableSourceInput {
  tableName: string;
  csvText: string;
  role?: MultiTableRole;
  joinKeyColumn?: string;
  periodColumn?: string;
  defaultPeriod?: string;
  columnMapping?: Partial<Record<CanonicalField, string>>;
  customMetricColumns?: CustomMetricColumnConfig[];
  eventPivot?: EventPivotConfig;
  aggregateDuplicates?: boolean;
}

export interface MultiTableImportOptions {
  tables: MultiTableSourceInput[];
  joinStrategy?: MultiTableJoinStrategy;
  mode?: "upsert" | "replace";
}

export interface InspectedCsvTable {
  tableName: string;
  headers: string[];
  rowCount: number;
  suggestedRole: "dimension" | "fact";
  suggestedJoinKey: string;
  suggestedPeriodColumn: string;
  suggestedDefaultPeriod?: string;
  joinKeyWarning?: string;
  detectedMapping: Partial<Record<CanonicalField, string>>;
  candidateNumericColumns: CandidateNumericColumn[];
  suggestedEventPivot?: SuggestedEventPivot;
  sampleRows: Array<Record<string, string>>;
}

export interface MergedUsageRecord {
  id: string;
  name: string;
  owner: string;
  segment: string;
  period: string;
  usage: number;
  outcome: number;
  submitted: number;
  failed: number;
  succeeded: number;
  adopted: number;
  custom_metrics?: Record<string, number>;
}

export interface MultiTableSummaryItem {
  tableName: string;
  role: "dimension" | "fact";
  joinKeyColumn: string;
  periodColumn: string | null;
  parsedRows: number;
  mappedFields: CanonicalField[];
}

export interface MultiTablePreviewResult {
  dimensionOnlyUpdate: boolean;
  joinStrategy: MultiTableJoinStrategy;
  tableSummaries: MultiTableSummaryItem[];
  mergedRowCount: number;
  uniqueEntities: number;
  periods: string[];
  matchedEntityCount: number;
  matchRatePct: number | null;
  unmatchedFactIds: string[];
  unmatchedDimensionIds: string[];
  previewRows: MergedUsageRecord[];
  warnings: string[];
  quality?: ImportQualityReport;
}

export interface MultiTableImportResult extends MultiTablePreviewResult {
  mode: "upsert" | "replace";
  importedRows: number;
  updatedExistingRows: number;
  batchId?: string;
}

const ALL_CANONICAL_FIELDS: CanonicalField[] = [
  "id",
  "name",
  "owner",
  "segment",
  "period",
  "usage",
  "outcome",
  "submitted",
  "failed",
  "succeeded",
  "adopted",
];

const NUMERIC_FIELDS: Array<
  "usage" | "outcome" | "submitted" | "failed" | "succeeded" | "adopted"
> = ["usage", "outcome", "submitted", "failed", "succeeded", "adopted"];

function splitNonEmptyCsvLines(csvText: string): string[] {
  return csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => !isBlankCsvLine(l));
}

function isLowQualityPlaceholderIdColumn(
  dataLines: string[],
  idColIdx: number,
  nameColIdx: number
): boolean {
  if (idColIdx < 0 || nameColIdx < 0 || idColIdx === nameColIdx || dataLines.length === 0) {
    return false;
  }
  const sampleN = Math.min(dataLines.length, 100);
  let placeholderCount = 0;
  const nameUniq = new Set<string>();
  for (let i = 0; i < sampleN; i++) {
    const cols = parseCsvLine(dataLines[i]);
    const idVal = cleanTextCell(cols[idColIdx], "");
    if (!idVal || idVal === "0" || idVal === "-") placeholderCount++;
    const nVal = cleanTextCell(cols[nameColIdx], "");
    if (nVal) nameUniq.add(nVal.toLowerCase());
  }
  return placeholderCount / sampleN >= 0.5 && nameUniq.size / sampleN >= 0.6;
}

function findHeaderColumnIndex(headers: string[], columnName: string): number {
  const target = columnName.replace(/^\uFEFF/, "").trim().toLowerCase();
  if (!target) return -1;
  return headers.findIndex((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase() === target);
}

/**
 * 轻量探测单张 CSV 的表头、推荐主键、自动识别角色（维度表 vs 事实表）及前 3 行样例
 */
export function inspectCsvTableSchema(
  csvText: string,
  tableName = "table.csv"
): InspectedCsvTable {
  const lines = splitNonEmptyCsvLines(csvText);
  if (lines.length < 1) {
    throw new Error(`表「${tableName}」内容为空`);
  }

  const headers = trimTrailingEmptyHeaders(
    parseCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, "").trim())
  );
  if (headers.length === 0 || headers.every((h) => !h)) {
    throw new Error(`表「${tableName}」未检测到有效表头`);
  }

  const colIdx = resolveHeaderIndex(headers);
  const dataLines = lines.slice(1);
  let joinKeyWarning: string | undefined;

  if (isLowQualityPlaceholderIdColumn(dataLines, colIdx.id, colIdx.name)) {
    joinKeyWarning = `检测到「${headers[colIdx.id]}」列超过 50% 为占位值 0 或空值，已自动改荐高唯一性列「${headers[colIdx.name]}」作为关联主键`;
    colIdx.id = colIdx.name;
  }

  const detectedMapping: Partial<Record<CanonicalField, string>> = {};
  for (const field of ALL_CANONICAL_FIELDS) {
    if (colIdx[field] >= 0) {
      detectedMapping[field] = headers[colIdx[field]];
    }
  }

  const hasMetrics = NUMERIC_FIELDS.some((f) => colIdx[f] >= 0);
  const suggestedJoinKey =
    colIdx.id >= 0
      ? headers[colIdx.id]
      : colIdx.name >= 0
      ? headers[colIdx.name]
      : headers[0] || "";
  const suggestedPeriodColumn =
    colIdx.period >= 0 ? headers[colIdx.period] : "";
  const suggestedDefaultPeriod =
    colIdx.period === -1 && hasMetrics
      ? inferPeriodFromFileName(tableName) || undefined
      : undefined;
  const suggestedRole: "dimension" | "fact" =
    colIdx.period >= 0 || Boolean(suggestedDefaultPeriod) ? "fact" : "dimension";

  const semantics = inspectTableSemantics(headers, dataLines, colIdx);
  const sampleRows: Array<Record<string, string>> = [];
  for (let i = 1; i < Math.min(lines.length, 4); i++) {
    const cols = parseCsvLine(lines[i]);
    const rowObj: Record<string, string> = {};
    headers.forEach((h, idx) => {
      rowObj[h] = cols[idx] ?? "";
    });
    sampleRows.push(rowObj);
  }

  return {
    tableName,
    headers,
    rowCount: Math.max(0, lines.length - 1),
    suggestedRole,
    suggestedJoinKey,
    suggestedPeriodColumn,
    suggestedDefaultPeriod,
    joinKeyWarning,
    detectedMapping,
    candidateNumericColumns: semantics.candidateNumericColumns,
    suggestedEventPivot: semantics.suggestedEventPivot,
    sampleRows,
  };
}

interface ResolvedCustomMetricSpec {
  idx: number;
  def: CustomMetricDefinition;
}

interface ResolvedEventPivotSpec {
  eventColIdx: number;
  amountColIdx: number;
  mappingByVal: Map<string, EventValueMapping>;
  hasFailAction: boolean;
  metricDefs: CustomMetricDefinition[];
}

interface ParsedTableBundle {
  tableName: string;
  headers: string[];
  role: "dimension" | "fact";
  joinKeyHeader: string;
  periodHeader: string | null;
  defaultPeriod: string | null;
  bundleWarnings: string[];
  presentFields: Set<CanonicalField>;
  colIdx: Record<CanonicalField, number>;
  customMetricSpecs: ResolvedCustomMetricSpec[];
  eventPivotSpec: ResolvedEventPivotSpec | null;
  aggregateDuplicates: boolean;
  dataLines: string[];
}

function resolveTableBundle(source: MultiTableSourceInput): ParsedTableBundle {
  const tableName = source.tableName?.trim() || "未命名表.csv";
  const lines = splitNonEmptyCsvLines(source.csvText || "");
  if (lines.length < 2) {
    throw new Error(`表「${tableName}」至少需要包含表头行和 1 行数据记录。`);
  }

  const headers = trimTrailingEmptyHeaders(
    parseCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, "").trim())
  );
  const colIdx = resolveHeaderIndex(headers);
  const dataLines = lines.slice(1);
  const bundleWarnings: string[] = [];

  // 应用显式字段映射覆盖
  if (source.columnMapping) {
    for (const field of ALL_CANONICAL_FIELDS) {
      const mappedColName = source.columnMapping[field];
      if (!mappedColName) continue;
      const idx = findHeaderColumnIndex(headers, mappedColName);
      if (idx === -1) {
        throw new Error(
          `表「${tableName}」找不到映射列「${mappedColName}」（用于字段 ${field}）。可用列：${headers.join(", ")}`
        );
      }
      colIdx[field] = idx;
    }
  }

  // 应用显式关联主键列备注
  const hasExplicitJoinKey = Boolean(source.joinKeyColumn && source.joinKeyColumn.trim());
  if (hasExplicitJoinKey) {
    const idx = findHeaderColumnIndex(headers, source.joinKeyColumn!);
    if (idx === -1) {
      throw new Error(
        `表「${tableName}」找不到指定的主键列「${source.joinKeyColumn}」。可用列：${headers.join(", ")}`
      );
    }
    colIdx.id = idx;
  } else if (isLowQualityPlaceholderIdColumn(dataLines, colIdx.id, colIdx.name)) {
    bundleWarnings.push(
      `表「${tableName}」的「${headers[colIdx.id]}」列超过 50% 为占位值 0 或空值，已自动改用「${headers[colIdx.name]}」作为关联主键`
    );
    colIdx.id = colIdx.name;
  }

  // 应用显式周期列备注
  if (source.periodColumn && source.periodColumn.trim()) {
    const idx = findHeaderColumnIndex(headers, source.periodColumn);
    if (idx === -1) {
      throw new Error(
        `表「${tableName}」找不到指定的周期列「${source.periodColumn}」。可用列：${headers.join(", ")}`
      );
    }
    colIdx.period = idx;
  }

  if (colIdx.id === -1 && colIdx.name >= 0) {
    colIdx.id = colIdx.name;
    bundleWarnings.push(`表「${tableName}」未检测到独立 ID 列，已使用「${headers[colIdx.name]}」作为关联主键`);
  }

  if (colIdx.id === -1) {
    throw new Error(
      `表「${tableName}」无法自动识别关联主键列（支持 ${HEADER_ALIASES.id.slice(0, 6).join("/")} 等），请手动指定该表的关联主键列。`
    );
  }

  // 解析自定义指标列（每表最多取前 6 个）
  const customMetricSpecs: ResolvedCustomMetricSpec[] = [];
  if (Array.isArray(source.customMetricColumns)) {
    for (const cfg of source.customMetricColumns) {
      if (customMetricSpecs.length >= MAX_CUSTOM_METRICS) break;
      const idx = findHeaderColumnIndex(headers, cfg.columnName);
      if (idx === -1) continue;
      const key = (cfg.key || cfg.label || headers[idx]).trim();
      if (!key) continue;
      customMetricSpecs.push({
        idx,
        def: {
          key,
          label: (cfg.label || key).trim(),
          unit: (cfg.unit || "").trim(),
          aggregation: cfg.aggregation || "sum",
        },
      });
    }
  }

  // 解析原始流水自动算账配置（Event Pivot）
  let eventPivotSpec: ResolvedEventPivotSpec | null = null;
  if (source.eventPivot?.enabled) {
    const eventColIdx = findHeaderColumnIndex(headers, source.eventPivot.eventTypeColumn);
    if (eventColIdx === -1) {
      throw new Error(
        `表「${tableName}」启用了流水自动算账，但找不到事件/状态列「${source.eventPivot.eventTypeColumn}」。可用列：${headers.join(", ")}`
      );
    }
    const amountColIdx = source.eventPivot.amountColumn
      ? findHeaderColumnIndex(headers, source.eventPivot.amountColumn)
      : colIdx.usage;
    const mappingByVal = new Map<string, EventValueMapping>();
    let hasFailAction = false;
    for (const m of source.eventPivot.valueMappings || []) {
      const k = m.value.trim().toLowerCase();
      if (!k) continue;
      mappingByVal.set(k, m);
      if (m.action === "rollback_and_fail" || m.action === "fail_only") {
        hasFailAction = true;
      }
    }
    eventPivotSpec = {
      eventColIdx,
      amountColIdx,
      mappingByVal,
      hasFailAction,
      metricDefs: collectEventPivotMetricDefs(source.eventPivot.valueMappings || []),
    };
  }

  const hasMetrics =
    NUMERIC_FIELDS.some((f) => colIdx[f] >= 0) ||
    customMetricSpecs.length > 0 ||
    Boolean(eventPivotSpec);
  let defaultPeriod: string | null = null;
  if (colIdx.period === -1) {
    if (source.defaultPeriod && source.defaultPeriod.trim()) {
      defaultPeriod = normalizePeriodLabel(source.defaultPeriod.trim()).period;
    } else if (hasMetrics && source.role !== "dimension") {
      const inferred = inferPeriodFromFileName(tableName);
      if (inferred) {
        defaultPeriod = inferred;
        bundleWarnings.push(`表「${tableName}」无周期列，已从表名自动推断周期「${inferred}」`);
      }
    }
  }

  const resolvedRole: "dimension" | "fact" =
    source.role === "dimension" || source.role === "fact"
      ? source.role
      : colIdx.period >= 0 || Boolean(defaultPeriod)
      ? "fact"
      : "dimension";

  if (resolvedRole === "fact" && colIdx.period === -1 && !defaultPeriod) {
    throw new Error(
      `表「${tableName}」被指定为事实指标表，但缺少周期列（如 period / week_label / 周次），且未提供 defaultPeriod。`
    );
  }

  const presentFields = new Set<CanonicalField>();
  for (const field of ALL_CANONICAL_FIELDS) {
    if (colIdx[field] >= 0) {
      presentFields.add(field);
    }
  }
  if (eventPivotSpec) {
    for (const m of eventPivotSpec.mappingByVal.values()) {
      if (m.action === "usage_and_submit") {
        presentFields.add("usage");
        presentFields.add("submitted");
      } else if (m.action === "rollback_and_fail") {
        presentFields.add("usage");
        presentFields.add("failed");
      } else if (m.action === "submit_only") {
        presentFields.add("submitted");
      } else if (m.action === "success_only") {
        presentFields.add("succeeded");
      } else if (m.action === "fail_only") {
        presentFields.add("failed");
      } else if (m.action === "adopt_only") {
        presentFields.add("adopted");
      } else if (m.action === "outcome_only") {
        presentFields.add("outcome");
      }
    }
  }

  return {
    tableName,
    headers,
    role: resolvedRole,
    joinKeyHeader: headers[colIdx.id],
    periodHeader: colIdx.period >= 0 ? headers[colIdx.period] : defaultPeriod ? `(默认:${defaultPeriod})` : null,
    defaultPeriod,
    bundleWarnings,
    presentFields,
    colIdx,
    customMetricSpecs,
    eventPivotSpec,
    aggregateDuplicates: source.aggregateDuplicates !== false,
    dataLines,
  };
}

interface DimensionRecord {
  canonicalId: string;
  name?: string;
  owner?: string;
  segment?: string;
}

interface FactAccumulator {
  normId: string;
  canonicalId: string;
  period: string;
  name?: string;
  owner?: string;
  segment?: string;
  usage: number;
  rollbackDeduction: number;
  outcome: number;
  submitted: number;
  failed: number;
  succeeded: number;
  adopted: number;
  sourceTable: string;
  firstRowNumber: number;
  customBuckets: Record<string, CustomMetricBucket>;
}

interface ComputedMultiTablePlan {
  preview: MultiTablePreviewResult;
  mergedRows: MergedUsageRecord[];
  dimensionMap: Map<string, DimensionRecord>;
  customMetricDefinitions: CustomMetricDefinition[];
  allPresentFields: Set<CanonicalField>;
}

function buildMultiTablePlan(options: MultiTableImportOptions): ComputedMultiTablePlan {
  if (!Array.isArray(options.tables) || options.tables.length === 0) {
    throw new Error("请至少提供 1 张 CSV 表进行导入。");
  }

  const joinStrategy: MultiTableJoinStrategy =
    options.joinStrategy === "inner" ? "inner" : "fact_left";

  const bundles = options.tables.map(resolveTableBundle);
  const warnings: string[] = [];
  for (const b of bundles) {
    warnings.push(...b.bundleWarnings);
  }
  const tableSummaries: MultiTableSummaryItem[] = [];

  const dimensionMap = new Map<string, DimensionRecord>();
  const factMap = new Map<string, FactAccumulator>();
  const allPresentFields = new Set<CanonicalField>();
  for (const b of bundles) {
    for (const f of b.presentFields) allPresentFields.add(f);
  }

  let totalSourceRows = 0;
  let totalSkippedRows = 0;
  let missingCellCount = 0;
  let invalidNumberCount = 0;
  let negativeNumberCount = 0;
  let totalIssueCount = 0;
  const rowIssues: ImportRowIssue[] = [];
  const pushIssue = (issue: ImportRowIssue) => {
    totalIssueCount++;
    if (rowIssues.length < 100) {
      rowIssues.push(issue);
    }
  };
  const hasAnyEventPivot = bundles.some((b) => b.role === "fact" && Boolean(b.eventPivotSpec));
  const reconciliationTracker = hasAnyEventPivot ? new LedgerReconciliationTracker() : null;

  const cleanCell = (raw: string | undefined): string => cleanTextCell(raw, "");

  // 1. 解析维度表
  for (const b of bundles.filter((item) => item.role === "dimension")) {
    totalSourceRows += b.dataLines.length;
    let parsedCount = 0;
    let skippedDimRows = 0;
    const skippedDimSamples: number[] = [];
    for (let i = 0; i < b.dataLines.length; i++) {
      const rowNumber = i + 2;
      const cols = parseCsvLine(b.dataLines[i]);
      const rawId = cleanCell(cols[b.colIdx.id]);
      if (!rawId) {
        skippedDimRows++;
        totalSkippedRows++;
        if (skippedDimSamples.length < 3) skippedDimSamples.push(rowNumber);
        pushIssue({
          tableName: b.tableName,
          rowNumber,
          columnName: b.joinKeyHeader,
          rawValue: cols[b.colIdx.id] || "",
          severity: "error",
          code: "MISSING_KEY_OR_PERIOD",
          message: "维度表该行缺少关联主键值",
          resolution: "已跳过该行，未参与关联",
        });
        continue;
      }
      parsedCount++;
      const normId = rawId.toLowerCase();
      const existing = dimensionMap.get(normId) || { canonicalId: rawId };
      const dimName = b.colIdx.name >= 0 ? cleanCell(cols[b.colIdx.name]) : "";
      const dimOwner = b.colIdx.owner >= 0 ? cleanCell(cols[b.colIdx.owner]) : "";
      const dimSegment = b.colIdx.segment >= 0 ? cleanCell(cols[b.colIdx.segment]) : "";
      if (dimName) existing.name = dimName;
      if (dimOwner) existing.owner = dimOwner;
      if (dimSegment) existing.segment = dimSegment;
      dimensionMap.set(normId, existing);
    }
    if (skippedDimRows > 0) {
      warnings.push(
        `维度表「${b.tableName}」共 ${skippedDimRows} 行缺少主键值已跳过（示例：第 ${skippedDimSamples.join("、")} 行）`
      );
    }

    tableSummaries.push({
      tableName: b.tableName,
      role: b.role,
      joinKeyColumn: b.joinKeyHeader,
      periodColumn: b.periodHeader,
      parsedRows: parsedCount,
      mappedFields: Array.from(b.presentFields),
    });
  }

  // 2. 解析并合并所有事实表（先表内聚合，再跨表按存在字段合并，互不覆盖缺失列）
  let dateBucketedTotal = 0;
  let eventPivotTotal = 0;
  const collectedMetricDefs: CustomMetricDefinition[] = [];
  for (const b of bundles.filter((item) => item.role === "fact")) {
    totalSourceRows += b.dataLines.length;
    for (const cs of b.customMetricSpecs) collectedMetricDefs.push(cs.def);
    if (b.eventPivotSpec) collectedMetricDefs.push(...b.eventPivotSpec.metricDefs);

    let parsedCount = 0;
    let skippedFactRows = 0;
    const skippedFactSamples: number[] = [];
    const localRows = new Map<string, FactAccumulator>();

    const parseBundleNum = (
      rawVal: string | undefined,
      rowNumber: number,
      entityId: string,
      fieldIdx: number
    ): number => {
      if (fieldIdx < 0) return 0;
      const parsed = parseStrictNumberCell(rawVal);
      if (parsed.status === "missing") {
        missingCellCount++;
        return 0;
      }
      if (parsed.status === "invalid") {
        invalidNumberCount++;
        pushIssue({
          tableName: b.tableName,
          rowNumber,
          entityId,
          columnName: b.headers[fieldIdx],
          rawValue: parsed.raw,
          severity: "warning",
          code: "INVALID_NUMBER",
          message: `列「${b.headers[fieldIdx]}」包含无法识别的非数字文本「${parsed.raw}」`,
          resolution: "已按 0 处理，建议核对原表单元格",
        });
        return 0;
      }
      if (parsed.status === "negative") {
        negativeNumberCount++;
        pushIssue({
          tableName: b.tableName,
          rowNumber,
          entityId,
          columnName: b.headers[fieldIdx],
          rawValue: parsed.raw,
          severity: "warning",
          code: "NEGATIVE_NUMBER",
          message: `列「${b.headers[fieldIdx]}」出现负数「${parsed.raw}」`,
          resolution: "普通汇总表非负字段已按 0 处理（若是流水扣费请开启「原始流水自动算账」）",
        });
        return 0;
      }
      return Math.round(parsed.value);
    };

    for (let i = 0; i < b.dataLines.length; i++) {
      const rowNumber = i + 2;
      const cols = parseCsvLine(b.dataLines[i]);
      const rawId = cleanCell(cols[b.colIdx.id]);
      const rawPeriod =
        b.colIdx.period >= 0 ? cleanCell(cols[b.colIdx.period]) : b.defaultPeriod || "";
      if (!rawId || !rawPeriod) {
        skippedFactRows++;
        totalSkippedRows++;
        if (skippedFactSamples.length < 3) skippedFactSamples.push(rowNumber);
        pushIssue({
          tableName: b.tableName,
          rowNumber,
          entityId: rawId || undefined,
          columnName: !rawId ? b.joinKeyHeader : b.periodHeader || "period",
          rawValue: !rawId ? cols[b.colIdx.id] || "" : cols[b.colIdx.period] || "",
          severity: "error",
          code: "MISSING_KEY_OR_PERIOD",
          message: !rawId ? "缺少关联主键(ID)" : "缺少统计周期/日期",
          resolution: "已跳过该行，未入库",
        });
        continue;
      }
      const normPeriod = normalizePeriodLabel(rawPeriod);
      const period = normPeriod.period;
      if (normPeriod.convertedFromDate) {
        dateBucketedTotal++;
      } else if (!normPeriod.isValidIsoWeek) {
        pushIssue({
          tableName: b.tableName,
          rowNumber,
          entityId: rawId,
          columnName: b.periodHeader || "period",
          rawValue: rawPeriod,
          severity: "warning",
          code: "INVALID_PERIOD",
          message: `周期「${rawPeriod}」非标准 ISO 周次或日期格式`,
          resolution: "已按原文本保留，可能影响周环比计算",
        });
        if (warnings.length < 25) {
          warnings.push(
            `事实表「${b.tableName}」第 ${rowNumber} 行 (${rawId}) 周期 "${rawPeriod}" 非标准 ISO 周次或日期格式`
          );
        }
      }
      parsedCount++;

      const normId = rawId.toLowerCase();
      const key = `${normId}::${period}`;
      let target = localRows.get(key);

      const rowName = b.colIdx.name >= 0 ? cleanCell(cols[b.colIdx.name]) || undefined : undefined;
      const rowOwner = b.colIdx.owner >= 0 ? cleanCell(cols[b.colIdx.owner]) || undefined : undefined;
      const rowSegment = b.colIdx.segment >= 0 ? cleanCell(cols[b.colIdx.segment]) || undefined : undefined;

      const vals = {
        usage: 0,
        rollbackDeduction: 0,
        outcome: 0,
        submitted: 0,
        failed: 0,
        succeeded: 0,
        adopted: 0,
      };
      const rowCustomBuckets: Record<string, CustomMetricBucket> = {};

      if (b.eventPivotSpec && reconciliationTracker) {
        eventPivotTotal++;
        reconciliationTracker.totalLedgerRows++;
        const rawEvtCell = cleanCell(cols[b.eventPivotSpec.eventColIdx]);
        const evtVal = rawEvtCell.toLowerCase();
        const mapped = b.eventPivotSpec.mappingByVal.get(evtVal);

        let amt = 0;
        if (b.eventPivotSpec.amountColIdx >= 0) {
          const parsedAmt = parseStrictNumberCell(cols[b.eventPivotSpec.amountColIdx]);
          if (parsedAmt.status === "missing") {
            missingCellCount++;
          } else if (parsedAmt.status === "invalid") {
            invalidNumberCount++;
            pushIssue({
              tableName: b.tableName,
              rowNumber,
              entityId: rawId,
              columnName: b.headers[b.eventPivotSpec.amountColIdx],
              rawValue: parsedAmt.raw,
              severity: "warning",
              code: "INVALID_NUMBER",
              message: `流水金额列「${b.headers[b.eventPivotSpec.amountColIdx]}」出现非法文本「${parsedAmt.raw}」`,
              resolution: "已按 0 记账，请核对原流水金额",
            });
          } else if (parsedAmt.status === "negative") {
            amt = Math.abs(Math.round(parsedAmt.value));
            reconciliationTracker.absConvertedCount++;
          } else {
            amt = Math.round(parsedAmt.value);
          }
        }

        if (!mapped) {
          reconciliationTracker.recordUnmapped(rawEvtCell);
          pushIssue({
            tableName: b.tableName,
            rowNumber,
            entityId: rawId,
            columnName: b.headers[b.eventPivotSpec.eventColIdx],
            rawValue: rawEvtCell || "(空)",
            severity: "warning",
            code: "UNMAPPED_EVENT",
            message: `流水状态「${rawEvtCell || "(空)"}」未命中任何算账规则`,
            resolution: "该条流水未计入任何指标，建议补充映射规则",
          });
        } else if (mapped.action === "ignore") {
          reconciliationTracker.ignoredRows++;
        } else {
          reconciliationTracker.accountedRows++;
          switch (mapped.action) {
            case "usage_and_submit":
              vals.usage = amt;
              vals.submitted = 1;
              reconciliationTracker.grossDeductAmount += amt;
              break;
            case "rollback_and_fail":
              vals.failed = 1;
              vals.rollbackDeduction = amt;
              reconciliationTracker.rollbackAmount += amt;
              break;
            case "submit_only":
              vals.submitted = 1;
              break;
            case "success_only":
              vals.succeeded = 1;
              break;
            case "fail_only":
              vals.failed = 1;
              break;
            case "adopt_only":
              vals.adopted = 1;
              break;
            case "outcome_only":
              vals.outcome = amt;
              reconciliationTracker.outcomeAmount += amt;
              break;
            case "custom_metric_sum":
              if (mapped.customMetricKey?.trim()) {
                addValueToCustomBucket(rowCustomBuckets, mapped.customMetricKey.trim(), amt, "sum");
                reconciliationTracker.customSumAmount += amt;
              }
              break;
            case "custom_metric_count":
              if (mapped.customMetricKey?.trim()) {
                addValueToCustomBucket(rowCustomBuckets, mapped.customMetricKey.trim(), 1, "sum");
              }
              break;
          }
        }
      } else {
        vals.usage = parseBundleNum(cols[b.colIdx.usage], rowNumber, rawId, b.colIdx.usage);
        vals.outcome = parseBundleNum(cols[b.colIdx.outcome], rowNumber, rawId, b.colIdx.outcome);
        vals.submitted = parseBundleNum(cols[b.colIdx.submitted], rowNumber, rawId, b.colIdx.submitted);
        vals.failed = parseBundleNum(cols[b.colIdx.failed], rowNumber, rawId, b.colIdx.failed);
        vals.succeeded = parseBundleNum(cols[b.colIdx.succeeded], rowNumber, rawId, b.colIdx.succeeded);
        vals.adopted = parseBundleNum(cols[b.colIdx.adopted], rowNumber, rawId, b.colIdx.adopted);
      }

      for (const cs of b.customMetricSpecs) {
        const parsedCm = parseStrictNumberCell(cols[cs.idx]);
        if (parsedCm.status === "missing") {
          missingCellCount++;
          continue;
        }
        if (parsedCm.status === "invalid") {
          invalidNumberCount++;
          pushIssue({
            tableName: b.tableName,
            rowNumber,
            entityId: rawId,
            columnName: b.headers[cs.idx],
            rawValue: parsedCm.raw,
            severity: "warning",
            code: "INVALID_NUMBER",
            message: `自定义指标列「${b.headers[cs.idx]}」出现非数字文本「${parsedCm.raw}」`,
            resolution: "已跳过该单元格，不计入求和或均值分母",
          });
          continue;
        }
        addValueToCustomBucket(rowCustomBuckets, cs.def.key, parsedCm.value, cs.def.aggregation);
      }

      if (!target) {
        target = {
          normId,
          canonicalId: rawId,
          period,
          name: rowName,
          owner: rowOwner,
          segment: rowSegment,
          ...vals,
          sourceTable: b.tableName,
          firstRowNumber: rowNumber,
          customBuckets: rowCustomBuckets,
        };
        localRows.set(key, target);
      } else if (b.aggregateDuplicates || Boolean(b.eventPivotSpec)) {
        if (rowName) target.name = rowName;
        if (rowOwner) target.owner = rowOwner;
        if (rowSegment) target.segment = rowSegment;
        for (const nf of NUMERIC_FIELDS) {
          if (b.presentFields.has(nf)) {
            target[nf] += vals[nf];
          }
        }
        target.rollbackDeduction += vals.rollbackDeduction;
        mergeCustomBucketMaps(target.customBuckets, rowCustomBuckets);
      } else {
        localRows.set(key, {
          normId,
          canonicalId: rawId,
          period,
          name: rowName || target.name,
          owner: rowOwner || target.owner,
          segment: rowSegment || target.segment,
          ...vals,
          sourceTable: b.tableName,
          firstRowNumber: rowNumber,
          customBuckets: rowCustomBuckets,
        });
      }
    }

    // 将单表聚合结果增量并入全局 factMap（严格只写入本表存在的列）
    for (const [key, local] of localRows.entries()) {
      const globalRec = factMap.get(key);
      if (!globalRec) {
        factMap.set(key, { ...local, customBuckets: { ...local.customBuckets } });
      } else {
        if (b.presentFields.has("name") && local.name) globalRec.name = local.name;
        if (b.presentFields.has("owner") && local.owner) globalRec.owner = local.owner;
        if (b.presentFields.has("segment") && local.segment) globalRec.segment = local.segment;
        for (const nf of NUMERIC_FIELDS) {
          if (b.presentFields.has(nf)) {
            if (b.aggregateDuplicates || Boolean(b.eventPivotSpec)) {
              globalRec[nf] += local[nf];
            } else {
              globalRec[nf] = local[nf];
            }
          }
        }
        globalRec.rollbackDeduction += local.rollbackDeduction;
        mergeCustomBucketMaps(globalRec.customBuckets, local.customBuckets);
      }
    }

    if (skippedFactRows > 0) {
      warnings.push(
        `事实表「${b.tableName}」共 ${skippedFactRows} 行缺少主键或周期字段已跳过（示例：第 ${skippedFactSamples.join("、")} 行）`
      );
    }

    tableSummaries.push({
      tableName: b.tableName,
      role: b.role,
      joinKeyColumn: b.joinKeyHeader,
      periodColumn: b.periodHeader,
      parsedRows: parsedCount,
      mappedFields: Array.from(b.presentFields),
    });
  }

  if (eventPivotTotal > 0) {
    warnings.unshift(`已按流水事件列自动算账 ${eventPivotTotal} 条原始记录并汇总为周级指标`);
  }
  if (dateBucketedTotal > 0) {
    warnings.unshift(`已自动将 ${dateBucketedTotal} 行自然日期归桶为标准 ISO 周次并按同周聚合`);
  }

  // 3. 特殊场景：仅上传了维度表（用于按主键批量更新已有主体的名称 / 负责人）
  if (factMap.size === 0 && dimensionMap.size > 0) {
    const db = getDb();
    const existingIdsRows = db
      .prepare("SELECT DISTINCT id, name, owner, segment FROM usage_metrics_weekly")
      .all() as unknown as Array<{ id: string; name: string; owner: string; segment: string }>;
    const existingByNorm = new Map<string, { id: string; name: string; owner: string; segment: string }>();
    for (const r of existingIdsRows) {
      existingByNorm.set(r.id.toLowerCase(), r);
    }

    const previewRows: MergedUsageRecord[] = [];
    const unmatchedDimensionIds: string[] = [];
    let matchedCount = 0;

    for (const [normId, dim] of dimensionMap.entries()) {
      const ex = existingByNorm.get(normId);
      if (ex) {
        matchedCount++;
        previewRows.push({
          id: ex.id,
          name: dim.name || ex.name,
          owner: dim.owner || ex.owner,
          segment: dim.segment || ex.segment || "Standard",
          period: "(更新历史周期)",
          usage: 0,
          outcome: 0,
          submitted: 0,
          failed: 0,
          succeeded: 0,
          adopted: 0,
        });
      } else {
        unmatchedDimensionIds.push(dim.canonicalId);
      }
    }

    return {
      dimensionMap,
      mergedRows: [],
      customMetricDefinitions: [],
      allPresentFields,
      preview: {
        dimensionOnlyUpdate: true,
        joinStrategy,
        tableSummaries,
        mergedRowCount: matchedCount,
        uniqueEntities: dimensionMap.size,
        periods: [],
        matchedEntityCount: matchedCount,
        matchRatePct:
          dimensionMap.size > 0
            ? Number(((matchedCount / dimensionMap.size) * 100).toFixed(1))
            : null,
        unmatchedFactIds: [],
        unmatchedDimensionIds: unmatchedDimensionIds.slice(0, 30),
        previewRows: previewRows.slice(0, 10),
        warnings: warnings.slice(0, 15),
        quality: {
          totalSourceRows,
          parsedRows: totalSourceRows - totalSkippedRows,
          skippedRows: totalSkippedRows,
          missingCellCount,
          invalidNumberCount,
          negativeNumberCount,
          protectedFields: [],
          insertedRows: 0,
          updatedRows: matchedCount,
          totalIssueCount,
          rowIssues,
          reconciliation: null,
        },
      },
    };
  }

  // 4. 标准多表 Join：将事实表与维度表按归一化主键合并，并执行漏斗一致性校验
  const hasDimensions = dimensionMap.size > 0;
  const mergedRows: MergedUsageRecord[] = [];
  const unmatchedFactIdSet = new Set<string>();
  const matchedDimIdSet = new Set<string>();
  const allFactNormIds = new Set<string>();

  for (const fact of factMap.values()) {
    allFactNormIds.add(fact.normId);
    const dim = dimensionMap.get(fact.normId);

    if (hasDimensions) {
      if (dim) {
        matchedDimIdSet.add(fact.normId);
      } else {
        unmatchedFactIdSet.add(fact.canonicalId);
        if (joinStrategy === "inner") {
          continue;
        }
      }
    }

    const finalId = dim?.canonicalId || fact.canonicalId;
    const finalName = dim?.name || fact.name || finalId;
    const finalOwner = dim?.owner || fact.owner || "未分配";
    const finalSegment = dim?.segment || fact.segment || "Standard";

    let submitted = fact.submitted;
    let failed = fact.failed;
    let succeeded = fact.succeeded;
    let adopted = fact.adopted;

    const hasExplicitFailedField = bundles.some(
      (b) => b.role === "fact" && (b.presentFields.has("failed") || Boolean(b.eventPivotSpec?.hasFailAction))
    );
    if (submitted > 0 && !hasExplicitFailedField && succeeded > 0 && succeeded <= submitted) {
      failed = submitted - succeeded;
    } else if (submitted > 0 && succeeded === 0 && failed <= submitted) {
      succeeded = submitted - failed;
    } else if (submitted === 0 && (succeeded > 0 || failed > 0)) {
      submitted = succeeded + failed;
    } else if (submitted > 0 && failed > submitted) {
      pushIssue({
        tableName: fact.sourceTable,
        rowNumber: fact.firstRowNumber,
        entityId: finalId,
        columnName: "failed",
        rawValue: `${failed}/${submitted}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `失败数(${failed})大于发起数(${submitted})`,
        resolution: `失败数已截断为 ${submitted}，成功数置 0`,
      });
      if (warnings.length < 25) {
        warnings.push(
          `合并记录 (${finalId}/${fact.period}) 失败数(${failed})大于发起数(${submitted})，已自动截断为 ${submitted}`
        );
      }
      failed = submitted;
      succeeded = 0;
    } else if (submitted > 0 && failed + succeeded > submitted) {
      const corrected = failed + succeeded;
      pushIssue({
        tableName: fact.sourceTable,
        rowNumber: fact.firstRowNumber,
        entityId: finalId,
        columnName: "submitted",
        rawValue: `${submitted} < ${failed}+${succeeded}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})`,
        resolution: `发起数已自动修正为 ${corrected}`,
      });
      if (warnings.length < 25) {
        warnings.push(
          `合并记录 (${finalId}/${fact.period}) 失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})，已修正发起数为 ${corrected}`
        );
      }
      submitted = corrected;
    }

    if (succeeded > 0 && adopted > succeeded) {
      pushIssue({
        tableName: fact.sourceTable,
        rowNumber: fact.firstRowNumber,
        entityId: finalId,
        columnName: "adopted",
        rawValue: `${adopted}/${succeeded}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `采纳/下载数(${adopted})大于成功数(${succeeded})`,
        resolution: `采纳数已截断为 ${succeeded}`,
      });
      if (warnings.length < 25) {
        warnings.push(
          `合并记录 (${finalId}/${fact.period}) 采纳/下载数(${adopted})大于成功数(${succeeded})，已自动截断为 ${succeeded}`
        );
      }
      adopted = succeeded;
    } else if (submitted > 0 && succeeded === 0 && adopted > 0) {
      pushIssue({
        tableName: fact.sourceTable,
        rowNumber: fact.firstRowNumber,
        entityId: finalId,
        columnName: "adopted",
        rawValue: String(adopted),
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `成功数为 0 但采纳/下载数为 ${adopted}`,
        resolution: "采纳数已修正为 0",
      });
      if (warnings.length < 25) {
        warnings.push(
          `合并记录 (${finalId}/${fact.period}) 成功数为 0 但采纳/下载数为 ${adopted}，已修正为 0`
        );
      }
      adopted = 0;
    }

    let netUsage = fact.usage - fact.rollbackDeduction;
    if (netUsage < 0) {
      const clampedDiff = Math.abs(netUsage);
      if (reconciliationTracker) {
        reconciliationTracker.clampedDiffAmount += clampedDiff;
      }
      pushIssue({
        tableName: fact.sourceTable,
        rowNumber: fact.firstRowNumber,
        entityId: finalId,
        columnName: "usage",
        rawValue: `${fact.usage} - ${fact.rollbackDeduction}`,
        severity: "warning",
        code: "ROLLBACK_EXCEEDS_USAGE",
        message: `主体 ${finalId} (${fact.period}) 回滚冲减(${fact.rollbackDeduction})大于毛消耗(${fact.usage})`,
        resolution: `净消耗已保底为 0，截断差额 ${clampedDiff}`,
      });
      netUsage = 0;
    }
    if (reconciliationTracker) {
      reconciliationTracker.netUsageAmount += netUsage;
    }
    const customMetrics = finalizeCustomBuckets(fact.customBuckets);

    mergedRows.push({
      id: finalId,
      name: finalName,
      owner: finalOwner,
      segment: finalSegment,
      period: fact.period,
      usage: netUsage,
      outcome: fact.outcome,
      submitted,
      failed,
      succeeded,
      adopted,
      ...(Object.keys(customMetrics).length > 0 ? { custom_metrics: customMetrics } : {}),
    });
  }

  mergedRows.sort((a, b) => a.period.localeCompare(b.period) || a.id.localeCompare(b.id));

  const unmatchedDimensionIds: string[] = [];
  if (hasDimensions) {
    for (const [normId, dim] of dimensionMap.entries()) {
      if (!matchedDimIdSet.has(normId)) {
        unmatchedDimensionIds.push(dim.canonicalId);
      }
    }
  }

  const uniqueEntities = new Set(mergedRows.map((r) => r.id)).size;
  const periods = Array.from(new Set(mergedRows.map((r) => r.period))).sort();
  const matchedEntityCount = hasDimensions ? matchedDimIdSet.size : uniqueEntities;
  const matchRatePct =
    hasDimensions && allFactNormIds.size > 0
      ? Number(((matchedDimIdSet.size / allFactNormIds.size) * 100).toFixed(1))
      : null;

  if (unmatchedFactIdSet.size > 0) {
    const sampleIds = Array.from(unmatchedFactIdSet).slice(0, 5).join("、");
    warnings.push(
      joinStrategy === "inner"
        ? `严格内连接已过滤 ${unmatchedFactIdSet.size} 个未在维度表建档的 ID（如：${sampleIds}）`
        : `事实表中有 ${unmatchedFactIdSet.size} 个 ID 未在维度表匹配到负责人（如：${sampleIds}），已自动标记为「未分配」`
    );
  }

  // 漏斗推导字段同步计入 presentFields（保证增量更新时推导出的 succeeded/failed/submitted 能正常落库）
  if (allPresentFields.has("submitted") && !allPresentFields.has("succeeded")) {
    allPresentFields.add("succeeded");
  }
  if (
    allPresentFields.has("submitted") &&
    allPresentFields.has("succeeded") &&
    !allPresentFields.has("failed")
  ) {
    allPresentFields.add("failed");
  }
  if (
    !allPresentFields.has("submitted") &&
    (allPresentFields.has("succeeded") || allPresentFields.has("failed"))
  ) {
    allPresentFields.add("submitted");
  }

  const reconciliation = reconciliationTracker ? reconciliationTracker.finalize() : null;
  const quality: ImportQualityReport = {
    totalSourceRows,
    parsedRows: totalSourceRows - totalSkippedRows,
    skippedRows: totalSkippedRows,
    missingCellCount,
    invalidNumberCount,
    negativeNumberCount,
    protectedFields: [],
    insertedRows: 0,
    updatedRows: 0,
    totalIssueCount,
    rowIssues,
    reconciliation,
  };

  return {
    dimensionMap,
    mergedRows,
    customMetricDefinitions: collectedMetricDefs,
    allPresentFields,
    preview: {
      dimensionOnlyUpdate: false,
      joinStrategy,
      tableSummaries,
      mergedRowCount: mergedRows.length,
      uniqueEntities,
      periods,
      matchedEntityCount,
      matchRatePct,
      unmatchedFactIds: Array.from(unmatchedFactIdSet).slice(0, 30),
      unmatchedDimensionIds: unmatchedDimensionIds.slice(0, 30),
      previewRows: mergedRows.slice(0, 10),
      warnings: warnings.slice(0, 15),
      quality,
    },
  };
}

/**
 * 多表关联预览（仅在内存中执行 Join 与校验，不写入 SQLite）
 */
export function previewMultiTableImport(
  options: MultiTableImportOptions
): MultiTablePreviewResult {
  return buildMultiTablePlan(options).preview;
}

/**
 * 执行多表关联并事务写入 SQLite `usage_metrics_weekly`（支持维度表单独更新已有主体）
 */
export function importMultiTables(
  options: MultiTableImportOptions
): MultiTableImportResult {
  const mode: "upsert" | "replace" = options.mode === "replace" ? "replace" : "upsert";
  const plan = buildMultiTablePlan(options);
  const db = getDb();

  // 分支 A：纯维度表批量更新已有历史记录的 name / owner
  if (plan.preview.dimensionOnlyUpdate) {
    const batchId = generateBatchId();
    const rollbackSnapshotFile = savePreImportBatchSnapshot(batchId);
    const updateUsageNameOwner = db.prepare(`
      UPDATE usage_metrics_weekly
      SET name = COALESCE(?, name),
          owner = COALESCE(?, owner),
          segment = COALESCE(?, segment)
      WHERE LOWER(id) = ?
    `);
    const updateMemoryName = db.prepare(`
      UPDATE memory_rules
      SET target_name = ?
      WHERE LOWER(target_id) = ?
    `);

    let updatedRows = 0;
    db.exec("BEGIN TRANSACTION;");
    try {
      for (const [normId, dim] of plan.dimensionMap.entries()) {
        const res = updateUsageNameOwner.run(
          dim.name ?? null,
          dim.owner ?? null,
          dim.segment ?? null,
          normId
        );
        updatedRows += Number(res.changes);
        if (dim.name) {
          updateMemoryName.run(dim.name, normId);
        }
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }

    recordImportBatch({
      batchId,
      sourceType: "multi_table",
      sourceNames: plan.preview.tableSummaries.map((t) => t.tableName),
      mode,
      importedRows: 0,
      insertedRows: 0,
      updatedRows,
      skippedRows: plan.preview.quality?.skippedRows || 0,
      issueCount: plan.preview.quality?.totalIssueCount || 0,
      protectedFields: ["消耗量(usage)", "有效产出(outcome)", "漏斗指标(submitted/failed/succeeded/adopted)"],
      reconciliation: null,
      rowIssues: plan.preview.quality?.rowIssues || [],
      rollbackSnapshotFile,
    });

    return {
      ...plan.preview,
      mode,
      importedRows: 0,
      updatedExistingRows: updatedRows,
      batchId,
    };
  }

  // 分支 B：标准多表合并结果写入 usage_metrics_weekly（启用增量更新保护 + 批次留痕）
  if (plan.mergedRows.length === 0) {
    throw new Error("多表关联后有效记录数为 0，请检查各表主键列配置或连接策略。");
  }

  const batchId = generateBatchId();
  const rollbackSnapshotFile = savePreImportBatchSnapshot(batchId);
  const upsertStats = safeUpsertUsageRows(
    plan.mergedRows.map((r) => ({
      ...r,
      customMetrics: r.custom_metrics || {},
    })),
    plan.allPresentFields,
    mode
  );

  if (plan.customMetricDefinitions.length > 0) {
    saveCustomMetricDefinitions(
      plan.customMetricDefinitions,
      mode === "replace" ? "replace" : "merge"
    );
  } else if (mode === "replace") {
    clearCustomMetricDefinitions();
  }

  const finalWarnings = [...plan.preview.warnings];
  if (upsertStats.protectedFields.length > 0) {
    finalWarnings.push(
      `增量更新保护生效：已保留原库中本次未提供的字段（${upsertStats.protectedFields.join("、")}），未做归零覆盖`
    );
  }

  const finalQuality: ImportQualityReport = plan.preview.quality
    ? {
        ...plan.preview.quality,
        protectedFields: upsertStats.protectedFields,
        insertedRows: upsertStats.insertedRows,
        updatedRows: upsertStats.updatedRows,
      }
    : {
        totalSourceRows: plan.mergedRows.length,
        parsedRows: plan.mergedRows.length,
        skippedRows: 0,
        missingCellCount: 0,
        invalidNumberCount: 0,
        negativeNumberCount: 0,
        protectedFields: upsertStats.protectedFields,
        insertedRows: upsertStats.insertedRows,
        updatedRows: upsertStats.updatedRows,
        totalIssueCount: 0,
        rowIssues: [],
        reconciliation: null,
      };

  recordImportBatch({
    batchId,
    sourceType: "multi_table",
    sourceNames: plan.preview.tableSummaries.map((t) => t.tableName),
    mode,
    importedRows: plan.mergedRows.length,
    insertedRows: upsertStats.insertedRows,
    updatedRows: upsertStats.updatedRows,
    skippedRows: finalQuality.skippedRows,
    issueCount: finalQuality.totalIssueCount,
    protectedFields: upsertStats.protectedFields,
    reconciliation: finalQuality.reconciliation,
    rowIssues: finalQuality.rowIssues,
    rollbackSnapshotFile,
  });

  return {
    ...plan.preview,
    warnings: finalWarnings.slice(0, 15),
    quality: finalQuality,
    mode,
    importedRows: plan.mergedRows.length,
    updatedExistingRows: upsertStats.updatedRows,
    batchId,
  };
}
