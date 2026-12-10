import type {
  ChurnRiskSignal,
  CustomerEvaluation,
  EffectiveTier,
  HealthTier,
  MemoryRuleRow,
  RiskTag,
  RuleThresholds,
  UsageRow,
} from "../types.js";
import { DEFAULT_RULE_THRESHOLDS } from "./ruleConfigService.js";
import { isNextIsoWeek, isoWeekToDateRange, parseIsoWeek } from "./weekUtils.js";

/**
 * 判定单周是否属于“高耗低播（算力空耗）”
 */
export function isHighBurnLowView(
  charsUsed: number,
  videoViews: number,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): boolean {
  return charsUsed > thresholds.highBurnCharsThreshold && videoViews < thresholds.lowViewThreshold;
}

/**
 * 判定单周是否属于“高失败预警（硬失败/超时流失高危）”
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
 * 判定单周是否属于“低下载预警（生成未下载 · 效果不满/Badcase 雷达）”
 */
export function isLowDownloadRate(
  succeeded: number,
  downloaded: number,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): boolean {
  return (
    succeeded >= thresholds.minSucceededForDownloadRate &&
    (downloaded / succeeded) * 100 < thresholds.lowDownloadRatePct
  );
}

function calcPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

/**
 * 校验 memory_rules 中的有效期（支持 YYYY-Www 周次格式或 YYYY-MM-DD 日期格式）
 * 当 validUntil 为日期格式且 targetWeek 为合法 ISO 周次时，基于目标周起始时间判定以保证历史回测幂等。
 */
export function isRuleValidForWeek(validUntil: string, targetWeek: string): boolean {
  const trimmedValid = validUntil.trim();
  const trimmedTarget = targetWeek.trim();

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
 * 核心业务规则引擎（v0.3 可靠性增强版）：
 * 1. 并行评估三类风险并保留 risk_tags 多标签与次级并发风险提示，不掩盖并发异常；
 * 2. 严格按 ISO 周次连续性计算连续异常周与周环比，避免缺周误判；
 * 3. 按 (ak_id, rule_type) 独立索引记忆规则，允许同一客户同时持有宽限期与干预复测记忆；
 * 4. 干预恢复提示覆盖所有健康态（常规平稳 / 健康高产 / 潜力观察）。
 */
export function evaluateCustomers(
  rows: UsageRow[],
  memoryRules: MemoryRuleRow[],
  specifiedWeek?: string,
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS
): { weekLabel: string; evaluations: CustomerEvaluation[] } {
  if (rows.length === 0) {
    return { weekLabel: specifiedWeek || "N/A", evaluations: [] };
  }

  const allWeeks = Array.from(new Set(rows.map((r) => r.week_label))).sort();
  const targetWeek = specifiedWeek || allWeeks[allWeeks.length - 1];

  const grouped = new Map<string, UsageRow[]>();
  for (const row of rows) {
    if (row.week_label > targetWeek) continue;
    const list = grouped.get(row.ak_id) || [];
    list.push(row);
    grouped.set(row.ak_id, list);
  }

  // 按 (ak_id, rule_type) 分别保留最新生效规则，避免双模式记忆互相覆盖
  const activeRulesByAk = new Map<string, Map<string, MemoryRuleRow>>();
  for (const rule of memoryRules) {
    if (rule.is_active !== 1) continue;
    if (!isRuleValidForWeek(rule.valid_until, targetWeek)) continue;
    let typeMap = activeRulesByAk.get(rule.ak_id);
    if (!typeMap) {
      typeMap = new Map<string, MemoryRuleRow>();
      activeRulesByAk.set(rule.ak_id, typeMap);
    }
    if (!typeMap.has(rule.rule_type)) {
      typeMap.set(rule.rule_type, rule);
    }
  }

  const evaluations: CustomerEvaluation[] = [];

  for (const [akId, historyRows] of grouped.entries()) {
    historyRows.sort((a, b) => a.week_label.localeCompare(b.week_label));
    const latest = historyRows[historyRows.length - 1];
    if (!latest || latest.week_label !== targetWeek) {
      continue;
    }

    // 仅当相邻记录严格为 ISO 上一周时才计算周环比，防止缺周跨期失真
    const candidatePrev = historyRows.length >= 2 ? historyRows[historyRows.length - 2] : null;
    const prev =
      candidatePrev && isNextIsoWeek(candidatePrev.week_label, latest.week_label)
        ? candidatePrev
        : null;

    const latestSubmitted = latest.tasks_submitted ?? 0;
    const latestFailed = latest.tasks_failed ?? 0;
    const latestSucceeded = latest.tasks_succeeded ?? 0;
    const latestDownloaded = latest.tasks_downloaded ?? 0;

    const failureRate = calcPct(latestFailed, latestSubmitted);
    const downloadRate = calcPct(latestDownloaded, latestSucceeded);

    const prevFailureRate =
      prev && (prev.tasks_submitted ?? 0) > 0
        ? calcPct(prev.tasks_failed ?? 0, prev.tasks_submitted ?? 0)
        : null;
    const prevDownloadRate =
      prev && (prev.tasks_succeeded ?? 0) > 0
        ? calcPct(prev.tasks_downloaded ?? 0, prev.tasks_succeeded ?? 0)
        : null;

    const failureRateDelta =
      prevFailureRate !== null ? Number((failureRate - prevFailureRate).toFixed(1)) : null;
    const downloadRateDelta =
      prevDownloadRate !== null ? Number((downloadRate - prevDownloadRate).toFixed(1)) : null;

    // 统计连续高耗低播周数（严格校验相邻 ISO 周次连续性）
    let consecutiveAnomalyWeeks = 0;
    for (let i = historyRows.length - 1; i >= 0; i--) {
      const item = historyRows[i];
      if (
        i < historyRows.length - 1 &&
        !isNextIsoWeek(item.week_label, historyRows[i + 1].week_label)
      ) {
        break;
      }
      if (isHighBurnLowView(item.chars_used, item.video_views, thresholds)) {
        consecutiveAnomalyWeeks++;
      } else {
        break;
      }
    }

    // 并行评估三类风险信号并生成多标签
    const highFailure = isHighFailureRate(latestSubmitted, latestFailed, thresholds);
    const lowDownload = isLowDownloadRate(latestSucceeded, latestDownloaded, thresholds);
    const riskTags: RiskTag[] = [];
    if (consecutiveAnomalyWeeks >= thresholds.shutdownConsecutiveWeeks) {
      riskTags.push("算力空耗-连续异常");
    } else if (consecutiveAnomalyWeeks >= 1) {
      riskTags.push("算力空耗-首次预警");
    }
    if (highFailure) {
      riskTags.push("硬失败预警");
    }
    if (lowDownload) {
      riskTags.push("低下载Badcase");
    }

    // 判定主原始健康度分级与主流失信号（保持既有优先级口径向后兼容）
    let rawTier: HealthTier;
    let churnRiskSignal: ChurnRiskSignal = "无明显风险";

    if (consecutiveAnomalyWeeks >= thresholds.shutdownConsecutiveWeeks) {
      rawTier = "建议关停";
      churnRiskSignal = "算力空耗风险";
    } else if (consecutiveAnomalyWeeks >= 1) {
      rawTier = "空耗预警";
      churnRiskSignal = "算力空耗风险";
    } else if (highFailure) {
      rawTier = "高失败预警";
      churnRiskSignal = "硬失败流失风险";
    } else if (lowDownload) {
      rawTier = "低下载预警";
      churnRiskSignal = "效果不满/Badcase流失风险";
    } else if (
      latest.chars_used >= thresholds.healthyCharsThreshold &&
      latest.video_views >= thresholds.healthyViewsThreshold
    ) {
      rawTier = "健康高产";
    } else if (
      latest.chars_used < thresholds.potentialMaxCharsThreshold &&
      latest.video_views >= thresholds.potentialViewsThreshold
    ) {
      rawTier = "潜力观察";
    } else {
      rawTier = "常规平稳";
    }

    // 按 rule_type 独立匹配双模式跨周期记忆
    const akRuleMap = activeRulesByAk.get(akId);
    const graceRule = akRuleMap?.get("grace_period") || null;
    const interventionRule = akRuleMap?.get("intervention_watch") || null;
    const activeMemoryRules = akRuleMap ? Array.from(akRuleMap.values()) : [];

    let activeRule: MemoryRuleRow | null = null;
    let effectiveTier: EffectiveTier = rawTier;
    let recommendedAction = "";
    const secondaryRiskNotes: string[] = [];

    const deltaHint =
      downloadRateDelta !== null || failureRateDelta !== null
        ? `（周环比：失败率 ${
            failureRateDelta !== null
              ? `${failureRateDelta >= 0 ? "+" : ""}${failureRateDelta}%`
              : "-"
          }，下载率 ${
            downloadRateDelta !== null
              ? `${downloadRateDelta >= 0 ? "+" : ""}${downloadRateDelta}%`
              : "-"
          }）`
        : "";

    const collectSecondaryFunnelNotes = (skipHighFail = false) => {
      if (!skipHighFail && highFailure) {
        secondaryRiskNotes.push(
          interventionRule
            ? `并发高失败（${failureRate}%，已在干预观察至 ${interventionRule.valid_until}）`
            : `并发高失败预警（失败率 ${failureRate}%，需同步排查超时/素材日志）`
        );
      }
      if (lowDownload) {
        secondaryRiskNotes.push(
          interventionRule
            ? `并发低下载（${downloadRate}%，已在干预观察至 ${interventionRule.valid_until}）`
            : `并发低下载 Badcase（下载率 ${downloadRate}%，建议抽检未导出样本）`
        );
      }
    };

    if (graceRule && (rawTier === "建议关停" || rawTier === "空耗预警")) {
      effectiveTier = "宽限期观察";
      activeRule = graceRule;
      recommendedAction = `暂缓关停（有效期至 ${graceRule.valid_until}）：BD 备注「${graceRule.reason}」`;
      collectSecondaryFunnelNotes(false);
    } else if (interventionRule && (rawTier === "高失败预警" || rawTier === "低下载预警")) {
      effectiveTier = "干预复测观察";
      activeRule = interventionRule;
      recommendedAction = `已介入排查观察中（至 ${interventionRule.valid_until}）${deltaHint}：备注「${interventionRule.reason}」`;
      if (rawTier === "高失败预警" && lowDownload) {
        secondaryRiskNotes.push(`并发低下载 Badcase（下载率 ${downloadRate}%）`);
      }
    } else {
      activeRule = interventionRule || graceRule || activeMemoryRules[0] || null;
      switch (rawTier) {
        case "建议关停":
          recommendedAction = `已连续 ${consecutiveAnomalyWeeks} 周高耗低播，建议立即限流/关停 API 配额，由 BD 通知客户核查`;
          collectSecondaryFunnelNotes(false);
          break;
        case "空耗预警":
          recommendedAction =
            "本周首次出现大额空耗（0 产出/极低分发），建议 BD 48 小时内联系客户排查接口调用或发布异常";
          collectSecondaryFunnelNotes(false);
          break;
        case "高失败预警":
          recommendedAction = `生成失败率高达 ${failureRate}%（失败 ${latestFailed}/${latestSubmitted}）${deltaHint}，优先核查超时/限流日志与客户素材规范，防止硬失败劝退流失`;
          if (lowDownload) {
            secondaryRiskNotes.push(`并发低下载 Badcase（下载率 ${downloadRate}%）`);
          }
          break;
        case "低下载预警":
          recommendedAction = `生成成功 ${latestSucceeded} 次但仅下载 ${latestDownloaded} 次（下载率 ${downloadRate}%）${deltaHint}，建议抽检 Badcase 并主动回访挽留`;
          break;
        case "健康高产":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复（当前：健康高产）${deltaHint}（原干预备注：${interventionRule.reason}）`
            : "生成漏斗与算力 ROI 表现优秀，建议维持高优先级配额与稳定保障";
          break;
        case "潜力观察":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复（当前：潜力观察）${deltaHint}（原干预备注：${interventionRule.reason}）`
            : "低消耗撬动高分发（高杠杆潜力），建议 BD 主动触达提供进阶资源包或定制权益";
          break;
        case "常规平稳":
          recommendedAction = interventionRule
            ? `✅ 挽留复测已恢复平稳${deltaHint}（原干预备注：${interventionRule.reason}）`
            : "生成、下载与分发均处于正常区间，保持常规监控即可";
          break;
      }
    }

    if (secondaryRiskNotes.length > 0) {
      recommendedAction += `；⚠️ 并发风险：${secondaryRiskNotes.join("；")}`;
    }

    evaluations.push({
      ak_id: akId,
      customer_name: latest.customer_name,
      bd_name: latest.bd_name,
      latest_week: latest.week_label,
      latest_chars_used: latest.chars_used,
      latest_video_views: latest.video_views,
      latest_tasks_submitted: latestSubmitted,
      latest_tasks_failed: latestFailed,
      latest_tasks_succeeded: latestSucceeded,
      latest_tasks_downloaded: latestDownloaded,
      failure_rate: failureRate,
      download_rate: downloadRate,
      prev_failure_rate: prevFailureRate,
      prev_download_rate: prevDownloadRate,
      failure_rate_delta: failureRateDelta,
      download_rate_delta: downloadRateDelta,
      consecutive_anomaly_weeks: consecutiveAnomalyWeeks,
      raw_tier: rawTier,
      effective_tier: effectiveTier,
      churn_risk_signal: churnRiskSignal,
      risk_tags: riskTags,
      secondary_risk_notes: secondaryRiskNotes,
      active_memory_rule: activeRule,
      active_memory_rules: activeMemoryRules,
      recommended_action: recommendedAction,
      history: historyRows.map((h) => ({
        week_label: h.week_label,
        chars_used: h.chars_used,
        video_views: h.video_views,
        tasks_submitted: h.tasks_submitted ?? 0,
        tasks_failed: h.tasks_failed ?? 0,
        tasks_succeeded: h.tasks_succeeded ?? 0,
        tasks_downloaded: h.tasks_downloaded ?? 0,
      })),
    });
  }

  const order: Record<EffectiveTier, number> = {
    建议关停: 1,
    高失败预警: 2,
    低下载预警: 3,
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
      b.failure_rate - a.failure_rate ||
      b.latest_chars_used - a.latest_chars_used
  );

  return { weekLabel: targetWeek, evaluations };
}
