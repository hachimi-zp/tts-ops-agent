import type OpenAI from "openai";
import type {
  DomainProfile,
  EffectiveTier,
  EntityEvaluation,
  MemoryRuleRow,
  RuleThresholds,
} from "../types.js";
import { DEFAULT_DOMAIN_PROFILE } from "../rules/domainProfileService.js";
import { addWeeksToLabel } from "./memoryService.js";
import type { PendingAgentAction } from "./sessionService.js";

export interface OpsToolContext {
  periodLabel: string;
  evaluations: EntityEvaluation[];
  thresholds: RuleThresholds;
  memoryRules: MemoryRuleRow[];
  domain?: DomainProfile;
}

export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
}

/**
 * OpenAI Function Calling / Tool Calling 声明清单（7 大只读按需查库工具，完全领域无关）
 */
export const OPS_AGENT_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_overview_kpi",
      description:
        "获取当期全链路大盘 KPI 聚合指标（总主体数、总资源消耗、总有效产出、全局失败率、全局采纳/下载率、各健康度分级数量与高危空耗占比）。回答大盘总览或汇总问题时优先调用。",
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
      name: "list_entities_by_tier",
      description:
        "按健康度分级、并发风险标签或负责人筛选业务主体明细列表，并支持按消耗/产出/失败率/采纳率排序与条数限制。",
      parameters: {
        type: "object",
        properties: {
          effective_tier: {
            type: "string",
            description:
              "有效分级过滤：建议关停 / 高失败预警 / 低采纳预警 / 空耗预警 / 宽限期观察 / 干预复测观察 / 潜力观察 / 健康高产 / 常规平稳",
          },
          risk_tag: {
            type: "string",
            description:
              "并发风险标签过滤：资源空耗-连续异常 / 资源空耗-首次预警 / 硬失败预警 / 低采纳Badcase",
          },
          owner: {
            type: "string",
            description: "按负责人姓名过滤",
          },
          only_abnormal: {
            type: "boolean",
            description: "是否仅返回存在任意异常风险标签或异常分级的主体",
          },
          sort_by: {
            type: "string",
            enum: ["usage", "outcome", "failure_rate", "adoption_rate"],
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
      name: "get_entity_detail",
      description:
        "按任意格式 ID 或名称精确/模糊查询单个业务主体的完整全链路漏斗数据、近 4 期趋势、并发风险标签与生效中的跨周期记忆规则。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "实体名称或唯一 ID（例如 '麦田知识科普馆'、'cust_018' 或 '10086'）",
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
      name: "get_owner_waste_ranking",
      description:
        "按负责人（Owner / CSM / BD）聚合统计名下资源空耗主体数、总空耗量、未豁免空耗量及明细，并按空耗从高到低排序。",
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
          target_id: {
            type: "string",
            description: "可选：按目标实体 ID 过滤",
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
      description: "获取当前生效的业务健康度分级阈值配置。",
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
      name: "get_domain_profile",
      description: "获取当前配置的行业场景与术语定义（如主体称谓、负责人称谓、消耗单位、产出名称、采纳/下载口径）。",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

/**
 * 写操作提案工具（Human-in-the-loop：先生成结构化待确认动作，待用户确认后再真正落库执行）
 */
export const OPS_WRITE_PROPOSAL_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "propose_memory_rule",
      description:
        "提议为某个主体写入跨周期业务记忆（宽限期防误杀 grace_period 或干预复测观察 intervention_watch）。不会立即写库，而是返回待确认方案由用户确认。",
      parameters: {
        type: "object",
        properties: {
          target_id: {
            type: "string",
            description: "目标主体唯一 ID（可先通过 get_entity_detail 或 list_entities_by_tier 查得）",
          },
          rule_type: {
            type: "string",
            enum: ["grace_period", "intervention_watch"],
            description: "规则类型：grace_period=宽限防误杀，intervention_watch=Badcase/高失败干预复测观察",
          },
          weeks: {
            type: "integer",
            description: "宽限或观察周数（默认 2）",
          },
          valid_until: {
            type: "string",
            description: "可选：明确截止周次（YYYY-Www）或日期（YYYY-MM-DD）",
          },
          reason: {
            type: "string",
            description: "业务备注或干预排查动作说明",
          },
        },
        required: ["target_id", "rule_type", "reason"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_delete_memory",
      description: "提议删除指定 ID 的跨周期记忆规则（返回待用户确认方案）。",
      parameters: {
        type: "object",
        properties: {
          rule_id: { type: "integer", description: "要删除的记忆规则数字 ID" },
        },
        required: ["rule_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_trigger_inspection",
      description: "提议立即派发一次后台周期巡检工单（返回待用户确认方案）。",
      parameters: {
        type: "object",
        properties: {
          target_period: {
            type: "string",
            description: "可选：指定巡检周期（如 2026-W10），留空默认最新周期",
          },
        },
        additionalProperties: false,
      },
    },
  },
];

export const OPS_UNIFIED_TOOLS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  ...OPS_AGENT_TOOLS,
  ...OPS_WRITE_PROPOSAL_TOOLS,
];

/**
 * 将写提案工具参数转化为标准 PendingAgentAction（不产生写副作用）
 */
export function buildWriteProposalFromTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: OpsToolContext
): { pendingAction?: PendingAgentAction; toolResponse: Record<string, unknown> } {
  if (toolName === "propose_memory_rule") {
    const rawId = String(args.target_id || "").trim();
    const matched = ctx.evaluations.find(
      (e) => e.id.toLowerCase() === rawId.toLowerCase() || e.name === rawId
    );
    if (!matched) {
      return {
        toolResponse: {
          ok: false,
          error: `未在当前目录中找到主体「${rawId}」，请先调用 list_entities_by_tier 或 get_entity_detail 确认准确 ID。`,
        },
      };
    }
    const ruleType =
      args.rule_type === "intervention_watch" ? "intervention_watch" : "grace_period";
    const weeksNum = Number(args.weeks);
    const weeks = Number.isFinite(weeksNum) && weeksNum >= 1 && weeksNum <= 12 ? Math.round(weeksNum) : 2;
    const validUntil =
      typeof args.valid_until === "string" && args.valid_until.trim()
        ? args.valid_until.trim()
        : addWeeksToLabel(ctx.periodLabel, weeks);
    const reason = String(args.reason || "").trim() || "运营录入跨周期规则";
    const typeLabel = ruleType === "intervention_watch" ? "干预复测观察" : "宽限期防误杀";
    const pendingAction: PendingAgentAction = {
      actionType: "add_memory",
      target_id: matched.id,
      target_name: matched.name,
      rule_type: ruleType,
      valid_until: validUntil,
      reason,
      summary: `为「${matched.name} (${matched.id})」写入【${typeLabel}】记忆（截止 ${validUntil}，备注：${reason}）`,
    };
    return {
      pendingAction,
      toolResponse: {
        ok: true,
        status: "awaiting_user_confirmation",
        proposal: pendingAction,
      },
    };
  }

  if (toolName === "propose_delete_memory") {
    const ruleId = Number(args.rule_id);
    if (!Number.isFinite(ruleId) || ruleId <= 0) {
      return { toolResponse: { ok: false, error: "无效的 rule_id" } };
    }
    const pendingAction: PendingAgentAction = {
      actionType: "delete_memory",
      delete_id: Math.round(ruleId),
      summary: `删除跨周期记忆规则 #${Math.round(ruleId)}`,
    };
    return {
      pendingAction,
      toolResponse: {
        ok: true,
        status: "awaiting_user_confirmation",
        proposal: pendingAction,
      },
    };
  }

  if (toolName === "propose_trigger_inspection") {
    const targetPeriod =
      typeof args.target_period === "string" && args.target_period.trim()
        ? args.target_period.trim()
        : undefined;
    const pendingAction: PendingAgentAction = {
      actionType: "trigger_inspection",
      target_period: targetPeriod,
      summary: targetPeriod
        ? `立即触发 ${targetPeriod} 周期全链路巡检`
        : "立即触发最新周期全链路巡检",
    };
    return {
      pendingAction,
      toolResponse: {
        ok: true,
        status: "awaiting_user_confirmation",
        proposal: pendingAction,
      },
    };
  }

  return { toolResponse: { ok: false, error: `未知写提案工具：${toolName}` } };
}

function compactEntity(e: EntityEvaluation) {
  return {
    id: e.id,
    name: e.name,
    owner: e.owner,
    segment: e.segment,
    usage: e.latest_usage,
    outcome: e.latest_outcome,
    submitted: e.latest_submitted,
    failed: e.latest_failed,
    succeeded: e.latest_succeeded,
    adopted: e.latest_adopted,
    failure_rate_pct: e.failure_rate,
    adoption_rate_pct: e.adoption_rate,
    failure_rate_delta_pct: e.failure_rate_delta,
    adoption_rate_delta_pct: e.adoption_rate_delta,
    consecutive_anomaly_periods: e.consecutive_anomaly_periods,
    raw_tier: e.raw_tier,
    effective_tier: e.effective_tier,
    churn_risk_signal: e.churn_risk_signal,
    risk_tags: e.risk_tags,
    secondary_risk_notes: e.secondary_risk_notes,
    ...(Object.keys(e.custom_metrics || {}).length > 0
      ? {
          custom_metrics: e.custom_metrics,
          custom_metric_delta_pct: e.custom_metric_delta_pct,
        }
      : {}),
    ...(e.custom_alert_hits && e.custom_alert_hits.length > 0
      ? { custom_alert_hits: e.custom_alert_hits }
      : {}),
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
  const { periodLabel, evaluations, thresholds, memoryRules } = ctx;
  const domain = ctx.domain ?? DEFAULT_DOMAIN_PROFILE;

  switch (toolName) {
    case "get_overview_kpi": {
      const counts: Record<EffectiveTier, number> = {
        建议关停: 0,
        高失败预警: 0,
        低采纳预警: 0,
        空耗预警: 0,
        宽限期观察: 0,
        干预复测观察: 0,
        潜力观察: 0,
        健康高产: 0,
        常规平稳: 0,
      };
      let totalUsage = 0;
      let totalOutcome = 0;
      let totalSubmitted = 0;
      let totalFailed = 0;
      let totalSucceeded = 0;
      let totalAdopted = 0;
      let wastedUsage = 0;

      for (const e of evaluations) {
        counts[e.effective_tier]++;
        totalUsage += e.latest_usage;
        totalOutcome += e.latest_outcome;
        totalSubmitted += e.latest_submitted;
        totalFailed += e.latest_failed;
        totalSucceeded += e.latest_succeeded;
        totalAdopted += e.latest_adopted;
        if (e.effective_tier === "建议关停" || e.effective_tier === "空耗预警") {
          wastedUsage += e.latest_usage;
        }
      }

      return {
        periodLabel,
        totalEntities: evaluations.length,
        totalUsage,
        totalOutcome,
        totalSubmitted,
        totalFailed,
        totalSucceeded,
        totalAdopted,
        overallFailureRatePct:
          totalSubmitted > 0 ? Number(((totalFailed / totalSubmitted) * 100).toFixed(1)) : 0,
        overallAdoptionRatePct:
          totalSucceeded > 0 ? Number(((totalAdopted / totalSucceeded) * 100).toFixed(1)) : 0,
        highRiskWastedUsage: wastedUsage,
        wasteRatioPct:
          totalUsage > 0 ? Number(((wastedUsage / totalUsage) * 100).toFixed(1)) : 0,
        customAlertHitCount: evaluations.filter((e) => e.custom_alert_hits.length > 0).length,
        summaryCounts: counts,
      };
    }

    case "list_entities_by_tier": {
      let filtered = [...evaluations];
      const tier = typeof args.effective_tier === "string" ? args.effective_tier.trim() : "";
      const riskTag = typeof args.risk_tag === "string" ? args.risk_tag.trim() : "";
      const owner = typeof args.owner === "string" ? args.owner.trim() : "";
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
      if (owner) {
        filtered = filtered.filter((e) => e.owner === owner);
      }
      if (onlyAbnormal) {
        filtered = filtered.filter(
          (e) =>
            e.risk_tags.length > 0 ||
            e.effective_tier === "宽限期观察" ||
            e.effective_tier === "干预复测观察"
        );
      }

      if (sortBy === "usage") {
        filtered.sort((a, b) => b.latest_usage - a.latest_usage);
      } else if (sortBy === "failure_rate") {
        filtered.sort((a, b) => b.failure_rate - a.failure_rate);
      } else if (sortBy === "adoption_rate") {
        filtered.sort((a, b) => a.adoption_rate - b.adoption_rate);
      } else if (sortBy === "outcome") {
        filtered.sort((a, b) => b.latest_outcome - a.latest_outcome);
      }

      return {
        periodLabel,
        matchedTotal: filtered.length,
        returnedCount: Math.min(filtered.length, limit),
        entities: filtered.slice(0, limit).map(compactEntity),
      };
    }

    case "get_entity_detail": {
      const q = String(args.query || "").trim().toLowerCase();
      if (!q) {
        return { found: false, message: "缺少查询关键词 query" };
      }
      const match =
        evaluations.find((e) => e.id.toLowerCase() === q) ||
        evaluations.find((e) => e.name.toLowerCase() === q) ||
        evaluations.find(
          (e) => e.name.toLowerCase().includes(q) || q.includes(e.name.toLowerCase())
        );

      if (!match) {
        return { found: false, query: args.query, message: "未找到匹配主体" };
      }

      return {
        found: true,
        entity: {
          ...compactEntity(match),
          history: match.history,
        },
      };
    }

    case "get_owner_waste_ranking": {
      const abnormal = evaluations.filter(
        (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
      );
      const byOwner = new Map<
        string,
        {
          owner: string;
          total_wasted_usage: number;
          unexempted_wasted_usage: number;
          entity_count: number;
          entities: Array<{
            id: string;
            name: string;
            effective_tier: EffectiveTier;
            usage: number;
            outcome: number;
          }>;
        }
      >();

      for (const e of abnormal) {
        const entry = byOwner.get(e.owner) || {
          owner: e.owner,
          total_wasted_usage: 0,
          unexempted_wasted_usage: 0,
          entity_count: 0,
          entities: [],
        };
        entry.total_wasted_usage += e.latest_usage;
        if (e.effective_tier !== "宽限期观察") {
          entry.unexempted_wasted_usage += e.latest_usage;
        }
        entry.entity_count++;
        entry.entities.push({
          id: e.id,
          name: e.name,
          effective_tier: e.effective_tier,
          usage: e.latest_usage,
          outcome: e.latest_outcome,
        });
        byOwner.set(e.owner, entry);
      }

      const ranking = Array.from(byOwner.values()).sort(
        (a, b) => b.total_wasted_usage - a.total_wasted_usage
      );
      return { periodLabel, ranking };
    }

    case "list_memory_rules": {
      const idFilter = typeof args.target_id === "string" ? args.target_id.trim().toLowerCase() : "";
      const typeFilter = typeof args.rule_type === "string" ? args.rule_type.trim() : "";
      const filtered = memoryRules.filter((r) => {
        if (idFilter && r.target_id.toLowerCase() !== idFilter) return false;
        if (typeFilter && r.rule_type !== typeFilter) return false;
        return true;
      });
      return {
        periodLabel,
        count: filtered.length,
        rules: filtered.slice(0, 50).map((r) => ({
          id: r.id,
          target_id: r.target_id,
          target_name: r.target_name,
          rule_type: r.rule_type,
          valid_until: r.valid_until,
          reason: r.reason,
        })),
      };
    }

    case "get_rule_thresholds": {
      return { periodLabel, thresholds };
    }

    case "get_domain_profile": {
      return { periodLabel, domain };
    }

    default:
      return { error: `未知工具：${toolName}` };
  }
}

/**
 * 为周报/沟通话术大模型构造精简可控的上下文载荷（领域无关 + 大规模截断保护）
 */
export function buildLeanInspectionPromptPayload(
  periodLabel: string,
  evaluations: EntityEvaluation[],
  thresholds: RuleThresholds,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE
) {
  const overview = executeOpsTool("get_overview_kpi", {}, {
    periodLabel,
    evaluations,
    thresholds,
    memoryRules: [],
    domain,
  });

  const abnormalOrWatch = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低采纳预警" ||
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
    periodLabel,
    domain,
    thresholds,
    overview,
    abnormal_and_watch_entities: abnormalOrWatch
      .slice(0, maxAbnormalDetail)
      .map(compactEntity),
    abnormal_truncated_count: Math.max(0, abnormalOrWatch.length - maxAbnormalDetail),
    top_benchmark_entities: potentialAndHealthy
      .slice(0, maxBenchmarkDetail)
      .map(compactEntity),
    healthy_and_potential_aggregate: {
      total_count: potentialAndHealthy.length,
      total_usage: potentialAndHealthy.reduce((s, e) => s + e.latest_usage, 0),
      total_outcome: potentialAndHealthy.reduce((s, e) => s + e.latest_outcome, 0),
    },
    normal_entities_aggregate: {
      total_count: normal.length,
      total_usage: normal.reduce((s, e) => s + e.latest_usage, 0),
      total_outcome: normal.reduce((s, e) => s + e.latest_outcome, 0),
      recovered_from_intervention: normal
        .filter((e) => e.active_memory_rules.some((r) => r.rule_type === "intervention_watch"))
        .map(compactEntity),
    },
  };
}
