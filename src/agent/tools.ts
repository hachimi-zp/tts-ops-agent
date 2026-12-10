import type OpenAI from "openai";
import type {
  CustomerEvaluation,
  EffectiveTier,
  MemoryRuleRow,
  RuleThresholds,
} from "../types.js";

export interface OpsToolContext {
  weekLabel: string;
  evaluations: CustomerEvaluation[];
  thresholds: RuleThresholds;
  memoryRules: MemoryRuleRow[];
}

export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
}

/**
 * OpenAI Function Calling / Tool Calling 声明清单（只读按需查库，避免全量 JSON 灌入 Prompt）
 */
export const OPS_AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_overview_kpi",
      description:
        "获取当周全链路大盘 KPI 聚合指标（总客户数、总算力消耗、总分发、全局失败率、全局下载率、各健康度分级数量与高危空耗占比）。回答大盘总览或汇总问题时优先调用。",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_customers_by_tier",
      description:
        "按健康度分级、风险标签或对接 BD 筛选客户明细列表，并支持按消耗/失败率/下载率排序和条数限制。",
      parameters: {
        type: "object",
        properties: {
          effective_tier: {
            type: "string",
            description:
              "有效分级过滤：建议关停 / 高失败预警 / 低下载预警 / 空耗预警 / 宽限期观察 / 干预复测观察 / 潜力观察 / 健康高产 / 常规平稳",
          },
          risk_tag: {
            type: "string",
            description:
              "并发风险标签过滤：算力空耗-连续异常 / 算力空耗-首次预警 / 硬失败预警 / 低下载Badcase",
          },
          bd_name: {
            type: "string",
            description: "按对接 BD 姓名过滤",
          },
          only_abnormal: {
            type: "boolean",
            description: "是否仅返回存在任意异常风险标签或异常分级的客户",
          },
          sort_by: {
            type: "string",
            enum: ["chars_used", "failure_rate", "download_rate", "video_views"],
            description: "排序指标（默认按风险优先级）",
          },
          limit: {
            type: "integer",
            description: "返回最大条数（默认 15，最大 50）",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_customer_detail",
      description:
        "按客户名或 AK 精确/模糊查询单个客户的完整全链路漏斗数据、近 4 周趋势、并发风险标签与生效中的跨周记忆规则。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "客户名称或 ak_id（例如 '麦田知识科普馆' 或 'ak_018'）",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_bd_waste_ranking",
      description:
        "按对接 BD 聚合统计名下算力空耗客户数、总空耗字符数、未豁免空耗字符数以及异常客户明细，并按空耗从高到低排序。",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_memory_rules",
      description: "查询当前生效中的跨周期业务记忆规则（宽限期防误杀与干预复测观察）。",
      parameters: {
        type: "object",
        properties: {
          ak_id: {
            type: "string",
            description: "可选：按客户 AK 过滤",
          },
          rule_type: {
            type: "string",
            enum: ["grace_period", "intervention_watch"],
            description: "可选：按规则类型过滤",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_rule_thresholds",
      description: "获取当前生效的业务健康度分级阈值配置（空耗、高失败、低下载、健康高产、潜力观察）。",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

function compactCustomer(e: CustomerEvaluation) {
  return {
    ak_id: e.ak_id,
    customer_name: e.customer_name,
    bd_name: e.bd_name,
    chars_used: e.latest_chars_used,
    video_views: e.latest_video_views,
    tasks_submitted: e.latest_tasks_submitted,
    tasks_failed: e.latest_tasks_failed,
    tasks_succeeded: e.latest_tasks_succeeded,
    tasks_downloaded: e.latest_tasks_downloaded,
    failure_rate_pct: e.failure_rate,
    download_rate_pct: e.download_rate,
    failure_rate_delta_pct: e.failure_rate_delta,
    download_rate_delta_pct: e.download_rate_delta,
    consecutive_anomaly_weeks: e.consecutive_anomaly_weeks,
    raw_tier: e.raw_tier,
    effective_tier: e.effective_tier,
    churn_risk_signal: e.churn_risk_signal,
    risk_tags: e.risk_tags,
    secondary_risk_notes: e.secondary_risk_notes,
    memory_rules: e.active_memory_rules.map((r) => ({
      rule_type: r.rule_type,
      valid_until: r.valid_until,
      reason: r.reason,
    })),
    recommended_action: e.recommended_action,
  };
}

/**
 * 执行 Agent 工具调用（确定性、只读、结果体积受控）
 */
export function executeOpsTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: OpsToolContext
): Record<string, unknown> {
  const { weekLabel, evaluations, thresholds, memoryRules } = ctx;

  switch (toolName) {
    case "get_overview_kpi": {
      const counts: Record<EffectiveTier, number> = {
        建议关停: 0,
        高失败预警: 0,
        低下载预警: 0,
        空耗预警: 0,
        宽限期观察: 0,
        干预复测观察: 0,
        潜力观察: 0,
        健康高产: 0,
        常规平稳: 0,
      };
      let totalChars = 0;
      let totalViews = 0;
      let totalSubmitted = 0;
      let totalFailed = 0;
      let totalSucceeded = 0;
      let totalDownloaded = 0;
      let wastedChars = 0;

      for (const e of evaluations) {
        counts[e.effective_tier]++;
        totalChars += e.latest_chars_used;
        totalViews += e.latest_video_views;
        totalSubmitted += e.latest_tasks_submitted;
        totalFailed += e.latest_tasks_failed;
        totalSucceeded += e.latest_tasks_succeeded;
        totalDownloaded += e.latest_tasks_downloaded;
        if (e.effective_tier === "建议关停" || e.effective_tier === "空耗预警") {
          wastedChars += e.latest_chars_used;
        }
      }

      return {
        weekLabel,
        totalCustomers: evaluations.length,
        totalCharsUsed: totalChars,
        totalVideoViews: totalViews,
        totalTasksSubmitted: totalSubmitted,
        totalTasksFailed: totalFailed,
        totalTasksSucceeded: totalSucceeded,
        totalTasksDownloaded: totalDownloaded,
        overallFailureRatePct:
          totalSubmitted > 0 ? Number(((totalFailed / totalSubmitted) * 100).toFixed(1)) : 0,
        overallDownloadRatePct:
          totalSucceeded > 0 ? Number(((totalDownloaded / totalSucceeded) * 100).toFixed(1)) : 0,
        highRiskWastedChars: wastedChars,
        wasteRatioPct:
          totalChars > 0 ? Number(((wastedChars / totalChars) * 100).toFixed(1)) : 0,
        summaryCounts: counts,
      };
    }

    case "list_customers_by_tier": {
      let filtered = [...evaluations];
      const tier = typeof args.effective_tier === "string" ? args.effective_tier.trim() : "";
      const riskTag = typeof args.risk_tag === "string" ? args.risk_tag.trim() : "";
      const bdName = typeof args.bd_name === "string" ? args.bd_name.trim() : "";
      const onlyAbnormal = Boolean(args.only_abnormal);
      const sortBy = typeof args.sort_by === "string" ? args.sort_by : "";
      const rawLimit = Number(args.limit);
      const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, Math.round(rawLimit))) : 15;

      if (tier) {
        filtered = filtered.filter((e) => e.effective_tier === tier || e.raw_tier === tier);
      }
      if (riskTag) {
        filtered = filtered.filter((e) => e.risk_tags.includes(riskTag as any));
      }
      if (bdName) {
        filtered = filtered.filter((e) => e.bd_name === bdName);
      }
      if (onlyAbnormal) {
        filtered = filtered.filter(
          (e) =>
            e.risk_tags.length > 0 ||
            e.effective_tier === "宽限期观察" ||
            e.effective_tier === "干预复测观察"
        );
      }

      if (sortBy === "chars_used") {
        filtered.sort((a, b) => b.latest_chars_used - a.latest_chars_used);
      } else if (sortBy === "failure_rate") {
        filtered.sort((a, b) => b.failure_rate - a.failure_rate);
      } else if (sortBy === "download_rate") {
        filtered.sort((a, b) => a.download_rate - b.download_rate);
      } else if (sortBy === "video_views") {
        filtered.sort((a, b) => b.latest_video_views - a.latest_video_views);
      }

      return {
        weekLabel,
        matchedTotal: filtered.length,
        returnedCount: Math.min(filtered.length, limit),
        customers: filtered.slice(0, limit).map(compactCustomer),
      };
    }

    case "get_customer_detail": {
      const q = String(args.query || "").trim().toLowerCase();
      if (!q) {
        return { found: false, message: "缺少查询关键词 query" };
      }
      const match =
        evaluations.find((e) => e.ak_id.toLowerCase() === q) ||
        evaluations.find((e) => e.customer_name.toLowerCase() === q) ||
        evaluations.find(
          (e) =>
            e.customer_name.toLowerCase().includes(q) ||
            q.includes(e.customer_name.toLowerCase())
        );

      if (!match) {
        return { found: false, query: args.query, message: "未找到匹配客户" };
      }

      return {
        found: true,
        customer: {
          ...compactCustomer(match),
          history: match.history,
        },
      };
    }

    case "get_bd_waste_ranking": {
      const abnormal = evaluations.filter(
        (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
      );
      const byBd = new Map<
        string,
        {
          bd_name: string;
          total_wasted_chars: number;
          unexempted_wasted_chars: number;
          customer_count: number;
          customers: Array<{
            ak_id: string;
            customer_name: string;
            effective_tier: EffectiveTier;
            chars_used: number;
            video_views: number;
          }>;
        }
      >();

      for (const e of abnormal) {
        const entry = byBd.get(e.bd_name) || {
          bd_name: e.bd_name,
          total_wasted_chars: 0,
          unexempted_wasted_chars: 0,
          customer_count: 0,
          customers: [],
        };
        entry.total_wasted_chars += e.latest_chars_used;
        if (e.effective_tier !== "宽限期观察") {
          entry.unexempted_wasted_chars += e.latest_chars_used;
        }
        entry.customer_count++;
        entry.customers.push({
          ak_id: e.ak_id,
          customer_name: e.customer_name,
          effective_tier: e.effective_tier,
          chars_used: e.latest_chars_used,
          video_views: e.latest_video_views,
        });
        byBd.set(e.bd_name, entry);
      }

      const ranking = Array.from(byBd.values()).sort(
        (a, b) => b.total_wasted_chars - a.total_wasted_chars
      );
      return { weekLabel, ranking };
    }

    case "list_memory_rules": {
      const akFilter = typeof args.ak_id === "string" ? args.ak_id.trim().toLowerCase() : "";
      const typeFilter = typeof args.rule_type === "string" ? args.rule_type.trim() : "";
      const filtered = memoryRules.filter((r) => {
        if (akFilter && r.ak_id.toLowerCase() !== akFilter) return false;
        if (typeFilter && r.rule_type !== typeFilter) return false;
        return true;
      });
      return {
        weekLabel,
        count: filtered.length,
        rules: filtered.slice(0, 50).map((r) => ({
          id: r.id,
          ak_id: r.ak_id,
          customer_name: r.customer_name,
          rule_type: r.rule_type,
          valid_until: r.valid_until,
          reason: r.reason,
        })),
      };
    }

    case "get_rule_thresholds": {
      return { weekLabel, thresholds };
    }

    default:
      return { error: `未知工具：${toolName}` };
  }
}

/**
 * 为周报/BD 话术大模型构造精简可控的上下文载荷：
 * 始终提供完整大盘聚合指标 + 全部异常/观察客户（最多 60 家）+ Top 10 潜力/高产标杆，
 * 其余常规健康客户以聚合统计摘要传入，避免数百/数千家客户撑爆 Prompt 上下文。
 */
export function buildLeanInspectionPromptPayload(
  weekLabel: string,
  evaluations: CustomerEvaluation[],
  thresholds: RuleThresholds
) {
  const overview = executeOpsTool("get_overview_kpi", {}, {
    weekLabel,
    evaluations,
    thresholds,
    memoryRules: [],
  });

  const abnormalOrWatch = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低下载预警" ||
      e.effective_tier === "宽限期观察" ||
      e.effective_tier === "干预复测观察"
  );

  const potentialAndHealthy = evaluations.filter(
    (e) => e.effective_tier === "潜力观察" || e.effective_tier === "健康高产"
  );
  const normal = evaluations.filter((e) => e.effective_tier === "常规平稳");

  const maxAbnormalDetail = 60;
  const maxBenchmarkDetail = 10;

  return {
    weekLabel,
    thresholds,
    overview,
    abnormal_and_watch_customers: abnormalOrWatch
      .slice(0, maxAbnormalDetail)
      .map(compactCustomer),
    abnormal_truncated_count: Math.max(0, abnormalOrWatch.length - maxAbnormalDetail),
    top_benchmark_customers: potentialAndHealthy
      .slice(0, maxBenchmarkDetail)
      .map(compactCustomer),
    healthy_and_potential_aggregate: {
      total_count: potentialAndHealthy.length,
      total_chars_used: potentialAndHealthy.reduce((s, e) => s + e.latest_chars_used, 0),
      total_video_views: potentialAndHealthy.reduce((s, e) => s + e.latest_video_views, 0),
    },
    normal_customers_aggregate: {
      total_count: normal.length,
      total_chars_used: normal.reduce((s, e) => s + e.latest_chars_used, 0),
      total_video_views: normal.reduce((s, e) => s + e.latest_video_views, 0),
      recovered_from_intervention: normal
        .filter((e) => e.active_memory_rules.some((r) => r.rule_type === "intervention_watch"))
        .map(compactCustomer),
    },
  };
}
