import type {
  ChurnRiskSignal,
  CustomAlertHit,
  CustomAlertRule,
  CustomRuleCondition,
  DomainProfile,
  EffectiveTier,
  EntityEvaluation,
  HealthTier,
  MemoryRuleRow,
  RiskTag,
  RuleThresholds,
  SegmentRulePolicy,
  UsageRow,
} from "../types.js";
import { formatCustomOperatorLabel } from "./customMetricsService.js";
import { DEFAULT_DOMAIN_PROFILE } from "./domainProfileService.js";
import {
  DEFAULT_RULE_THRESHOLDS,
  resolveThresholdsForSegment,
} from "./ruleConfigService.js";
import { isNextIsoWeek, isoWeekToDateRange, parseIsoWeek } from "./weekUtils.js";

/**
 * 判定单周期是否属于“高耗低产（资源空耗）”
 */
export function isHighBurnLowOutcome(
  usage: number,
  outcome: number,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): boolean {
  return usage > thresholds.highBurnUsageThreshold && outcome < thresholds.lowOutcomeThreshold;
}

export const isHighBurnLowView = isHighBurnLowOutcome;

/**
 * 判定单周期是否属于“高失败预警（硬失败/超时流失高危）”
 */
export function isHighFailureRate(
  submitted: number,
  failed: number,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): boolean {
  return (
    submitted >= thresholds.minSubmittedForFailureRate &&
    (failed / submitted) * 100 >= thresholds.highFailureRatePct
  );
}

/**
 * 判定单周期是否属于“低采纳预警（成功但未采纳/未下载 · Badcase 雷达）”
 */
export function isLowAdoptionRate(
  succeeded: number,
  adopted: number,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): boolean {
  return (
    succeeded >= thresholds.minSucceededForAdoptionRate &&
    (adopted / succeeded) * 100 < thresholds.lowAdoptionRatePct
  );
}

export const isLowDownloadRate = isLowAdoptionRate;

function calcPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

function parseCustomMetricsJson(raw: string | undefined): Record<string, number> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

function calcDeltaPct(curr: number, prev: number | undefined): number | null {
  if (prev === undefined || prev === 0) return null;
  return Number((((curr - prev) / Math.abs(prev)) * 100).toFixed(1));
}

function evaluateCustomCondition(
  cond: CustomRuleCondition,
  metrics: Record<string, number>,
  deltaPcts: Record<string, number | null>
): { matched: boolean; detail: string } {
  const key = cond.metricKey;
  const currVal = metrics[key];
  const deltaPct = deltaPcts[key];
  const opLabel = formatCustomOperatorLabel(cond.operator);

  if (cond.operator === "delta_up_pct") {
    if (deltaPct === undefined || deltaPct === null) return { matched: false, detail: "" };
    return {
      matched: deltaPct >= cond.value,
      detail: `${key} ${opLabel}${cond.value}%（实际 ${deltaPct >= 0 ? "+" : ""}${deltaPct}%）`,
    };
  }
  if (cond.operator === "delta_down_pct") {
    if (deltaPct === undefined || deltaPct === null) return { matched: false, detail: "" };
    return {
      matched: deltaPct <= -cond.value,
      detail: `${key} ${opLabel}${cond.value}%（实际 ${deltaPct}%）`,
    };
  }

  if (currVal === undefined) return { matched: false, detail: "" };
  let matched = false;
  switch (cond.operator) {
    case ">":
      matched = currVal > cond.value;
      break;
    case "<":
      matched = currVal < cond.value;
      break;
    case ">=":
      matched = currVal >= cond.value;
      break;
    case "<=":
      matched = currVal <= cond.value;
      break;
    case "==":
      matched = Math.abs(currVal - cond.value) < 1e-6;
      break;
  }
  return {
    matched,
    detail: `${key}=${currVal}（触发 ${opLabel}${cond.value}）`,
  };
}

/**
 * 校验 memory_rules 中的有效期（支持 YYYY-Www 周次格式或 YYYY-MM-DD 日期格式）
 * 当 validUntil 为日期格式且 targetPeriod 为合法 ISO 周次时，基于目标周起始时间判定以保证历史回测幂等。
 */
export function isRuleValidForWeek(validUntil: string, targetPeriod: string): boolean {
  const trimmedValid = validUntil.trim();
  const trimmedTarget = targetPeriod.trim();

  if (parseIsoWeek(trimmedValid) && parseIsoWeek(trimmedTarget)) {
    return trimmedValid >= trimmedTarget;
  }

  const dateOnlyMatch = /^\d{4}-\d{2}-\d{2}$/.test(trimmedValid);
  const validEndMs = dateOnlyMatch
    ? Date.parse(`${trimmedValid}T23:59:59.999Z`)
    : Date.parse(trimmedValid);

  if (!Number.isNaN(validEndMs)) {
    const targetRange = isoWeekToDateRange(trimmedTarget);
    if (targetRange) {
      return validEndMs >= targetRange.startUtcMs;
    }
    return validEndMs >= Date.now();
  }

  return true;
}

/**
 * 核心通用健康度规则引擎（v0.5 领域无关版）：
 * 1. 基于通用字段（id / name / owner / period / usage / outcome / submitted / failed / succeeded / adopted）评估；
 * 2. 并行计算多风险标签并保留并发风险警示；
 * 3. 严格按 ISO 周次连续性计算连续异常周期与周环比，避免缺周误判；
 * 4. 按 (target_id, rule_type) 独立匹配宽限防误杀与干预复测双记忆；
 * 5. 动态引用当前 DomainProfile 文案，自动适配 LLM API / AIGC / SaaS 等任意行业。
 */
export function evaluateEntities(
  rows: UsageRow[],
  memoryRules: MemoryRuleRow[],
  specifiedPeriod?: string,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
  segmentPolicies: SegmentRulePolicy[] = [],
  customAlertRules: CustomAlertRule[] = []
): { periodLabel: string; evaluations: EntityEvaluation[] } {
  if (rows.length === 0) {
    return { periodLabel: specifiedPeriod || "N/A", evaluations: [] };
  }

  const allPeriods = Array.from(new Set(rows.map((r) => r.period))).sort();
  const targetPeriod = specifiedPeriod || allPeriods[allPeriods.length - 1];

  const grouped = new Map<string, UsageRow[]>();
  for (const row of rows) {
    if (row.period > targetPeriod) continue;
    const list = grouped.get(row.id) || [];
    list.push(row);
    grouped.set(row.id, list);
  }

  // 按 (target_id, rule_type) 分别保留最新生效规则，避免双模式记忆互相覆盖
  const activeRulesById = new Map<string, Map<string, MemoryRuleRow>>();
  for (const rule of memoryRules) {
    if (rule.is_active !== 1) continue;
    if (!isRuleValidForWeek(rule.valid_until, targetPeriod)) continue;
    let typeMap = activeRulesById.get(rule.target_id);
    if (!typeMap) {
      typeMap = new Map<string, MemoryRuleRow>();
      activeRulesById.set(rule.target_id, typeMap);
    }
    if (!typeMap.has(rule.rule_type)) {
      typeMap.set(rule.rule_type, rule);
    }
  }

  const evaluations: EntityEvaluation[] = [];

  for (const [entityId, historyRows] of grouped.entries()) {
    historyRows.sort((a, b) => a.period.localeCompare(b.period));
    const latest = historyRows[historyRows.length - 1];
    if (!latest || latest.period !== targetPeriod) {
      continue;
    }

    // 仅当相邻记录严格为 ISO 上一周时才计算周环比，防止缺周跨期失真
    const candidatePrev = historyRows.length >= 2 ? historyRows[historyRows.length - 2] : null;
    const prev =
      candidatePrev && isNextIsoWeek(candidatePrev.period, latest.period)
        ? candidatePrev
        : null;

    const latestSubmitted = latest.submitted ?? 0;
    const latestFailed = latest.failed ?? 0;
    const latestSucceeded = latest.succeeded ?? 0;
    const latestAdopted = latest.adopted ?? 0;

    const failureRate = calcPct(latestFailed, latestSubmitted);
    const adoptionRate = calcPct(latestAdopted, latestSucceeded);

    const prevFailureRate =
      prev && (prev.submitted ?? 0) > 0
        ? calcPct(prev.failed ?? 0, prev.submitted ?? 0)
        : null;
    const prevAdoptionRate =
      prev && (prev.succeeded ?? 0) > 0
        ? calcPct(prev.adopted ?? 0, prev.succeeded ?? 0)
        : null;

    const failureRateDelta =
      prevFailureRate !== null ? Number((failureRate - prevFailureRate).toFixed(1)) : null;
    const adoptionRateDelta =
      prevAdoptionRate !== null ? Number((adoptionRate - prevAdoptionRate).toFixed(1)) : null;

    const entitySegment = (latest.segment || "Standard").trim() || "Standard";
    const effThresholds = resolveThresholdsForSegment(entitySegment, thresholds, segmentPolicies);

    // 统计连续高耗低产周期数（严格校验相邻 ISO 周次连续性，使用该客群分层生效阈值）
    let consecutiveAnomalyPeriods = 0;
    for (let i = historyRows.length - 1; i >= 0; i--) {
      const item = historyRows[i];
      if (
        i < historyRows.length - 1 &&
        !isNextIsoWeek(item.period, historyRows[i + 1].period)
      ) {
        break;
      }
      if (isHighBurnLowOutcome(item.usage, item.outcome, effThresholds)) {
        consecutiveAnomalyPeriods++;
      } else {
        break;
      }
    }

    // 并行评估三类静态阈值风险 + 周环比突变风险（Delta Anomaly）
    const highFailure = isHighFailureRate(latestSubmitted, latestFailed, effThresholds);
    const lowAdoption = isLowAdoptionRate(latestSucceeded, latestAdopted, effThresholds);
    const failureDeltaSpike =
      failureRateDelta !== null &&
      latestSubmitted >= effThresholds.minSubmittedForFailureRate &&
      failureRateDelta >= effThresholds.failureRateJumpAlertPct;
    const adoptionDeltaDrop =
      adoptionRateDelta !== null &&
      latestSucceeded >= effThresholds.minSucceededForAdoptionRate &&
      adoptionRateDelta <= -effThresholds.adoptionRateDropAlertPct;

    const riskTags: RiskTag[] = [];
    if (consecutiveAnomalyPeriods >= effThresholds.shutdownConsecutivePeriods) {
      riskTags.push("资源空耗-连续异常");
    } else if (consecutiveAnomalyPeriods >= 1) {
      riskTags.push("资源空耗-首次预警");
    }
    if (highFailure) {
      riskTags.push("硬失败预警");
    }
    if (lowAdoption) {
      riskTags.push("低采纳Badcase");
    }
    if (failureDeltaSpike || adoptionDeltaDrop) {
      riskTags.push("环比突变预警");
    }

    // 判定主原始健康度分级与主流失信号
    let rawTier: HealthTier;
    let churnRiskSignal: ChurnRiskSignal = "无明显风险";

    if (consecutiveAnomalyPeriods >= effThresholds.shutdownConsecutivePeriods) {
      rawTier = "建议关停";
      churnRiskSignal = "资源空耗风险";
    } else if (consecutiveAnomalyPeriods >= 1) {
      rawTier = "空耗预警";
      churnRiskSignal = "资源空耗风险";
    } else if (highFailure) {
      rawTier = "高失败预警";
      churnRiskSignal = "硬失败流失风险";
    } else if (lowAdoption) {
      rawTier = "低采纳预警";
      churnRiskSignal = "效果不满/Badcase流失风险";
    } else if (
      latest.usage >= effThresholds.healthyUsageThreshold &&
      latest.outcome >= effThresholds.healthyOutcomeThreshold
    ) {
      rawTier = "健康高产";
    } else if (
      latest.usage < effThresholds.potentialMaxUsageThreshold &&
      latest.outcome >= effThresholds.potentialOutcomeThreshold
    ) {
      rawTier = "潜力观察";
    } else {
      rawTier = "常规平稳";
    }

    // 按 rule_type 独立匹配双模式跨周期记忆
    const entityRuleMap = activeRulesById.get(entityId);
    const graceRule = entityRuleMap?.get("grace_period") || null;
    const interventionRule = entityRuleMap?.get("intervention_watch") || null;
    const activeMemoryRules = entityRuleMap ? Array.from(entityRuleMap.values()) : [];

    let activeRule: MemoryRuleRow | null = null;
    let effectiveTier: EffectiveTier = rawTier;
    let recommendedAction = "";
    const secondaryRiskNotes: string[] = [];

    const deltaHint =
      adoptionRateDelta !== null || failureRateDelta !== null
        ? `（周环比：失败率 ${
            failureRateDelta !== null
              ? `${failureRateDelta >= 0 ? "+" : ""}${failureRateDelta}%`
              : "-"
          }，${domain.adoptionRateLabel} ${
            adoptionRateDelta !== null
              ? `${adoptionRateDelta >= 0 ? "+" : ""}${adoptionRateDelta}%`
              : "-"
          }）`
        : "";

    const collectSecondaryFunnelNotes = (skipHighFail = false) => {
      if (!skipHighFail && highFailure) {
        secondaryRiskNotes.push(
          interventionRule
            ? `并发高失败（${failureRate}%，已在干预观察至 ${interventionRule.valid_until}）`
            : `并发高失败预警（失败率 ${failureRate}%，需同步排查超时/限流日志）`
        );
      }
      if (lowAdoption) {
        secondaryRiskNotes.push(
          interventionRule
            ? `并发低${domain.adoptionRateLabel}（${adoptionRate}%，已在干预观察至 ${interventionRule.valid_until}）`
            : `并发低${domain.adoptionRateLabel} Badcase（${domain.adoptionRateLabel} ${adoptionRate}%，建议抽检未${domain.adoptedLabel}样本）`
        );
      }
    };

    if (graceRule && (rawTier === "建议关停" || rawTier === "空耗预警")) {
      effectiveTier = "宽限期观察";
      activeRule = graceRule;
      recommendedAction = `暂缓关停（有效期至 ${graceRule.valid_until}）：${domain.ownerLabel}备注「${graceRule.reason}」`;
      collectSecondaryFunnelNotes(false);
    } else if (interventionRule && (rawTier === "高失败预警" || rawTier === "低采纳预警")) {
      effectiveTier = "干预复测观察";
      activeRule = interventionRule;
      recommendedAction = `已介入排查观察中（至 ${interventionRule.valid_until}）${deltaHint}：备注「${interventionRule.reason}」`;
      if (rawTier === "高失败预警" && lowAdoption) {
        secondaryRiskNotes.push(`并发低${domain.adoptionRateLabel} Badcase（${domain.adoptionRateLabel} ${adoptionRate}%）`);
      }
    } else {
      activeRule = interventionRule || graceRule || activeMemoryRules[0] || null;
      switch (rawTier) {
        case "建议关停":
          recommendedAction = `已连续 ${consecutiveAnomalyPeriods} 周高耗低产，建议立即限流/回收配额，由${domain.ownerLabel}通知${domain.entityLabel}核查`;
          collectSecondaryFunnelNotes(false);
          break;
        case "空耗预警":
          recommendedAction = `本周首次出现大额资源空耗（低${domain.outcomeLabel}），建议${domain.ownerLabel} 48 小时内联系${domain.entityLabel}排查调用异常或上线节奏`;
          collectSecondaryFunnelNotes(false);
          break;
        case "高失败预警":
          recommendedAction = `${domain.failedLabel}率高达 ${failureRate}%（${latestFailed}/${latestSubmitted}）${deltaHint}，优先核查超时/限流日志与入参规范，防止硬失败劝退流失`;
          if (lowAdoption) {
            secondaryRiskNotes.push(`并发低${domain.adoptionRateLabel} Badcase（${domain.adoptionRateLabel} ${adoptionRate}%）`);
          }
          break;
        case "低采纳预警":
          recommendedAction = `${domain.succeededLabel} ${latestSucceeded} 次但仅${domain.adoptedLabel} ${latestAdopted} 次（${domain.adoptionRateLabel} ${adoptionRate}%）${deltaHint}，建议抽检 Badcase 并主动回访挽留`;
          break;
        case "健康高产":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复（当前：健康高产）${deltaHint}（原干预备注：${interventionRule.reason}）`
            : `漏斗转化与资源 ROI 表现优秀，建议维持高优先级配额与稳定保障`;
          break;
        case "潜力观察":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复（当前：潜力观察）${deltaHint}（原干预备注：${interventionRule.reason}）`
            : `低消耗撬动高${domain.outcomeLabel}（高杠杆潜力），建议${domain.ownerLabel}主动触达提供进阶资源包或定制权益`;
          break;
        case "常规平稳":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复平稳${deltaHint}（原干预备注：${interventionRule.reason}）`
            : `${domain.submittedLabel}、${domain.adoptedLabel}与${domain.outcomeLabel}均处于正常区间，保持常规监控即可`;
          break;
      }
    }

    if (failureDeltaSpike && !highFailure) {
      secondaryRiskNotes.push(
        `失败率周环比暴涨 +${failureRateDelta}pp（当前 ${failureRate}%，虽未达绝对阈值仍需提前介入）`
      );
    }
    if (adoptionDeltaDrop && !lowAdoption) {
      secondaryRiskNotes.push(
        `${domain.adoptionRateLabel}周环比骤降 ${adoptionRateDelta}pp（当前 ${adoptionRate}%，建议提前抽检效果波动）`
      );
    }

    // 解析自定义核心指标 + 周环比变化率 + 自定义预警规则判定
    const latestCustomMetrics = parseCustomMetricsJson(latest.custom_metrics_json);
    const prevCustomMetrics = prev ? parseCustomMetricsJson(prev.custom_metrics_json) : {};
    const customMetricDeltaPct: Record<string, number | null> = {};
    for (const [k, v] of Object.entries(latestCustomMetrics)) {
      customMetricDeltaPct[k] = calcDeltaPct(v, prevCustomMetrics[k]);
    }

    const evalMetricMap: Record<string, number> = {
      ...latestCustomMetrics,
      usage: latest.usage,
      outcome: latest.outcome,
      submitted: latestSubmitted,
      failed: latestFailed,
      succeeded: latestSucceeded,
      adopted: latestAdopted,
      failure_rate: failureRate,
      adoption_rate: adoptionRate,
    };
    const evalDeltaPctMap: Record<string, number | null> = {
      ...customMetricDeltaPct,
      usage: prev ? calcDeltaPct(latest.usage, prev.usage) : null,
      outcome: prev ? calcDeltaPct(latest.outcome, prev.outcome) : null,
      submitted: prev ? calcDeltaPct(latestSubmitted, prev.submitted ?? 0) : null,
      failed: prev ? calcDeltaPct(latestFailed, prev.failed ?? 0) : null,
      succeeded: prev ? calcDeltaPct(latestSucceeded, prev.succeeded ?? 0) : null,
      adopted: prev ? calcDeltaPct(latestAdopted, prev.adopted ?? 0) : null,
      failure_rate: failureRateDelta,
      adoption_rate: adoptionRateDelta,
    };

    const customAlertHits: CustomAlertHit[] = [];
    for (const rule of customAlertRules) {
      if (!rule.isActive || rule.conditions.length === 0) continue;
      const results = rule.conditions.map((c) =>
        evaluateCustomCondition(c, evalMetricMap, evalDeltaPctMap)
      );
      if (results.every((r) => r.matched)) {
        const summary = results.map((r) => r.detail).join(" 且 ");
        customAlertHits.push({
          ruleId: rule.id,
          name: rule.name,
          severity: rule.severity,
          summary,
          actionNote: rule.actionNote || `触发自定义规则【${rule.name}】，建议及时跟进核查`,
        });
      }
    }

    if (customAlertHits.length > 0) {
      if (!riskTags.includes("自定义规则预警")) {
        riskTags.push("自定义规则预警");
      }
      for (const hit of customAlertHits) {
        const memTag = graceRule
          ? `（已登记宽限至 ${graceRule.valid_until}）`
          : interventionRule
          ? `（已在干预观察至 ${interventionRule.valid_until}）`
          : "";
        secondaryRiskNotes.push(`自定义预警【${hit.name}】：${hit.summary}${memTag}`);
      }
    }

    if (secondaryRiskNotes.length > 0) {
      recommendedAction += `；⚠️ 并发风险：${secondaryRiskNotes.join("；")}`;
    }

    evaluations.push({
      id: entityId,
      name: latest.name,
      owner: latest.owner,
      segment: entitySegment,
      latest_period: latest.period,
      latest_usage: latest.usage,
      latest_outcome: latest.outcome,
      latest_submitted: latestSubmitted,
      latest_failed: latestFailed,
      latest_succeeded: latestSucceeded,
      latest_adopted: latestAdopted,
      failure_rate: failureRate,
      adoption_rate: adoptionRate,
      prev_failure_rate: prevFailureRate,
      prev_adoption_rate: prevAdoptionRate,
      failure_rate_delta: failureRateDelta,
      adoption_rate_delta: adoptionRateDelta,
      consecutive_anomaly_periods: consecutiveAnomalyPeriods,
      raw_tier: rawTier,
      effective_tier: effectiveTier,
      churn_risk_signal: churnRiskSignal,
      risk_tags: riskTags,
      secondary_risk_notes: secondaryRiskNotes,
      active_memory_rule: activeRule,
      active_memory_rules: activeMemoryRules,
      recommended_action: recommendedAction,
      custom_metrics: latestCustomMetrics,
      custom_metric_delta_pct: customMetricDeltaPct,
      custom_alert_hits: customAlertHits,
      history: historyRows.map((h) => {
        const cm = parseCustomMetricsJson(h.custom_metrics_json);
        return {
          period: h.period,
          usage: h.usage,
          outcome: h.outcome,
          submitted: h.submitted ?? 0,
          failed: h.failed ?? 0,
          succeeded: h.succeeded ?? 0,
          adopted: h.adopted ?? 0,
          ...(Object.keys(cm).length > 0 ? { custom_metrics: cm } : {}),
        };
      }),
    });
  }

  const order: Record<EffectiveTier, number> = {
    建议关停: 1,
    高失败预警: 2,
    低采纳预警: 3,
    空耗预警: 4,
    宽限期观察: 5,
    干预复测观察: 6,
    潜力观察: 7,
    健康高产: 8,
    常规平稳: 9,
  };
  evaluations.sort(
    (a, b) =>
      order[a.effective_tier] - order[b.effective_tier] ||
      b.custom_alert_hits.length - a.custom_alert_hits.length ||
      b.failure_rate - a.failure_rate ||
      b.latest_usage - a.latest_usage
  );

  return { periodLabel: targetPeriod, evaluations };
}

export const evaluateCustomers = evaluateEntities;
