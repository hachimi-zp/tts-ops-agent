import type {
  CustomMetricDefinition,
  EventActionTarget,
  EventValueMapping,
  LedgerReconciliationReport,
  MetricAggregation,
} from "../types.js";
import { cleanTextCell, parseCsvLine, type CanonicalField } from "./csvImporter.js";

export interface CandidateNumericColumn {
  columnName: string;
  mappedStandardField: CanonicalField | null;
  sampleValue: string;
}

export interface SuggestedEventValue {
  value: string;
  count: number;
  suggestedAction: EventActionTarget;
  suggestedCustomMetricKey?: string;
  suggestedCustomMetricUnit?: string;
}

export interface SuggestedEventPivot {
  eventTypeColumn: string;
  amountColumn?: string;
  distinctValues: SuggestedEventValue[];
}

const EVENT_COL_NAME_RE =
  /^(变动类型|事件类型|操作类型|流水类型|交易类型|任务状态|状态|事件|行为类型|记录类型|status|event_type|change_type|action|record_type|event|biz_type)$/i;

const AMOUNT_COL_NAME_RE =
  /(积分|金额|费用|消耗|扣除|获取|数量|额度|字符|token|credit|amount|cost|value|price|points)/i;

export interface ParsedNumericCell {
  status: "missing" | "valid" | "negative" | "invalid";
  value: number;
  raw: string;
}

const MISSING_CELL_RE =
  /^(#N\/A|#DIV\/0!|#VALUE!|#REF!|#NAME\?|NULL|null|None|NaN|N\/A|NA|-|--|—|\(空白\)|\(blank\))$/i;

/**
 * 严格区分「缺失/空单元格」「有效非负数」「负数」「非法文本」：
 * - 空值 / N/A / -- → missing（用于避免把空单元格混入均值分母）
 * - 非数字文本 → invalid（用于异常行精准定位）
 * - 负数 → negative（用于普通表预警或在流水表中安全取绝对值记账）
 */
export function parseStrictNumberCell(raw: string | undefined): ParsedNumericCell {
  const original = String(raw ?? "").trim();
  const stripped = original.replace(/^'+/, "").trim();
  if (!stripped || MISSING_CELL_RE.test(stripped)) {
    return { status: "missing", value: 0, raw: original };
  }
  const cleaned = stripped.replace(/[,\s_¥$￥%]/g, "");
  if (!cleaned) {
    return { status: "missing", value: 0, raw: original };
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num)) {
    return { status: "invalid", value: 0, raw: original };
  }
  const rounded = Math.round(num * 100) / 100;
  if (rounded < 0) {
    return { status: "negative", value: rounded, raw: original };
  }
  return { status: "valid", value: rounded, raw: original };
}

export function parseMetricNumber(raw: string | undefined): number {
  const parsed = parseStrictNumberCell(raw);
  if (parsed.status === "missing" || parsed.status === "invalid") return 0;
  return parsed.value;
}

export class LedgerReconciliationTracker {
  public totalLedgerRows = 0;
  public accountedRows = 0;
  public ignoredRows = 0;
  public unmappedRows = 0;
  public absConvertedCount = 0;
  public grossDeductAmount = 0;
  public rollbackAmount = 0;
  public clampedDiffAmount = 0;
  public netUsageAmount = 0;
  public customSumAmount = 0;
  public outcomeAmount = 0;
  private readonly unmappedCounts = new Map<string, number>();

  public recordUnmapped(rawEvent: string): void {
    this.unmappedRows++;
    const label = rawEvent.trim() || "(空状态)";
    this.unmappedCounts.set(label, (this.unmappedCounts.get(label) || 0) + 1);
  }

  public finalize(): LedgerReconciliationReport {
    const unmappedEventValues = Array.from(this.unmappedCounts.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count);

    const expectedNet = Math.round(
      (this.grossDeductAmount - this.rollbackAmount + this.clampedDiffAmount) * 100
    ) / 100;
    const actualNet = Math.round(this.netUsageAmount * 100) / 100;
    const amountMatches = Math.abs(expectedNet - actualNet) < 0.01;
    const rowMatches =
      this.accountedRows + this.ignoredRows + this.unmappedRows === this.totalLedgerRows;
    const isBalanced = amountMatches && rowMatches && this.unmappedRows === 0;

    const notes: string[] = [];
    if (this.absConvertedCount > 0) {
      notes.push(
        `检测到 ${this.absConvertedCount} 条带负号金额流水（如扣费记作 -100），已自动按绝对值入账，避免被误算为 0。`
      );
    }
    if (this.clampedDiffAmount > 0) {
      notes.push(
        `存在回滚/退款大于当周毛消耗的记录（差额共 ${this.clampedDiffAmount.toLocaleString("zh-CN")}），净消耗已保底为 0，请在核账时关注跨周退款。`
      );
    }
    if (this.unmappedRows > 0) {
      const sample = unmappedEventValues
        .slice(0, 5)
        .map((u) => `${u.value}(${u.count}条)`)
        .join("、");
      notes.push(`有 ${this.unmappedRows} 条流水状态未配置映射规则：${sample}，请确认是否遗漏记账。`);
    }
    if (isBalanced) {
      notes.push("流水条数与金额双维度对账完全平衡（毛消耗 - 回滚 + 截断差额 = 入库净消耗）。");
    }

    const balanceFormula = `毛消耗(${this.grossDeductAmount.toLocaleString("zh-CN")}) - 回滚冲减(${this.rollbackAmount.toLocaleString("zh-CN")})${
      this.clampedDiffAmount > 0
        ? ` + 归零截断差额(${this.clampedDiffAmount.toLocaleString("zh-CN")})`
        : ""
    } = 入库净消耗(${actualNet.toLocaleString("zh-CN")})`;

    return {
      enabled: true,
      totalLedgerRows: this.totalLedgerRows,
      accountedRows: this.accountedRows,
      ignoredRows: this.ignoredRows,
      unmappedRows: this.unmappedRows,
      unmappedEventValues,
      absConvertedCount: this.absConvertedCount,
      grossDeductAmount: Math.round(this.grossDeductAmount * 100) / 100,
      rollbackAmount: Math.round(this.rollbackAmount * 100) / 100,
      clampedDiffAmount: Math.round(this.clampedDiffAmount * 100) / 100,
      netUsageAmount: actualNet,
      customSumAmount: Math.round(this.customSumAmount * 100) / 100,
      outcomeAmount: Math.round(this.outcomeAmount * 100) / 100,
      isBalanced,
      balanceFormula,
      notes,
    };
  }
}

export function suggestActionForEventValue(value: string): {
  action: EventActionTarget;
  customMetricKey?: string;
  customMetricUnit?: string;
} {
  const v = value.trim().toLowerCase();
  if (/(回滚|退款|退还|冲正|refund|rollback|revert)/i.test(v)) {
    return { action: "rollback_and_fail" };
  }
  if (/(消耗|扣除|扣费|使用|消费|deduct|consume|spend|debit)/i.test(v)) {
    return { action: "usage_and_submit" };
  }
  if (/(获取|赠送|发放|充值|奖励|grant|bonus|credit|topup|add)/i.test(v)) {
    return {
      action: "custom_metric_sum",
      customMetricKey: "赠送/获取额度",
      customMetricUnit: "",
    };
  }
  if (/(失败|报错|错误|超时|异常|fail|error|timeout|reject)/i.test(v)) {
    return { action: "fail_only" };
  }
  if (/(下载|采纳|导出|确认|发布|成交|download|adopt|export|confirm|publish)/i.test(v)) {
    return { action: "adopt_only" };
  }
  if (/(成功|完成|通过|success|succeeded|done|complete)/i.test(v)) {
    return { action: "success_only" };
  }
  if (/(发起|提交|创建|排队|submit|request|create|start)/i.test(v)) {
    return { action: "submit_only" };
  }
  if (/(到期|过期|注销|作废|expire|cancel)/i.test(v)) {
    return { action: "ignore" };
  }
  return {
    action: "custom_metric_count",
    customMetricKey: `${value.trim().slice(0, 20)}次数`,
    customMetricUnit: "次",
  };
}

/**
 * 扫描样本行，同时完成两项自动探测：
 * 1. 识别所有可用于「自定义核心指标」的数值列；
 * 2. 识别是否为原始流水/状态日志表（例如 变动类型=获取(+)/消耗(-)/回滚(+) 或 状态=成功/失败/超时）并给出自动算账建议。
 */
export function inspectTableSemantics(
  headers: string[],
  dataLines: string[],
  colIdx: Record<CanonicalField, number>
): {
  candidateNumericColumns: CandidateNumericColumn[];
  suggestedEventPivot?: SuggestedEventPivot;
} {
  const sampleCount = Math.min(dataLines.length, 600);
  const parsedSamples: string[][] = [];
  for (let i = 0; i < sampleCount; i++) {
    parsedSamples.push(parseCsvLine(dataLines[i]));
  }

  const indexToStandard = new Map<number, CanonicalField>();
  for (const [k, idx] of Object.entries(colIdx) as Array<[CanonicalField, number]>) {
    if (idx >= 0) indexToStandard.set(idx, k);
  }

  const candidateNumericColumns: CandidateNumericColumn[] = [];
  const skipNumericCols = new Set<number>([colIdx.id, colIdx.name, colIdx.owner, colIdx.period]);

  for (let c = 0; c < headers.length; c++) {
    const h = headers[c];
    if (!h || skipNumericCols.has(c)) continue;
    // 跳过明显为 ID / 时间戳 / 电话的列名
    if (/(^|_)(id|uid|time|timestamp|date|day|phone|mobile|email)(_|$)/i.test(h)) continue;

    let nonEmpty = 0;
    let numericHits = 0;
    let firstSample = "";
    for (let r = 0; r < parsedSamples.length; r++) {
      const val = cleanTextCell(parsedSamples[r][c], "");
      if (!val) continue;
      nonEmpty++;
      const cleaned = val.replace(/[,\s_]/g, "");
      if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
        numericHits++;
        if (!firstSample) firstSample = val;
      }
    }
    if (nonEmpty > 0 && numericHits / nonEmpty >= 0.7) {
      candidateNumericColumns.push({
        columnName: h,
        mappedStandardField: indexToStandard.get(c) || null,
        sampleValue: firstSample || "0",
      });
    }
  }

  // 2. 探测原始流水事件/状态列
  let bestEventCol = -1;
  let bestCounts: Map<string, number> | null = null;
  let bestScore = -1;

  if (parsedSamples.length >= 3) {
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c];
      if (!h) continue;
      if (c === colIdx.id || c === colIdx.name || c === colIdx.owner || c === colIdx.period) {
        continue;
      }
      const isNameMatch = EVENT_COL_NAME_RE.test(h.trim());
      if (!isNameMatch) continue;

      const valueCounts = new Map<string, number>();
      let totalNonEmpty = 0;
      for (let r = 0; r < parsedSamples.length; r++) {
        const val = cleanTextCell(parsedSamples[r][c], "");
        if (!val) continue;
        totalNonEmpty++;
        valueCounts.set(val, (valueCounts.get(val) || 0) + 1);
      }

      if (totalNonEmpty >= 2 && valueCounts.size >= 2 && valueCounts.size <= 12) {
        // 排除纯数字编码列（如 status=1/2）除非包含明确的语义中文/英文状态词
        const keys = Array.from(valueCounts.keys());
        const allPureDigits = keys.every((k) => /^\d+$/.test(k));
        if (allPureDigits) continue;

        const semanticHits = keys.filter(
          (k) => suggestActionForEventValue(k).action !== "custom_metric_count"
        ).length;
        const score = semanticHits * 10 + (isNameMatch ? 5 : 0);
        if (score > bestScore) {
          bestScore = score;
          bestEventCol = c;
          bestCounts = valueCounts;
        }
      }
    }
  }

  if (bestEventCol === -1 || !bestCounts) {
    return { candidateNumericColumns };
  }

  // 推荐配套的金额/积分/数量列
  let amountColumn: string | undefined;
  if (colIdx.usage >= 0 && headers[colIdx.usage]) {
    amountColumn = headers[colIdx.usage];
  } else {
    const matchedNum = candidateNumericColumns.find((col) =>
      AMOUNT_COL_NAME_RE.test(col.columnName)
    );
    amountColumn = matchedNum?.columnName || candidateNumericColumns[0]?.columnName;
  }

  const distinctValues: SuggestedEventValue[] = Array.from(bestCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([value, count]) => {
      const sug = suggestActionForEventValue(value);
      return {
        value,
        count,
        suggestedAction: sug.action,
        suggestedCustomMetricKey: sug.customMetricKey,
        suggestedCustomMetricUnit: sug.customMetricUnit,
      };
    });

  return {
    candidateNumericColumns,
    suggestedEventPivot: {
      eventTypeColumn: headers[bestEventCol],
      amountColumn,
      distinctValues,
    },
  };
}

export interface CustomMetricBucket {
  sum: number;
  count: number;
  max: number;
  aggregation: MetricAggregation;
}

export function addValueToCustomBucket(
  map: Record<string, CustomMetricBucket>,
  key: string,
  val: number,
  aggregation: MetricAggregation
): void {
  const existing = map[key];
  if (!existing) {
    map[key] = { sum: val, count: 1, max: val, aggregation };
  } else {
    existing.sum += val;
    existing.count += 1;
    if (val > existing.max) existing.max = val;
  }
}

export function mergeCustomBucketMaps(
  target: Record<string, CustomMetricBucket>,
  source: Record<string, CustomMetricBucket>
): void {
  for (const [key, b] of Object.entries(source)) {
    const ex = target[key];
    if (!ex) {
      target[key] = { ...b };
    } else {
      ex.sum += b.sum;
      ex.count += b.count;
      if (b.max > ex.max) ex.max = b.max;
    }
  }
}

export function finalizeCustomBuckets(
  map: Record<string, CustomMetricBucket>
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [key, b] of Object.entries(map)) {
    let finalVal = b.sum;
    if (b.aggregation === "avg") {
      finalVal = b.count > 0 ? b.sum / b.count : 0;
    } else if (b.aggregation === "max") {
      finalVal = b.max;
    }
    result[key] = Math.round(finalVal * 100) / 100;
  }
  return result;
}

export function collectEventPivotMetricDefs(
  mappings: EventValueMapping[]
): CustomMetricDefinition[] {
  const defs: CustomMetricDefinition[] = [];
  for (const m of mappings) {
    if (
      (m.action === "custom_metric_sum" || m.action === "custom_metric_count") &&
      m.customMetricKey?.trim()
    ) {
      const key = m.customMetricKey.trim();
      defs.push({
        key,
        label: key,
        unit: m.customMetricUnit?.trim() || (m.action === "custom_metric_count" ? "次" : ""),
        aggregation: "sum",
      });
    }
  }
  return defs;
}
