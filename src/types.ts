export interface UsageRow {
  row_id: number;
  id: string;
  name: string;
  owner: string;
  segment?: string;
  period: string;
  usage: number;
  outcome: number;
  submitted: number;
  failed: number;
  succeeded: number;
  adopted: number;
  custom_metrics_json?: string;
  created_at?: string;
}

export type MetricAggregation = "sum" | "avg" | "max";

export interface CustomMetricDefinition {
  key: string;
  label: string;
  unit: string;
  aggregation: MetricAggregation;
  showInTable?: boolean;
}

export interface CustomMetricColumnConfig {
  columnName: string;
  key?: string;
  label?: string;
  unit?: string;
  aggregation?: MetricAggregation;
}

export type EventActionTarget =
  | "ignore"
  | "usage_and_submit"
  | "rollback_and_fail"
  | "submit_only"
  | "success_only"
  | "fail_only"
  | "adopt_only"
  | "outcome_only"
  | "custom_metric_sum"
  | "custom_metric_count";

export interface EventValueMapping {
  value: string;
  action: EventActionTarget;
  customMetricKey?: string;
  customMetricUnit?: string;
}

export interface EventPivotConfig {
  enabled: boolean;
  eventTypeColumn: string;
  amountColumn?: string;
  valueMappings: EventValueMapping[];
}

export type CustomRuleOperator =
  | ">"
  | "<"
  | ">="
  | "<="
  | "=="
  | "delta_up_pct"
  | "delta_down_pct";

export interface CustomRuleCondition {
  metricKey: string;
  operator: CustomRuleOperator;
  value: number;
}

export interface CustomAlertRule {
  id: number;
  name: string;
  severity: "critical" | "warning" | "info";
  conditions: CustomRuleCondition[];
  actionNote: string;
  isActive: boolean;
  createdAt?: string;
}

export interface CustomAlertHit {
  ruleId: number;
  name: string;
  severity: "critical" | "warning" | "info";
  summary: string;
  actionNote: string;
}

export type TaskStatus = "pending" | "running" | "completed" | "failed";

export interface TaskRow {
  id: string;
  task_type: string;
  payload: string | null;
  status: TaskStatus;
  result_summary: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryRuleRow {
  id: number;
  target_id: string;
  target_name: string;
  rule_type: string;
  reason: string;
  valid_until: string;
  created_by: string;
  is_active: number;
  created_at: string;
}

export type HealthTier =
  | "建议关停"
  | "空耗预警"
  | "高失败预警"
  | "低采纳预警"
  | "健康高产"
  | "潜力观察"
  | "常规平稳";

export type EffectiveTier = HealthTier | "宽限期观察" | "干预复测观察";

export type ChurnRiskSignal =
  | "资源空耗风险"
  | "硬失败流失风险"
  | "效果不满/Badcase流失风险"
  | "无明显风险";

export type RiskTag =
  | "资源空耗-连续异常"
  | "资源空耗-首次预警"
  | "硬失败预警"
  | "低采纳Badcase"
  | "环比突变预警"
  | "自定义规则预警";

export type DomainPresetId = "general_ai_api" | "aigc_media" | "enterprise_saas" | "custom";

export interface DomainProfile {
  presetId: DomainPresetId;
  presetName: string;
  appTitle: string;
  appSubtitle: string;
  entityLabel: string;
  idLabel: string;
  ownerLabel: string;
  usageLabel: string;
  usageUnit: string;
  outcomeLabel: string;
  outcomeUnit: string;
  submittedLabel: string;
  failedLabel: string;
  succeededLabel: string;
  adoptedLabel: string;
  adoptionRateLabel: string;
  sampleIdPrefix: string;
}

export interface RuleThresholds {
  highBurnUsageThreshold: number;
  lowOutcomeThreshold: number;
  shutdownConsecutivePeriods: number;
  minSubmittedForFailureRate: number;
  highFailureRatePct: number;
  minSucceededForAdoptionRate: number;
  lowAdoptionRatePct: number;
  failureRateJumpAlertPct: number;
  adoptionRateDropAlertPct: number;
  healthyUsageThreshold: number;
  healthyOutcomeThreshold: number;
  potentialMaxUsageThreshold: number;
  potentialOutcomeThreshold: number;
}

export interface SegmentRulePolicy {
  segment: string;
  thresholds: Partial<RuleThresholds>;
  updatedAt?: string;
}

export interface AlertReasonTrace {
  kind:
    | "high_burn"
    | "high_failure"
    | "low_adoption"
    | "wow_delta"
    | "custom_rule"
    | "memory_override";
  severity: "critical" | "warning" | "info";
  title: string;
  metricName: string;
  actualValue: string;
  thresholdValue: string;
  ruleSource: string;
  explanation: string;
}

export interface RuleVersionRecord {
  version: number;
  changeSummary: string;
  changedBy: string;
  ruleThresholds: RuleThresholds;
  segmentPolicies: SegmentRulePolicy[];
  customAlertRules: CustomAlertRule[];
  createdAt: string;
}

export interface PeriodReplaySummary {
  period: string;
  totalEntities: number;
  abnormalCount: number;
  totalUsage: number;
  overallFailureRate: number;
  overallAdoptionRate: number;
}

export interface EntityEvaluation {
  id: string;
  name: string;
  owner: string;
  segment: string;
  latest_period: string;
  latest_usage: number;
  latest_outcome: number;
  latest_submitted: number;
  latest_failed: number;
  latest_succeeded: number;
  latest_adopted: number;
  failure_rate: number;
  adoption_rate: number;
  prev_failure_rate: number | null;
  prev_adoption_rate: number | null;
  failure_rate_delta: number | null;
  adoption_rate_delta: number | null;
  consecutive_anomaly_periods: number;
  raw_tier: HealthTier;
  effective_tier: EffectiveTier;
  churn_risk_signal: ChurnRiskSignal;
  risk_tags: RiskTag[];
  secondary_risk_notes: string[];
  active_memory_rule: MemoryRuleRow | null;
  active_memory_rules: MemoryRuleRow[];
  recommended_action: string;
  custom_metrics: Record<string, number>;
  custom_metric_delta_pct: Record<string, number | null>;
  custom_alert_hits: CustomAlertHit[];
  applied_policy_source?: string;
  alert_reasons?: AlertReasonTrace[];
  history: Array<{
    period: string;
    usage: number;
    outcome: number;
    submitted: number;
    failed: number;
    succeeded: number;
    adopted: number;
    custom_metrics?: Record<string, number>;
  }>;
}

export type CustomerEvaluation = EntityEvaluation;

export interface InspectionResult {
  taskId: string;
  periodLabel: string;
  generatedAt: string;
  llmMode: "live" | "mock";
  model: string;
  domainProfile: DomainProfile;
  totalEntities: number;
  totalUsage: number;
  totalOutcome: number;
  totalSubmitted: number;
  totalFailed: number;
  totalSucceeded: number;
  totalAdopted: number;
  overallFailureRate: number;
  overallAdoptionRate: number;
  summaryCounts: Record<EffectiveTier, number>;
  evaluations: EntityEvaluation[];
  healthReportMarkdown: string;
  ownerScriptsMarkdown: string;
}

export type ImportIssueCode =
  | "MISSING_KEY_OR_PERIOD"
  | "INVALID_PERIOD"
  | "MISSING_NUMBER"
  | "INVALID_NUMBER"
  | "NEGATIVE_NUMBER"
  | "ABS_CONVERTED"
  | "FUNNEL_CLAMPED"
  | "UNMAPPED_EVENT"
  | "ROLLBACK_EXCEEDS_USAGE";

export interface ImportRowIssue {
  tableName: string;
  rowNumber: number;
  entityId?: string;
  columnName?: string;
  rawValue?: string;
  severity: "error" | "warning";
  code: ImportIssueCode;
  message: string;
  resolution: string;
}

export interface LedgerReconciliationReport {
  enabled: boolean;
  totalLedgerRows: number;
  accountedRows: number;
  ignoredRows: number;
  unmappedRows: number;
  unmappedEventValues: Array<{ value: string; count: number }>;
  absConvertedCount: number;
  grossDeductAmount: number;
  rollbackAmount: number;
  clampedDiffAmount: number;
  netUsageAmount: number;
  customSumAmount: number;
  outcomeAmount: number;
  isBalanced: boolean;
  balanceFormula: string;
  notes: string[];
}

export interface ImportQualityReport {
  totalSourceRows: number;
  parsedRows: number;
  skippedRows: number;
  missingCellCount: number;
  invalidNumberCount: number;
  negativeNumberCount: number;
  protectedFields: string[];
  insertedRows: number;
  updatedRows: number;
  totalIssueCount: number;
  rowIssues: ImportRowIssue[];
  reconciliation: LedgerReconciliationReport | null;
}

export interface ImportBatchRecord {
  id: number;
  batchId: string;
  sourceType: "single_csv" | "multi_table";
  sourceNames: string[];
  mode: "upsert" | "replace";
  importedRows: number;
  insertedRows: number;
  updatedRows: number;
  skippedRows: number;
  issueCount: number;
  protectedFields: string[];
  reconciliation: LedgerReconciliationReport | null;
  rowIssues: ImportRowIssue[];
  rollbackSnapshotFile: string | null;
  rolledBack: boolean;
  createdAt: string;
}

export interface MetricGlossaryItem {
  id: string;
  name: string;
  category: "core_kpi" | "funnel" | "tier_rule" | "custom_metric" | "data_governance";
  formula: string;
  numerator?: string;
  denominator?: string;
  missingValuePolicy: string;
  description: string;
}

export interface MetricGlossaryDoc {
  generatedAt: string;
  presetName: string;
  items: MetricGlossaryItem[];
}
