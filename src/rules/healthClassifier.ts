import type {
  CustomerEvaluation,
  EffectiveTier,
  HealthTier,
  MemoryRuleRow,
  UsageRow,
} from "../types.js";

/**
 * 判定单周是否属于“高耗低播（异常空耗）”
 * 规则：chars_used > 300,000 且 video_views < 1,000
 */
export function isHighBurnLowView(charsUsed: number, videoViews: number): boolean {
  return charsUsed > 300_000 && videoViews < 1_000;
}

/**
 * 校验 memory_rules 中的有效期（支持 YYYY-Www 周次格式或 YYYY-MM-DD 日期格式）
 */
export function isRuleValidForWeek(validUntil: string, targetWeek: string): boolean {
  const weekPattern = /^\d{4}-W\d{2}$/;
  if (weekPattern.test(validUntil) && weekPattern.test(targetWeek)) {
    return validUntil >= targetWeek;
  }
  // 日期兜底：若为 ISO 日期，则与当前日期比较
  const parsed = Date.parse(validUntil);
  if (!Number.isNaN(parsed)) {
    return parsed >= Date.now();
  }
  return true;
}

/**
 * 核心业务规则引擎：
 * 拉取客户最新一周及历史数据，结合跨周记忆规则（memory_rules），输出客户健康度分级结果
 */
export function evaluateCustomers(
  rows: UsageRow[],
  memoryRules: MemoryRuleRow[],
  specifiedWeek?: string
): { weekLabel: string; evaluations: CustomerEvaluation[] } {
  if (rows.length === 0) {
    return { weekLabel: specifiedWeek || "N/A", evaluations: [] };
  }

  // 确定本次巡检的目标周次（默认取全表最新周次）
  const allWeeks = Array.from(new Set(rows.map((r) => r.week_label))).sort();
  const targetWeek = specifiedWeek || allWeeks[allWeeks.length - 1];

  // 按 ak_id 分组并按周次升序排列（仅保留 <= targetWeek 的历史数据）
  const grouped = new Map<string, UsageRow[]>();
  for (const row of rows) {
    if (row.week_label > targetWeek) continue;
    const list = grouped.get(row.ak_id) || [];
    list.push(row);
    grouped.set(row.ak_id, list);
  }

  // 建立当前生效的跨周记忆索引（按 ak_id 取最新一条有效规则）
  const activeRuleByAk = new Map<string, MemoryRuleRow>();
  for (const rule of memoryRules) {
    if (rule.is_active !== 1) continue;
    if (!isRuleValidForWeek(rule.valid_until, targetWeek)) continue;
    activeRuleByAk.set(rule.ak_id, rule);
  }

  const evaluations: CustomerEvaluation[] = [];

  for (const [akId, historyRows] of grouped.entries()) {
    historyRows.sort((a, b) => a.week_label.localeCompare(b.week_label));
    const latest = historyRows[historyRows.length - 1];
    if (!latest || latest.week_label !== targetWeek) {
      continue;
    }

    // 从最新一周往前统计连续满足“高耗低播”的周数
    let consecutiveAnomalyWeeks = 0;
    for (let i = historyRows.length - 1; i >= 0; i--) {
      const item = historyRows[i];
      if (isHighBurnLowView(item.chars_used, item.video_views)) {
        consecutiveAnomalyWeeks++;
      } else {
        break;
      }
    }

    // 按既定分级规则判定原始健康度层级
    let rawTier: HealthTier;
    if (consecutiveAnomalyWeeks >= 2) {
      rawTier = "建议关停";
    } else if (consecutiveAnomalyWeeks === 1) {
      rawTier = "空耗预警";
    } else if (latest.chars_used >= 200_000 && latest.video_views >= 50_000) {
      rawTier = "健康高产";
    } else if (latest.chars_used < 100_000 && latest.video_views >= 50_000) {
      rawTier = "潜力观察";
    } else {
      rawTier = "常规平稳";
    }

    // 检查是否命中跨周业务记忆（宽限期 / 豁免规则）
    const activeRule = activeRuleByAk.get(akId) || null;
    let effectiveTier: EffectiveTier = rawTier;
    let recommendedAction = "";

    if (activeRule && (rawTier === "建议关停" || rawTier === "空耗预警")) {
      effectiveTier = "宽限期观察";
      recommendedAction = `暂缓关停（有效期至 ${activeRule.valid_until}）：BD 备注「${activeRule.reason}」`;
    } else {
      switch (rawTier) {
        case "建议关停":
          recommendedAction = `已连续 ${consecutiveAnomalyWeeks} 周高耗低播，建议立即限流/关停 API 配额，由 BD 通知客户核查`;
          break;
        case "空耗预警":
          recommendedAction = "本周首次出现大额空耗（0 产出/极低分发），建议 BD 48 小时内联系客户排查接口调用或发布异常";
          break;
        case "健康高产":
          recommendedAction = "算力 ROI 表现优秀，建议维持当前高优先级配额与稳定保障";
          break;
        case "潜力观察":
          recommendedAction = "极低字符消耗撬动高分发量（高杠杆爆款潜力），建议 BD 主动触达提供进阶资源包或定制音色";
          break;
        case "常规平稳":
          recommendedAction = "消耗与分发比例正常，保持常规监控即可";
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
      consecutive_anomaly_weeks: consecutiveAnomalyWeeks,
      raw_tier: rawTier,
      effective_tier: effectiveTier,
      active_memory_rule: activeRule,
      recommended_action: recommendedAction,
      history: historyRows.map((h) => ({
        week_label: h.week_label,
        chars_used: h.chars_used,
        video_views: h.video_views,
      })),
    });
  }

  // 排序优先级：建议关停 > 空耗预警 > 宽限观察 > 潜力观察 > 健康高产 > 常规平稳
  const order: Record<EffectiveTier, number> = {
    建议关停: 1,
    空耗预警: 2,
    宽限期观察: 3,
    潜力观察: 4,
    健康高产: 5,
    常规平稳: 6,
  };
  evaluations.sort(
    (a, b) =>
      order[a.effective_tier] - order[b.effective_tier] ||
      b.latest_chars_used - a.latest_chars_used
  );

  return { weekLabel: targetWeek, evaluations };
}
