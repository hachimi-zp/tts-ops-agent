import { inferPeriodFromFileName, normalizePeriodLabel } from "../rules/weekUtils.js";
import { DEFAULT_DOMAIN_PROFILE } from "../rules/domainProfileService.js";
import {
  clearCustomMetricDefinitions,
  MAX_CUSTOM_METRICS,
  saveCustomMetricDefinitions,
} from "../rules/customMetricsService.js";
import {
  addValueToCustomBucket,
  collectEventPivotMetricDefs,
  finalizeCustomBuckets,
  LedgerReconciliationTracker,
  parseStrictNumberCell,
  type CustomMetricBucket,
} from "./eventPivot.js";
import { safeUpsertUsageRows } from "./safeUpsert.js";
import {
  generateBatchId,
  recordImportBatch,
  savePreImportBatchSnapshot,
} from "./importBatchService.js";
import type {
  CustomMetricColumnConfig,
  CustomMetricDefinition,
  DomainProfile,
  EventPivotConfig,
  EventValueMapping,
  ImportQualityReport,
  ImportRowIssue,
} from "../types.js";

export interface CsvImportResult {
  importedRows: number;
  uniqueEntities: number;
  periods: string[];
  mode: "upsert" | "replace";
  warnings: string[];
  batchId?: string;
  quality?: ImportQualityReport;
}

export type CanonicalField =
  | "id"
  | "name"
  | "owner"
  | "segment"
  | "period"
  | "usage"
  | "outcome"
  | "submitted"
  | "failed"
  | "succeeded"
  | "adopted";

export const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  id: [
    "id",
    "account_id",
    "customer_id",
    "tenant_id",
    "org_id",
    "entity_id",
    "user_id",
    "uid",
    "ak_id",
    "ak",
    "ak1",
    "ak拟用名",
    "客户id",
    "用户id",
    "用户uid",
    "账号id",
    "账号uid",
    "租户id",
    "组织id",
    "主体id",
    "客户ak",
    "客户编号",
    "租户编号",
    "编号",
  ],
  name: [
    "name",
    "customer_name",
    "account_name",
    "tenant_name",
    "entity_name",
    "user_name",
    "username",
    "customer",
    "mcn",
    "客户名",
    "客户名称",
    "业务方名称",
    "业务方",
    "机构名称",
    "机构",
    "机构绑定对应名称",
    "公司名称",
    "企业名称",
    "主体名称",
    "用户名",
    "用户名称",
    "租户名称",
    "账号名称",
    "名称",
  ],
  owner: [
    "owner",
    "owner_name",
    "csm",
    "am",
    "bd_name",
    "bd",
    "负责人",
    "客户经理",
    "客户成功经理",
    "对接bd",
    "认领bd",
    "负责bd",
    "归属bd",
    "对接人",
    "销售",
    "商务",
  ],
  segment: [
    "segment",
    "tier",
    "customer_tier",
    "account_tier",
    "member_type",
    "level",
    "tag",
    "客户分层",
    "客群分层",
    "分层",
    "客群",
    "等级",
    "客户等级",
    "会员类型",
    "消费会员类型",
    "用户类型",
    "是否付费",
    "是否头部达人",
    "机构角色",
    "账号角色",
    "api状态",
  ],
  period: [
    "period",
    "week_label",
    "week",
    "date",
    "event_day",
    "stat_date",
    "dt",
    "周次",
    "周期",
    "日期",
    "时间",
    "统计周期",
    "统计日期",
    "统计时间",
  ],
  usage: [
    "usage",
    "usage_amount",
    "usage_units",
    "tokens",
    "credits",
    "cost",
    "chars_used",
    "消耗量",
    "算力消耗",
    "资源消耗",
    "消耗字符",
    "字符消耗",
    "字符数",
    "求和项:字符数",
    "总字符数",
    "合成字符数",
    "消费字符数",
    "积分消耗",
    "消耗积分",
    "实际消耗积分",
    "当日积分消耗量",
    "实际扣除/获取（积分）",
    "本周消耗",
  ],
  outcome: [
    "outcome",
    "outcome_value",
    "output",
    "value",
    "views",
    "video_views",
    "distribution",
    "有效产出",
    "业务产出",
    "有效分发",
    "分发量",
    "日均分发量",
    "总分发量",
    "分发数",
    "播放量",
    "阅读量",
    "曝光量",
    "视频分发",
    "业务完成量",
  ],
  submitted: [
    "submitted",
    "tasks_submitted",
    "requests",
    "total_requests",
    "gen_total",
    "发起数",
    "发起请求数",
    "发起生成数",
    "生成请求数",
    "总生成数",
    "任务触发数",
    "提交数",
    "提交任务数",
    "当日提交任务数",
    "总任务数",
    "tts合成任务量",
    "求和项:tts合成任务量",
    "合成任务量",
    "任务量",
    "调用量",
    "调用次数",
    "请求次数",
  ],
  failed: [
    "failed",
    "tasks_failed",
    "errors",
    "gen_failed",
    "失败数",
    "报错数",
    "调用失败数",
    "生成失败数",
    "任务失败数",
    "异常数",
  ],
  succeeded: [
    "succeeded",
    "tasks_succeeded",
    "success",
    "gen_success",
    "成功数",
    "调用成功数",
    "生成成功数",
    "任务成功数",
    "完成数",
    "当日生成视频数",
    "生成视频数",
    "成功任务数",
  ],
  adopted: [
    "adopted",
    "downloaded",
    "exported",
    "accepted",
    "confirmed",
    "tasks_downloaded",
    "采纳数",
    "结果采纳数",
    "下载数",
    "导出数",
    "成片下载数",
    "确认数",
    "日均发文量",
    "发文量",
    "发布量",
  ],
};

/**
 * 根据当前业务场景生成简洁通用的标准 CSV 模板（10 列通用表头）
 */
export function buildSampleCsvTemplate(
  profile: DomainProfile = DEFAULT_DOMAIN_PROFILE
): string {
  const p = profile.sampleIdPrefix || "cust";
  return [
    "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
    `${p}_101,示例-高失败${profile.entityLabel}A,林晓峰,2026-W11,180000,12000,150,63,87,70`,
    `${p}_102,示例-低${profile.adoptionRateLabel}Badcase${profile.entityLabel}B,陈思瑶,2026-W11,260000,4500,82,4,78,8`,
    `${p}_103,示例-健康高产${profile.entityLabel}C,周明远,2026-W11,640000,210000,120,3,117,102`,
    `${p}_104,示例-资源空耗${profile.entityLabel}D,赵婉清,2026-W11,720000,180,190,10,180,12`,
  ].join("\n");
}

export const SAMPLE_CSV_TEMPLATE = buildSampleCsvTemplate();

/**
 * 解析单行 RFC-4180 CSV（支持双引号包裹与字段内逗号）
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function isBlankCsvLine(line: string): boolean {
  return /^[\s,"']*$/.test(line);
}

export function trimTrailingEmptyHeaders(headers: string[]): string[] {
  let end = headers.length;
  while (end > 0 && !headers[end - 1].trim()) {
    end--;
  }
  return headers.slice(0, end);
}

export function cleanTextCell(raw: string | undefined, fallback = ""): string {
  const val = (raw || "").trim().replace(/^'+/, "").trim();
  if (
    !val ||
    /^(#N\/A|#DIV\/0!|#VALUE!|#REF!|#NAME\?|NULL|null|None|NaN|\(空白\)|\(blank\))$/i.test(val)
  ) {
    return fallback;
  }
  return val;
}

export function parseNonNegInt(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/^'+/, "").replace(/[,\s_]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

export function resolveHeaderIndex(headers: string[]): Record<CanonicalField, number> {
  const normalized = headers.map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase());
  const indexMap = {} as Record<CanonicalField, number>;

  (Object.keys(HEADER_ALIASES) as CanonicalField[]).forEach((field) => {
    const aliases = HEADER_ALIASES[field];
    const idx = normalized.findIndex((h) => aliases.includes(h));
    indexMap[field] = idx;
  });

  return indexMap;
}

export interface CsvImportOptions {
  defaultPeriod?: string;
  sourceName?: string;
  customMetricColumns?: CustomMetricColumnConfig[];
  eventPivot?: EventPivotConfig;
}

/**
 * 将本地导出的脱敏 CSV 数据导入 SQLite `usage_metrics_weekly` 表
 * 支持通用表头、Excel 空白尾行过滤、文件名周期推断、自定义指标聚合与原始流水自动算账。
 */
export function importUsageCsv(
  csvText: string,
  mode: "upsert" | "replace" = "upsert",
  options?: CsvImportOptions
): CsvImportResult {
  const lines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => !isBlankCsvLine(l));

  if (lines.length < 2) {
    throw new Error("CSV 至少需要包含表头行和 1 行数据记录。");
  }

  const headers = trimTrailingEmptyHeaders(parseCsvLine(lines[0]));
  const colIdx = resolveHeaderIndex(headers);
  const lowerHeaders = headers.map((h) => h.trim().toLowerCase());
  const findCol = (name?: string) => {
    const t = String(name || "").trim().toLowerCase();
    return t ? lowerHeaders.indexOf(t) : -1;
  };

  // 解析自定义指标列（最多 6 个）
  const customColSpecs: Array<{
    idx: number;
    def: CustomMetricDefinition;
  }> = [];
  if (Array.isArray(options?.customMetricColumns)) {
    for (const cfg of options.customMetricColumns) {
      if (customColSpecs.length >= MAX_CUSTOM_METRICS) break;
      const idx = findCol(cfg.columnName);
      if (idx === -1) continue;
      const key = (cfg.key || cfg.label || headers[idx]).trim();
      if (!key) continue;
      customColSpecs.push({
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
  let eventPivotSpec: {
    eventColIdx: number;
    amountColIdx: number;
    mappingByVal: Map<string, EventValueMapping>;
    hasFailAction: boolean;
  } | null = null;
  if (options?.eventPivot?.enabled) {
    const eventColIdx = findCol(options.eventPivot.eventTypeColumn);
    if (eventColIdx === -1) {
      throw new Error(
        `原始流水算账找不到事件/状态列「${options.eventPivot.eventTypeColumn}」。可用列：${headers.join(", ")}`
      );
    }
    const amountColIdx = options.eventPivot.amountColumn
      ? findCol(options.eventPivot.amountColumn)
      : colIdx.usage;
    const mappingByVal = new Map<string, EventValueMapping>();
    let hasFailAction = false;
    for (const m of options.eventPivot.valueMappings || []) {
      const cleanKey = m.value.trim().toLowerCase();
      if (!cleanKey) continue;
      mappingByVal.set(cleanKey, m);
      if (m.action === "rollback_and_fail" || m.action === "fail_only") {
        hasFailAction = true;
      }
    }
    eventPivotSpec = { eventColIdx, amountColIdx, mappingByVal, hasFailAction };
  }

  const hasMetricCol =
    colIdx.usage >= 0 ||
    colIdx.outcome >= 0 ||
    colIdx.submitted >= 0 ||
    colIdx.failed >= 0 ||
    colIdx.succeeded >= 0 ||
    colIdx.adopted >= 0 ||
    customColSpecs.length > 0 ||
    Boolean(eventPivotSpec);

  let fallbackPeriod = "";
  if (colIdx.period === -1) {
    const candidate =
      options?.defaultPeriod?.trim() ||
      (hasMetricCol && options?.sourceName ? inferPeriodFromFileName(options.sourceName) || "" : "");
    if (candidate) {
      fallbackPeriod = normalizePeriodLabel(candidate).period;
    }
  }

  const warnings: string[] = [];

  // 若自动识别出的 id 列（如 ak）在前 100 行中 >=50% 为占位值 "0"/空，且存在高唯一性 name 列（如 机构名称），则自动回退用 name 列作为 id
  if (colIdx.id >= 0 && colIdx.name >= 0 && colIdx.id !== colIdx.name) {
    const sampleN = Math.min(lines.length - 1, 100);
    let zeroOrEmpty = 0;
    const nameUniq = new Set<string>();
    for (let s = 1; s <= sampleN; s++) {
      const sc = parseCsvLine(lines[s]);
      const idVal = cleanTextCell(sc[colIdx.id], "");
      if (!idVal || idVal === "0" || idVal === "-") zeroOrEmpty++;
      const nVal = cleanTextCell(sc[colIdx.name], "");
      if (nVal) nameUniq.add(nVal.toLowerCase());
    }
    if (sampleN > 0 && zeroOrEmpty / sampleN >= 0.5 && nameUniq.size / sampleN >= 0.6) {
      warnings.push(
        `检测到「${headers[colIdx.id]}」列超过 50% 为占位值 0 或空值，已自动改用高唯一性列「${headers[colIdx.name]}」作为主体唯一标识`
      );
      colIdx.id = colIdx.name;
    }
  }

  if (colIdx.id === -1 && colIdx.name >= 0 && hasMetricCol) {
    warnings.push(`未检测到独立 ID 列，已自动使用「${headers[colIdx.name]}」作为主体唯一标识`);
    colIdx.id = colIdx.name;
  }

  const missing: string[] = [];
  if (colIdx.id === -1) missing.push("id");
  if (colIdx.period === -1 && !fallbackPeriod) missing.push("period");
  if (missing.length > 0) {
    throw new Error(
      `CSV 缺少必填列：${missing.join(", ")}。请至少包含 id(客户/用户ID) 与 period(周期/日期)，或通过文件名/参数指定默认周期。`
    );
  }

  if (colIdx.period === -1 && fallbackPeriod) {
    warnings.push(`表内缺少周期列，已使用默认/文件名推断周期「${fallbackPeriod}」`);
  }
  if (colIdx.name === -1) {
    warnings.push("未检测到名称列（name/user_name/机构名称），已自动使用 ID 作为默认展示名");
  }
  const sourceLabel = options?.sourceName?.trim() || "uploaded.csv";
  let dateBucketedCount = 0;
  let eventPivotRows = 0;
  let skippedRows = 0;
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
  const reconciliationTracker = eventPivotSpec ? new LedgerReconciliationTracker() : null;

  const parseStdNumCell = (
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
        tableName: sourceLabel,
        rowNumber,
        entityId,
        columnName: headers[fieldIdx],
        rawValue: parsed.raw,
        severity: "warning",
        code: "INVALID_NUMBER",
        message: `列「${headers[fieldIdx]}」包含无法识别的非数字文本「${parsed.raw}」`,
        resolution: "已按 0 处理，建议核对原表单元格",
      });
      return 0;
    }
    if (parsed.status === "negative") {
      negativeNumberCount++;
      pushIssue({
        tableName: sourceLabel,
        rowNumber,
        entityId,
        columnName: headers[fieldIdx],
        rawValue: parsed.raw,
        severity: "warning",
        code: "NEGATIVE_NUMBER",
        message: `列「${headers[fieldIdx]}」出现负数「${parsed.raw}」`,
        resolution: "普通汇总表非负字段已按 0 处理（若是流水扣费请开启「原始流水自动算账」）",
      });
      return 0;
    }
    return Math.round(parsed.value);
  };

  const aggregatedMap = new Map<
    string,
    {
      id: string;
      name: string;
      owner: string;
      segment: string;
      period: string;
      usage: number;
      rollbackDeduction: number;
      outcome: number;
      submitted: number;
      failed: number;
      succeeded: number;
      adopted: number;
      firstRowNumber: number;
      customBuckets: Record<string, CustomMetricBucket>;
    }
  >();

  for (let i = 1; i < lines.length; i++) {
    const rowNumber = i + 1;
    const cols = parseCsvLine(lines[i]);
    const entityId = cleanTextCell(cols[colIdx.id], "");
    const entityName =
      colIdx.name >= 0 ? cleanTextCell(cols[colIdx.name], entityId) : entityId;
    const rawPeriod =
      colIdx.period >= 0 ? cleanTextCell(cols[colIdx.period], "") : fallbackPeriod;

    if (!entityId || !rawPeriod) {
      skippedRows++;
      pushIssue({
        tableName: sourceLabel,
        rowNumber,
        entityId: entityId || undefined,
        columnName: !entityId ? headers[colIdx.id] : colIdx.period >= 0 ? headers[colIdx.period] : "period",
        rawValue: !entityId ? cols[colIdx.id] || "" : cols[colIdx.period] || "",
        severity: "error",
        code: "MISSING_KEY_OR_PERIOD",
        message: !entityId ? "缺少主体唯一标识(ID)" : "缺少统计周期/日期",
        resolution: "已跳过该行，未入库",
      });
      if (warnings.length < 20) {
        warnings.push(`第 ${rowNumber} 行缺少必填标识或周期字段，已自动跳过`);
      }
      continue;
    }

    const normPeriod = normalizePeriodLabel(rawPeriod);
    const period = normPeriod.period;
    if (normPeriod.convertedFromDate) {
      dateBucketedCount++;
    } else if (!normPeriod.isValidIsoWeek) {
      pushIssue({
        tableName: sourceLabel,
        rowNumber,
        entityId,
        columnName: colIdx.period >= 0 ? headers[colIdx.period] : "period",
        rawValue: rawPeriod,
        severity: "warning",
        code: "INVALID_PERIOD",
        message: `周期「${rawPeriod}」非标准 ISO 周次或日期格式`,
        resolution: "已按原文本保留，可能影响周环比与连续周计算",
      });
      if (warnings.length < 20) {
        warnings.push(
          `第 ${rowNumber} 行 (${entityId}) 周期 "${rawPeriod}" 非标准 ISO 周次或日期格式，可能影响周环比与连续周计算`
        );
      }
    }

    const owner =
      colIdx.owner >= 0 ? cleanTextCell(cols[colIdx.owner], "未分配") : "未分配";
    const segment =
      colIdx.segment >= 0 ? cleanTextCell(cols[colIdx.segment], "Standard") : "Standard";

    let usage = 0;
    let rollbackDeduction = 0;
    let outcome = 0;
    let failed = 0;
    let submitted = 0;
    let succeeded = 0;
    let adopted = 0;

    const rowKey = `${entityId.toLowerCase()}::${period}`;
    let target = aggregatedMap.get(rowKey);
    if (!target) {
      target = {
        id: entityId,
        name: entityName,
        owner,
        segment,
        period,
        usage: 0,
        rollbackDeduction: 0,
        outcome: 0,
        submitted: 0,
        failed: 0,
        succeeded: 0,
        adopted: 0,
        firstRowNumber: rowNumber,
        customBuckets: {},
      };
      aggregatedMap.set(rowKey, target);
    } else {
      target.name = entityName || target.name;
      target.owner = owner !== "未分配" ? owner : target.owner;
      target.segment = segment !== "Standard" ? segment : target.segment;
    }

    if (eventPivotSpec && reconciliationTracker) {
      eventPivotRows++;
      reconciliationTracker.totalLedgerRows++;
      const rawEvtCell = cleanTextCell(cols[eventPivotSpec.eventColIdx], "");
      const evtVal = rawEvtCell.toLowerCase();
      const mapped = eventPivotSpec.mappingByVal.get(evtVal);

      let amt = 0;
      if (eventPivotSpec.amountColIdx >= 0) {
        const parsedAmt = parseStrictNumberCell(cols[eventPivotSpec.amountColIdx]);
        if (parsedAmt.status === "missing") {
          missingCellCount++;
        } else if (parsedAmt.status === "invalid") {
          invalidNumberCount++;
          pushIssue({
            tableName: sourceLabel,
            rowNumber,
            entityId,
            columnName: headers[eventPivotSpec.amountColIdx],
            rawValue: parsedAmt.raw,
            severity: "warning",
            code: "INVALID_NUMBER",
            message: `流水金额列「${headers[eventPivotSpec.amountColIdx]}」出现非法文本「${parsedAmt.raw}」`,
            resolution: "已按 0 记账，请核对原流水金额",
          });
        } else if (parsedAmt.status === "negative") {
          // 流水扣费常带负号（例如 -500），自动取绝对值记账，绝不悄悄归零
          amt = Math.abs(Math.round(parsedAmt.value));
          reconciliationTracker.absConvertedCount++;
        } else {
          amt = Math.round(parsedAmt.value);
        }
      }

      if (!mapped) {
        reconciliationTracker.recordUnmapped(rawEvtCell);
        pushIssue({
          tableName: sourceLabel,
          rowNumber,
          entityId,
          columnName: headers[eventPivotSpec.eventColIdx],
          rawValue: rawEvtCell || "(空)",
          severity: "warning",
          code: "UNMAPPED_EVENT",
          message: `流水状态「${rawEvtCell || "(空)"}」未命中任何算账规则`,
          resolution: "该条流水未计入任何指标，建议在流水算账中补充映射规则",
        });
      } else if (mapped.action === "ignore") {
        reconciliationTracker.ignoredRows++;
      } else {
        reconciliationTracker.accountedRows++;
        switch (mapped.action) {
          case "usage_and_submit":
            usage = amt;
            submitted = 1;
            reconciliationTracker.grossDeductAmount += amt;
            break;
          case "rollback_and_fail":
            failed = 1;
            rollbackDeduction = amt;
            reconciliationTracker.rollbackAmount += amt;
            break;
          case "submit_only":
            submitted = 1;
            break;
          case "success_only":
            succeeded = 1;
            break;
          case "fail_only":
            failed = 1;
            break;
          case "adopt_only":
            adopted = 1;
            break;
          case "outcome_only":
            outcome = amt;
            reconciliationTracker.outcomeAmount += amt;
            break;
          case "custom_metric_sum":
            if (mapped.customMetricKey?.trim()) {
              addValueToCustomBucket(target.customBuckets, mapped.customMetricKey.trim(), amt, "sum");
              reconciliationTracker.customSumAmount += amt;
            }
            break;
          case "custom_metric_count":
            if (mapped.customMetricKey?.trim()) {
              addValueToCustomBucket(target.customBuckets, mapped.customMetricKey.trim(), 1, "sum");
            }
            break;
        }
      }
    } else {
      usage = parseStdNumCell(cols[colIdx.usage], rowNumber, entityId, colIdx.usage);
      outcome = parseStdNumCell(cols[colIdx.outcome], rowNumber, entityId, colIdx.outcome);
      failed = parseStdNumCell(cols[colIdx.failed], rowNumber, entityId, colIdx.failed);
      submitted = parseStdNumCell(cols[colIdx.submitted], rowNumber, entityId, colIdx.submitted);
      succeeded = parseStdNumCell(cols[colIdx.succeeded], rowNumber, entityId, colIdx.succeeded);
      adopted = parseStdNumCell(cols[colIdx.adopted], rowNumber, entityId, colIdx.adopted);
    }

    target.usage += usage;
    target.rollbackDeduction += rollbackDeduction;
    target.outcome += outcome;
    target.submitted += submitted;
    target.failed += failed;
    target.succeeded += succeeded;
    target.adopted += adopted;

    for (const cs of customColSpecs) {
      const parsedCm = parseStrictNumberCell(cols[cs.idx]);
      if (parsedCm.status === "missing") {
        missingCellCount++;
        // 缺失值绝不塞入 avg/max/sum 桶，避免拉低真实均值
        continue;
      }
      if (parsedCm.status === "invalid") {
        invalidNumberCount++;
        pushIssue({
          tableName: sourceLabel,
          rowNumber,
          entityId,
          columnName: headers[cs.idx],
          rawValue: parsedCm.raw,
          severity: "warning",
          code: "INVALID_NUMBER",
          message: `自定义指标列「${headers[cs.idx]}」出现非数字文本「${parsedCm.raw}」`,
          resolution: "已跳过该单元格，不计入求和或均值分母",
        });
        continue;
      }
      addValueToCustomBucket(target.customBuckets, cs.def.key, parsedCm.value, cs.def.aggregation);
    }
  }

  // 汇总完成后再做净消耗扣减、流水对账与漏斗一致性校验
  const parsedRows = Array.from(aggregatedMap.values()).map((r) => {
    let netUsage = r.usage - r.rollbackDeduction;
    if (netUsage < 0) {
      const clampedDiff = Math.abs(netUsage);
      if (reconciliationTracker) {
        reconciliationTracker.clampedDiffAmount += clampedDiff;
      }
      pushIssue({
        tableName: sourceLabel,
        rowNumber: r.firstRowNumber,
        entityId: r.id,
        columnName: "usage",
        rawValue: `${r.usage} - ${r.rollbackDeduction}`,
        severity: "warning",
        code: "ROLLBACK_EXCEEDS_USAGE",
        message: `主体 ${r.id} (${r.period}) 回滚冲减(${r.rollbackDeduction})大于当周毛消耗(${r.usage})`,
        resolution: `净消耗已保底为 0，产生截断差额 ${clampedDiff}（可能存在跨周退款）`,
      });
      netUsage = 0;
    }
    if (reconciliationTracker) {
      reconciliationTracker.netUsageAmount += netUsage;
    }

    let submitted = r.submitted;
    let failed = r.failed;
    let succeeded = r.succeeded;
    let adopted = r.adopted;

    const hasExplicitFailed = colIdx.failed >= 0 || Boolean(eventPivotSpec?.hasFailAction);
    if (submitted > 0 && !hasExplicitFailed && succeeded > 0 && succeeded <= submitted) {
      failed = submitted - succeeded;
    } else if (submitted > 0 && succeeded === 0 && failed <= submitted) {
      succeeded = submitted - failed;
    } else if (submitted === 0 && (succeeded > 0 || failed > 0)) {
      submitted = succeeded + failed;
    } else if (submitted > 0 && failed > submitted) {
      pushIssue({
        tableName: sourceLabel,
        rowNumber: r.firstRowNumber,
        entityId: r.id,
        columnName: "failed",
        rawValue: `${failed}/${submitted}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `失败数(${failed})大于发起数(${submitted})`,
        resolution: `失败数已自动截断为 ${submitted}，成功数置 0`,
      });
      if (warnings.length < 20) {
        warnings.push(
          `主体 (${r.id}/${r.period}) 失败数(${failed})大于发起数(${submitted})，已自动截断为 ${submitted}`
        );
      }
      failed = submitted;
      succeeded = 0;
    } else if (submitted > 0 && failed + succeeded > submitted) {
      const correctedSubmitted = failed + succeeded;
      pushIssue({
        tableName: sourceLabel,
        rowNumber: r.firstRowNumber,
        entityId: r.id,
        columnName: "submitted",
        rawValue: `${submitted} < ${failed}+${succeeded}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})`,
        resolution: `发起数已自动修正为 ${correctedSubmitted}`,
      });
      if (warnings.length < 20) {
        warnings.push(
          `主体 (${r.id}/${r.period}) 失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})，已自动修正发起数为 ${correctedSubmitted}`
        );
      }
      submitted = correctedSubmitted;
    }

    if (succeeded > 0 && adopted > succeeded) {
      pushIssue({
        tableName: sourceLabel,
        rowNumber: r.firstRowNumber,
        entityId: r.id,
        columnName: "adopted",
        rawValue: `${adopted}/${succeeded}`,
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `采纳/下载数(${adopted})大于成功数(${succeeded})`,
        resolution: `采纳数已自动截断为 ${succeeded}`,
      });
      if (warnings.length < 20) {
        warnings.push(
          `主体 (${r.id}/${r.period}) 采纳/下载数(${adopted})大于成功数(${succeeded})，已自动截断为 ${succeeded}`
        );
      }
      adopted = succeeded;
    } else if (submitted > 0 && succeeded === 0 && adopted > 0) {
      pushIssue({
        tableName: sourceLabel,
        rowNumber: r.firstRowNumber,
        entityId: r.id,
        columnName: "adopted",
        rawValue: String(adopted),
        severity: "warning",
        code: "FUNNEL_CLAMPED",
        message: `成功数为 0 但采纳/下载数为 ${adopted}`,
        resolution: "采纳数已自动修正为 0",
      });
      if (warnings.length < 20) {
        warnings.push(
          `主体 (${r.id}/${r.period}) 成功数为 0 但采纳/下载数为 ${adopted}，已自动修正为 0`
        );
      }
      adopted = 0;
    }

    return {
      id: r.id,
      name: r.name,
      owner: r.owner,
      segment: r.segment,
      period: r.period,
      usage: netUsage,
      outcome: r.outcome,
      submitted,
      failed,
      succeeded,
      adopted,
      customMetrics: finalizeCustomBuckets(r.customBuckets),
    };
  });

  if (eventPivotRows > 0) {
    warnings.unshift(`已按流水事件列自动算账 ${eventPivotRows} 条原始记录并汇总为周级指标`);
  }
  if (dateBucketedCount > 0) {
    warnings.unshift(`已自动将 ${dateBucketedCount} 行自然日期归桶为标准 ISO 周次（同周记录已自动聚合汇总）`);
  }

  if (parsedRows.length === 0) {
    throw new Error("CSV 中未解析出任何有效数据行，请检查格式。");
  }

  // 计算本次导入明确提供的字段集合（用于增量更新保护，未提供的列绝不覆盖归零）
  const presentFields = new Set<CanonicalField>();
  (Object.keys(colIdx) as CanonicalField[]).forEach((f) => {
    if (colIdx[f] >= 0) presentFields.add(f);
  });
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
  // 漏斗推导字段同步加入 presentFields
  if (presentFields.has("submitted") && !presentFields.has("succeeded")) {
    presentFields.add("succeeded");
  }
  if (presentFields.has("submitted") && presentFields.has("succeeded") && !presentFields.has("failed")) {
    presentFields.add("failed");
  }
  if (!presentFields.has("submitted") && (presentFields.has("succeeded") || presentFields.has("failed"))) {
    presentFields.add("submitted");
  }

  const batchId = generateBatchId();
  const rollbackSnapshotFile = savePreImportBatchSnapshot(batchId);
  const upsertStats = safeUpsertUsageRows(parsedRows, presentFields, mode);

  if (upsertStats.protectedFields.length > 0) {
    warnings.push(
      `增量更新保护生效：已自动保留原库中未在本次文件出现的字段（${upsertStats.protectedFields.join("、")}），未做归零覆盖`
    );
  }

  const allMetricDefs: CustomMetricDefinition[] = [
    ...customColSpecs.map((c) => c.def),
    ...(options?.eventPivot?.enabled
      ? collectEventPivotMetricDefs(options.eventPivot.valueMappings || [])
      : []),
  ];
  if (allMetricDefs.length > 0) {
    saveCustomMetricDefinitions(allMetricDefs, mode === "replace" ? "replace" : "merge");
  } else if (mode === "replace") {
    clearCustomMetricDefinitions();
  }

  const reconciliation = reconciliationTracker ? reconciliationTracker.finalize() : null;
  const quality: ImportQualityReport = {
    totalSourceRows: lines.length - 1,
    parsedRows: lines.length - 1 - skippedRows,
    skippedRows,
    missingCellCount,
    invalidNumberCount,
    negativeNumberCount,
    protectedFields: upsertStats.protectedFields,
    insertedRows: upsertStats.insertedRows,
    updatedRows: upsertStats.updatedRows,
    totalIssueCount,
    rowIssues,
    reconciliation,
  };

  recordImportBatch({
    batchId,
    sourceType: "single_csv",
    sourceNames: [sourceLabel],
    mode,
    importedRows: parsedRows.length,
    insertedRows: upsertStats.insertedRows,
    updatedRows: upsertStats.updatedRows,
    skippedRows,
    issueCount: totalIssueCount,
    protectedFields: upsertStats.protectedFields,
    reconciliation,
    rowIssues,
    rollbackSnapshotFile,
  });

  const uniqueEntities = new Set(parsedRows.map((r) => r.id)).size;
  const periods = Array.from(new Set(parsedRows.map((r) => r.period))).sort();

  return {
    importedRows: parsedRows.length,
    uniqueEntities,
    periods,
    mode,
    warnings: warnings.slice(0, 15),
    batchId,
    quality,
  };
}
