export interface UsageRow {
  id: number;
  ak_id: string;
  customer_name: string;
  bd_name: string;
  week_label: string;
  chars_used: number;
  video_views: number;
  tasks_submitted: number;
  tasks_failed: number;
  tasks_succeeded: number;
  tasks_downloaded: number;
  created_at?: string;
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
  ak_id: string;
  customer_name: string;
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
  | "低下载预警"
  | "健康高产"
  | "潜力观察"
  | "常规平稳";

export type EffectiveTier = HealthTier | "宽限期观察" | "干预复测观察";

export type ChurnRiskSignal =
  | "算力空耗风险"
  | "硬失败流失风险"
  | "效果不满/Badcase流失风险"
  | "无明显风险";

export type RiskTag =
  | "算力空耗-连续异常"
  | "算力空耗-首次预警"
  | "硬失败预警"
  | "低下载Badcase";

export interface RuleThresholds {
  highBurnCharsThreshold: number;
  lowViewThreshold: number;
  shutdownConsecutiveWeeks: number;
  minSubmittedForFailureRate: number;
  highFailureRatePct: number;
  minSucceededForDownloadRate: number;
  lowDownloadRatePct: number;
  healthyCharsThreshold: number;
  healthyViewsThreshold: number;
  potentialMaxCharsThreshold: number;
  potentialViewsThreshold: number;
}

export interface CustomerEvaluation {
  ak_id: string;
  customer_name: string;
  bd_name: string;
  latest_week: string;
  latest_chars_used: number;
  latest_video_views: number;
  latest_tasks_submitted: number;
  latest_tasks_failed: number;
  latest_tasks_succeeded: number;
  latest_tasks_downloaded: number;
  failure_rate: number;
  download_rate: number;
  prev_failure_rate: number | null;
  prev_download_rate: number | null;
  failure_rate_delta: number | null;
  download_rate_delta: number | null;
  consecutive_anomaly_weeks: number;
  raw_tier: HealthTier;
  effective_tier: EffectiveTier;
  churn_risk_signal: ChurnRiskSignal;
  risk_tags: RiskTag[];
  secondary_risk_notes: string[];
  active_memory_rule: MemoryRuleRow | null;
  active_memory_rules: MemoryRuleRow[];
  recommended_action: string;
  history: Array<{
    week_label: string;
    chars_used: number;
    video_views: number;
    tasks_submitted: number;
    tasks_failed: number;
    tasks_succeeded: number;
    tasks_downloaded: number;
  }>;
}

export interface InspectionResult {
  taskId: string;
  weekLabel: string;
  generatedAt: string;
  llmMode: "live" | "mock";
  model: string;
  totalCustomers: number;
  totalCharsUsed: number;
  totalVideoViews: number;
  totalTasksSubmitted: number;
  totalTasksFailed: number;
  totalTasksSucceeded: number;
  totalTasksDownloaded: number;
  overallFailureRate: number;
  overallDownloadRate: number;
  summaryCounts: Record<EffectiveTier, number>;
  evaluations: CustomerEvaluation[];
  healthReportMarkdown: string;
  bdScriptsMarkdown: string;
}
