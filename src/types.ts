export interface UsageRow {
  id: number;
  ak_id: string;
  customer_name: string;
  bd_name: string;
  week_label: string;
  chars_used: number;
  video_views: number;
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
  | "健康高产"
  | "潜力观察"
  | "常规平稳";

export type EffectiveTier = HealthTier | "宽限期观察";

export interface CustomerEvaluation {
  ak_id: string;
  customer_name: string;
  bd_name: string;
  latest_week: string;
  latest_chars_used: number;
  latest_video_views: number;
  consecutive_anomaly_weeks: number;
  raw_tier: HealthTier;
  effective_tier: EffectiveTier;
  active_memory_rule: MemoryRuleRow | null;
  recommended_action: string;
  history: Array<{
    week_label: string;
    chars_used: number;
    video_views: number;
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
  summaryCounts: Record<EffectiveTier, number>;
  evaluations: CustomerEvaluation[];
  healthReportMarkdown: string;
  bdScriptsMarkdown: string;
}
