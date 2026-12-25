import { getDomainProfile } from "./domainProfileService.js";
import { getRuleThresholds } from "./ruleConfigService.js";
import { getCustomMetricDefinitions } from "./customMetricsService.js";
import type {
  CustomMetricDefinition,
  DomainProfile,
  MetricGlossaryDoc,
  MetricGlossaryItem,
  RuleThresholds,
} from "../types.js";

/**
 * 动态生成「指标口径说明手册」，确保业务团队对每一个看板数字、分子分母、缺失值处理与告警条件完全透明。
 */
export function buildMetricGlossary(
  domain: DomainProfile = getDomainProfile(),
  thresholds: RuleThresholds = getRuleThresholds(),
  customMetrics: CustomMetricDefinition[] = getCustomMetricDefinitions()
): MetricGlossaryDoc {
  const items: MetricGlossaryItem[] = [
    {
      id: "failure_rate",
      name: `失败率（硬失败指标）`,
      category: "funnel",
      formula: `${domain.failedLabel} ÷ ${domain.submittedLabel} × 100%`,
      numerator: `${domain.failedLabel}（failed）`,
      denominator: `${domain.submittedLabel}（submitted）`,
      missingValuePolicy:
        "当分母（发起数）为 0 或未上报时，失败率记为 0% 且不触发高失败预警（避免小样本或未上报数据误报）。",
      description: `衡量服务稳定性与入参质量。仅当发起数 ≥ ${thresholds.minSubmittedForFailureRate} 次时参与预警判定；达到 ≥ ${thresholds.highFailureRatePct}% 或周环比骤升 ≥ +${thresholds.failureRateJumpAlertPct} 个百分点时触发「高失败预警」。`,
    },
    {
      id: "adoption_rate",
      name: `${domain.adoptionRateLabel}（效果/Badcase 指标）`,
      category: "funnel",
      formula: `${domain.adoptedLabel} ÷ ${domain.succeededLabel} × 100%`,
      numerator: `${domain.adoptedLabel}（adopted）`,
      denominator: `${domain.succeededLabel}（succeeded）`,
      missingValuePolicy:
        "当成功数为 0 时记为 0% 且不触发低采纳预警；若源表采纳数大于成功数，系统会自动截断至成功数并在「异常行定位」中记录提醒。",
      description: `衡量客户对结果的真实满意度。仅当成功数 ≥ ${thresholds.minSucceededForAdoptionRate} 次时参与预警判定；低于 ${thresholds.lowAdoptionRatePct}% 或周环比骤降 ≥ ${thresholds.adoptionRateDropAlertPct} 个百分点时触发「低${domain.adoptionRateLabel}预警」。`,
    },
    {
      id: "waste_ratio",
      name: `高风险空耗占比`,
      category: "core_kpi",
      formula: `（「建议关停」${domain.usageLabel} + 「空耗预警」${domain.usageLabel}） ÷ 大盘总${domain.usageLabel} × 100%`,
      numerator: `本期处于「建议关停」与「空耗预警」状态的所有${domain.entityLabel}消耗之和`,
      denominator: `本期全部在册${domain.entityLabel}的${domain.usageLabel}总和`,
      missingValuePolicy:
        "宽限期观察与干预复测观察中的主体不计入高风险空耗分子，避免误将报备测试流量算作纯浪费。",
      description: `衡量算力/额度资源浪费程度的核心大盘指标，用于评估限流止血的预计节省空间。`,
    },
    {
      id: "high_burn_tier",
      name: `建议关停 / 空耗预警判定口径`,
      category: "tier_rule",
      formula: `${domain.usageLabel} > ${thresholds.highBurnUsageThreshold.toLocaleString("zh-CN")} ${domain.usageUnit} 且 ${domain.outcomeLabel} < ${thresholds.lowOutcomeThreshold.toLocaleString("zh-CN")} ${domain.outcomeUnit}`,
      missingValuePolicy:
        "连续多周判断以自然相邻周期为准；命中跨周期「宽限期防误杀」记忆的主体自动移入「宽限期观察」。",
      description: `单期满足高耗低产触发「空耗预警」；连续 ≥ ${thresholds.shutdownConsecutivePeriods} 期满足且无有效豁免记忆时升级为「建议关停」。如配置了客群分层（如 KA / Trial）专属阈值，优先按对应分层阈值判定。`,
    },
    {
      id: "wow_delta",
      name: `周环比变化（百分点 pp / 百分比 %）`,
      category: "funnel",
      formula: "比率指标：本期比率 - 上期比率（百分点）；数值指标：(本期 - 上期) ÷ 上期 × 100%",
      missingValuePolicy:
        "新入驻仅 1 期数据的主体，或上期数值为 0 时，环比显示为空（不强行算作 +100% 或 -100%），防止新客首周误触发突变告警。",
      description: `用于追踪 Badcase 突然恶化或人工干预后的恢复进展。`,
    },
    {
      id: "missing_value_policy",
      name: `缺失值与异常单元格处理口径`,
      category: "data_governance",
      formula: "空值 / N/A / -- ≠ 真实 0（均值类指标严格剔除空值分母）",
      missingValuePolicy:
        "对于「按周求均值(AVG)」和「最大值(MAX)」的自定义指标，空白单元格、N/A、非数字文本不会计入分母，绝不拉低真实均值；普通汇总表出现非数字文本或负数时，会精准记录到「异常行定位」清单（含表名、行号、列名和原值）。",
      description: `防止源表漏填或脏字符被静默当成 0 进而产生虚假预警。`,
    },
    {
      id: "incremental_upsert_policy",
      name: `增量更新保护（安全合并）口径`,
      category: "data_governance",
      formula: "只更新本次文件实际提供的列；本次未包含的列保留数据库原值",
      missingValuePolicy:
        "在「增量合并 (upsert)」模式下，例如先导了制作漏斗表、后来补导只有消耗额的账单表，原库里已有的负责人、客群分层、漏斗指标和历史自定义指标会自动受到保护，绝不会被空白或 0 覆盖。",
      description: `彻底杜绝“补导半张表把之前辛辛苦苦导的漏斗指标清零”的事故。`,
    },
    {
      id: "ledger_reconciliation_policy",
      name: `原始流水自动算账与对账口径`,
      category: "data_governance",
      formula: "入库净消耗 = 扣费毛消耗 - 回滚/退款冲减 + 归零截断差额（若退款超当周消耗）",
      missingValuePolicy:
        "扣费流水自带负号（如 -500）会自动按绝对值入账，不再被误判为 0；任何未命中映射规则的流水状态都会单独计入「未映射条数」并在对账单中标红提醒，确保每笔账可核对、不丢账。",
      description: `让原始变动流水一键汇总的同时，提供财务级条数与金额双维度对账单。`,
    },
  ];

  for (const cm of customMetrics) {
    const aggLabel =
      cm.aggregation === "avg"
        ? "按周求均值（自动跳过空单元格）"
        : cm.aggregation === "max"
        ? "按周取最大值（自动跳过空单元格）"
        : "按周求和（SUM）";
    items.push({
      id: `custom_${cm.key}`,
      name: `自定义指标：${cm.label}${cm.unit ? `（${cm.unit}）` : ""}`,
      category: "custom_metric",
      formula: `同主体同周多行明细按「${aggLabel}」汇总`,
      missingValuePolicy:
        cm.aggregation === "sum"
          ? "空单元格与非法文本跳过不累加；允许记录合法正负数。"
          : "空单元格与非法文本不参与分母计数，仅对有效数值求均值/最大值。",
      description: `由业务表直接勾选接入的自定义核心指标，可用于看板展示、主体趋势抽屉及自定义无公式条件预警。`,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    presetName: domain.presetName,
    items,
  };
}
