import type {
  ChurnRiskSignal,
  CustomerEvaluation,
  EffectiveTier,
  HealthTier,
  MemoryRuleRow,
  UsageRow,
} from "../types.js";

/**
 * 判定单周是否属于“高耗低播（算力空耗）”
 * 规则：chars_used > 300,000 且 video_views < 1,000
 */
export function isHighBurnLowView(charsUsed: number, videoViews: number): boolean {
  return charsUsed > 300_000 && videoViews < 1_000;
}

/**
 * 判定单周是否属于“高失败预警（硬失败/超时流失高危）”
 * 规则：周度发起生成 >= 10 次且失败率 >= 25%
 */
export function isHighFailureRate(submitted: number, failed: number): boolean {
  return submitted >= 10 && failed / submitted >= 0.25;
}

/**
 * 判定单周是否属于“低下载预警（生成未下载 · 效果不满/Badcase 雷达）”
 * 规则：周度生成成功 >= 10 次且下载转化率 < 25%
 */
export function isLowDownloadRate(succeeded: number, downloaded: number): boolean {
  return succeeded >= 10 && downloaded / succeeded < 0.25;
}

function calcPct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

/**
 * 校验 memory_rules 中的有效期（支持 YYYY-Www 周次格式或 YYYY-MM-DD 日期格式）
 */
export function isRuleValidForWeek(validUntil: string, targetWeek: string): boolean {
  const weekPattern = /^\d{4}-W\d{2}$/;
  if (weekPattern.test(validUntil) && weekPattern.test(targetWeek)) {
    return validUntil >= targetWeek;
  }
  const parsed = Date.parse(validUntil);
  if (!Number.isNaN(parsed)) {
    return parsed >= Date.now();
  }
  return true;
}

/**
 * 核心业务规则引擎（v0.2 全链路漏斗监测版）：
 * 同时覆盖三类核心运营异常：
 * 1. 高耗低播算力空耗（建议关停 / 空耗预警）+ 宽限期防误杀记忆
 * 2. 生成高失败率（高失败预警：系统超时/限流 vs 素材不合规硬流失排查）
 * 3. 高生成低下载（低下载预警：效果不满意导致未导出 · Badcase 排查与客户挽留雷达）
 * 并结合跨周期干预记忆（intervention_watch）自动对比周环比恢复变化。
 */
export function evaluateCustomers(
  rows: UsageRow[],
  memoryRules: MemoryRuleRow[],
  specifiedWeek?: string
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

  const activeRuleByAk = new Map<string, MemoryRuleRow>();
  for (const rule of memoryRules) {
    if (rule.is_active !== 1) continue;
    if (!isRuleValidForWeek(rule.valid_until, targetWeek)) continue;
    if (!activeRuleByAk.has(rule.ak_id)) {
      activeRuleByAk.set(rule.ak_id, rule);
    }
  }

  const evaluations: CustomerEvaluation[] = [];

  for (const [akId, historyRows] of grouped.entries()) {
    historyRows.sort((a, b) => a.week_label.localeCompare(b.week_label));
    const latest = historyRows[historyRows.length - 1];
    if (!latest || latest.week_label !== targetWeek) {
      continue;
    }

    const prev = historyRows.length >= 2 ? historyRows[historyRows.length - 2] : null;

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

    // 统计连续高耗低播周数
    let consecutiveAnomalyWeeks = 0;
    for (let i = historyRows.length - 1; i >= 0; i--) {
      const item = historyRows[i];
      if (isHighBurnLowView(item.chars_used, item.video_views)) {
        consecutiveAnomalyWeeks++;
      } else {
        break;
      }
    }

    // 判定原始健康度分级与流失信号
    let rawTier: HealthTier;
    let churnRiskSignal: ChurnRiskSignal = "无明显风险";

    if (consecutiveAnomalyWeeks >= 2) {
      rawTier = "建议关停";
      churnRiskSignal = "算力空耗风险";
    } else if (consecutiveAnomalyWeeks === 1) {
      rawTier = "空耗预警";
      churnRiskSignal = "算力空耗风险";
    } else if (isHighFailureRate(latestSubmitted, latestFailed)) {
      rawTier = "高失败预警";
      churnRiskSignal = "硬失败流失风险";
    } else if (isLowDownloadRate(latestSucceeded, latestDownloaded)) {
      rawTier = "低下载预警";
      churnRiskSignal = "效果不满/Badcase流失风险";
    } else if (latest.chars_used >= 200_000 && latest.video_views >= 50_000) {
      rawTier = "健康高产";
    } else if (latest.chars_used < 100_000 && latest.video_views >= 50_000) {
      rawTier = "潜力观察";
    } else {
      rawTier = "常规平稳";
    }

    // 匹配跨周期业务记忆（宽限豁免 or 干预效果复测）
    const activeRule = activeRuleByAk.get(akId) || null;
    let effectiveTier: EffectiveTier = rawTier;
    let recommendedAction = "";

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

    if (
      activeRule &&
      activeRule.rule_type === "grace_period" &&
      (rawTier === "建议关停" || rawTier === "空耗预警")
    ) {
      effectiveTier = "宽限期观察";
      recommendedAction = `暂缓关停（有效期至 ${activeRule.valid_until}）：BD 备注「${activeRule.reason}」`;
    } else if (
      activeRule &&
      activeRule.rule_type === "intervention_watch" &&
      (rawTier === "高失败预警" || rawTier === "低下载预警")
    ) {
      effectiveTier = "干预复测观察";
      recommendedAction = `已介入排查观察中（至 ${activeRule.valid_until}）${deltaHint}：备注「${activeRule.reason}」`;
    } else {
      switch (rawTier) {
        case "建议关停":
          recommendedAction = `已连续 ${consecutiveAnomalyWeeks} 周高耗低播，建议立即限流/关停 API 配额，由 BD 通知客户核查`;
          break;
        case "空耗预警":
          recommendedAction =
            "本周首次出现大额空耗（0 产出/极低分发），建议 BD 48 小时内联系客户排查接口调用或发布异常";
          break;
        case "高失败预警":
          recommendedAction = `生成失败率高达 ${failureRate}%（失败 ${latestFailed}/${latestSubmitted}）${deltaHint}，优先核查超时/限流日志与客户素材规范，防止硬失败劝退流失`;
          break;
        case "低下载预警":
          recommendedAction = `生成成功 ${latestSucceeded} 次但仅下载 ${latestDownloaded} 次（下载率 ${downloadRate}%）${deltaHint}，建议抽检 Badcase 并主动回访挽留`;
          break;
        case "健康高产":
          recommendedAction = "生成漏斗与算力 ROI 表现优秀，建议维持高优先级配额与稳定保障";
          break;
        case "潜力观察":
          recommendedAction =
            "低消耗撬动高分发（高杠杆潜力），建议 BD 主动触达提供进阶资源包或定制权益";
          break;
        case "常规平稳":
          recommendedAction = activeRule?.rule_type === "intervention_watch"
            ? `✅ 挽留复测已恢复平稳${deltaHint}（原干预备注：${activeRule.reason}）`
            : "生成、下载与分发均处于正常区间，保持常规监控即可";
          break;
      }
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
      active_memory_rule: activeRule,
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
