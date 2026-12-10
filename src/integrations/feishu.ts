import type { OpsRouter } from "../agent/router.js";
import { addWeeksToLabel } from "../agent/memoryService.js";
import { config } from "../config.js";
import { DEFAULT_DOMAIN_PROFILE } from "../rules/domainProfileService.js";
import type { InspectionResult, MemoryRuleRow } from "../types.js";

export interface FeishuPushOutcome {
  sent: boolean;
  dryRun: boolean;
  statusCode?: number;
  message: string;
  cardPayload: Record<string, unknown>;
}

export interface FeishuQuickActionPayload {
  action_type: "grant_grace" | "start_intervention";
  id: string;
  name: string;
  weeks: number;
  reason: string;
  // 兼容旧版卡片载荷字段
  ak_id?: string;
  customer_name?: string;
}

export interface FeishuCallbackResponse {
  statusCode: number;
  body: Record<string, unknown>;
  savedRule?: MemoryRuleRow;
  taskId?: string;
}

function fmtNum(n: number): string {
  return n.toLocaleString("zh-CN");
}

function fmtWan(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : fmtNum(n);
}

/**
 * 构建飞书交互式告警卡片（动态跟随 DomainProfile 行业术语，内嵌一键宽限/标记排查快捷按钮）
 */
export function buildFeishuAlertCard(result: InspectionResult): Record<string, unknown> {
  const domain = result.domainProfile || DEFAULT_DOMAIN_PROFILE;
  const shutdownList = result.evaluations.filter((e) => e.effective_tier === "建议关停");
  const warningList = result.evaluations.filter((e) => e.effective_tier === "空耗预警");
  const highFailList = result.evaluations.filter((e) => e.effective_tier === "高失败预警");
  const lowAdoptList = result.evaluations.filter((e) => e.effective_tier === "低采纳预警");
  const graceList = result.evaluations.filter(
    (e) => e.effective_tier === "宽限期观察" || e.effective_tier === "干预复测观察"
  );
  const wastedUsage = [...shutdownList, ...warningList].reduce(
    (s, e) => s + e.latest_usage,
    0
  );

  const shutdownText =
    shutdownList.length > 0
      ? shutdownList
          .map(
            (c) =>
              `• **${c.name}** (\`${c.id}\` | ${domain.ownerLabel}: ${c.owner})：消耗 ${fmtNum(
                c.latest_usage
              )} ${domain.usageUnit}，${domain.outcomeLabel} ${fmtNum(c.latest_outcome)}，连续异常 **${
                c.consecutive_anomaly_periods
              } 期**`
          )
          .join("\n")
      : `本期暂无需要立即关停的${domain.entityLabel} 🎉`;

  const funnelRiskLines: string[] = [];
  for (const c of highFailList) {
    funnelRiskLines.push(
      `• [硬失败] **${c.name}** (\`${c.id}\` | ${c.owner})：失败率 **${c.failure_rate}%**（${c.latest_failed}/${c.latest_submitted}），建议优先查超时/限流日志`
    );
  }
  for (const c of lowAdoptList) {
    funnelRiskLines.push(
      `• [低${domain.adoptionRateLabel}/Badcase] **${c.name}** (\`${c.id}\` | ${c.owner})：${domain.succeededLabel} ${c.latest_succeeded} 次仅${domain.adoptedLabel} ${c.latest_adopted} 次（${domain.adoptionRateLabel} **${c.adoption_rate}%**），建议抽检 Badcase 并回访挽留`
    );
  }
  const funnelRiskText =
    funnelRiskLines.length > 0
      ? funnelRiskLines.join("\n")
      : `本期无高失败或低${domain.adoptionRateLabel}流失预警`;

  const warningText =
    warningList.length > 0
      ? warningList
          .map(
            (c) =>
              `• **${c.name}** (\`${c.id}\` | ${domain.ownerLabel}: ${c.owner})：消耗 ${fmtNum(
                c.latest_usage
              )} ${domain.usageUnit}，${domain.outcomeLabel} ${fmtNum(c.latest_outcome)}`
          )
          .join("\n")
      : `本期无新增空耗预警${domain.entityLabel}`;

  const graceText =
    graceList.length > 0
      ? graceList
          .map(
            (c) =>
              `• **${c.name}** (\`${c.id}\` | ${c.effective_tier} 至 ${
                c.active_memory_rule?.valid_until || "-"
              })：${c.active_memory_rule?.reason || "已命中业务记忆"}`
          )
          .join("\n")
      : "无";

  const quickActions: Array<{
    tag: "button";
    text: { tag: "plain_text"; content: string };
    type: "default" | "primary";
    value: FeishuQuickActionPayload;
  }> = [];

  for (const c of [...shutdownList, ...warningList].slice(0, 2)) {
    quickActions.push({
      tag: "button",
      text: { tag: "plain_text", content: `🟣 暂缓关停：${c.name} (+2周宽限)` },
      type: "default",
      value: {
        action_type: "grant_grace",
        id: c.id,
        name: c.name,
        weeks: 2,
        reason: `飞书告警卡片一键报备宽限（${domain.ownerLabel}: ${c.owner}），暂缓关停观察 2 周`,
      },
    });
  }
  for (const c of [...highFailList, ...lowAdoptList].slice(0, 2)) {
    quickActions.push({
      tag: "button",
      text: { tag: "plain_text", content: `🩺 标记已排查：${c.name} (复测2周)` },
      type: "primary",
      value: {
        action_type: "start_intervention",
        id: c.id,
        name: c.name,
        weeks: 2,
        reason: `飞书告警卡片一键标记已介入排查/挽留（${c.effective_tier}），观察 2 周复测`,
      },
    });
  }

  const cardElements: Array<Record<string, unknown>> = [
    {
      tag: "div",
      fields: [
        {
          is_short: true,
          text: {
            tag: "lark_md",
            content: `**本期${domain.usageLabel} / ${domain.outcomeLabel}**\n${fmtWan(result.totalUsage)} / ${fmtWan(result.totalOutcome)}`,
          },
        },
        {
          is_short: true,
          text: {
            tag: "lark_md",
            content: `**全局失败率 / ${domain.adoptionRateLabel}**\n${result.overallFailureRate}% / ${result.overallAdoptionRate}%`,
          },
        },
        {
          is_short: true,
          text: {
            tag: "lark_md",
            content: `**高失败 / 低${domain.adoptionRateLabel}Badcase**\n💥 ${highFailList.length} 个 / 🔍 ${lowAdoptList.length} 个`,
          },
        },
        {
          is_short: true,
          text: {
            tag: "lark_md",
            content: `**建议关停 / 高危空耗**\n🔴 ${shutdownList.length} 个 (${fmtWan(wastedUsage)})`,
          },
        },
      ],
    },
    { tag: "hr" },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**💥 高失败 & 🔍 低${domain.adoptionRateLabel}（流失与 Badcase 排查）**\n${funnelRiskText}`,
      },
    },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**🔴 建议关停名单（P0 立即处理）**\n${shutdownText}`,
      },
    },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**🟠 空耗预警名单（P1 48h 排查）**\n${warningText}`,
      },
    },
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: `**🟣 宽限 / 干预复测观察（跨周期记忆生效）**\n${graceText}`,
      },
    },
  ];

  if (quickActions.length > 0) {
    cardElements.push(
      { tag: "hr" },
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content: "**⚡ 双向快捷治理动作（点击后自动写入记忆库并重算周报）**",
        },
      },
      {
        tag: "action",
        actions: quickActions,
      }
    );
  }

  cardElements.push({
    tag: "note",
    elements: [
      {
        tag: "plain_text",
        content: `工单号：${result.taskId} | 生成时间：${result.generatedAt}`,
      },
    ],
  });

  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        title: {
          tag: "plain_text",
          content: `🚨 ${domain.presetName} 健康巡检摘要（${result.periodLabel}）`,
        },
        template: shutdownList.length > 0 || highFailList.length > 0 ? "red" : "orange",
      },
      elements: cardElements,
    },
  };
}

/**
 * 处理飞书卡片交互回调（兼容 URL Verification、Token 校验、Card Action v1.0 & v2.0，以及新旧 id/ak_id 字段）
 */
export function handleFeishuCardCallback(
  payload: Record<string, unknown>,
  router: OpsRouter,
  verificationToken = config.feishuVerificationToken
): FeishuCallbackResponse {
  const expectedToken = verificationToken.trim();
  const headerObj =
    payload.header && typeof payload.header === "object"
      ? (payload.header as Record<string, unknown>)
      : null;
  const incomingToken = String(payload.token ?? headerObj?.token ?? "").trim();

  if (expectedToken && incomingToken !== expectedToken) {
    return {
      statusCode: 401,
      body: { ok: false, error: "飞书回调 Verification Token 校验失败" },
    };
  }

  if (payload.type === "url_verification" && typeof payload.challenge === "string") {
    return {
      statusCode: 200,
      body: { challenge: payload.challenge },
    };
  }

  const eventObj =
    payload.event && typeof payload.event === "object"
      ? (payload.event as Record<string, unknown>)
      : null;
  const actionObj =
    (eventObj?.action && typeof eventObj.action === "object"
      ? (eventObj.action as Record<string, unknown>)
      : null) ||
    (payload.action && typeof payload.action === "object"
      ? (payload.action as Record<string, unknown>)
      : null);

  const rawValue = actionObj?.value;
  let valueObj: Partial<FeishuQuickActionPayload> | null = null;
  if (rawValue && typeof rawValue === "object") {
    valueObj = rawValue as Partial<FeishuQuickActionPayload>;
  } else if (typeof rawValue === "string") {
    try {
      valueObj = JSON.parse(rawValue) as Partial<FeishuQuickActionPayload>;
    } catch {
      valueObj = null;
    }
  }

  const rawEntityId = valueObj?.id || valueObj?.ak_id;
  if (!valueObj || !valueObj.action_type || !rawEntityId) {
    return {
      statusCode: 400,
      body: {
        ok: false,
        error: "无效的飞书卡片回调载荷：缺少 action.value.action_type 或 id",
      },
    };
  }

  const knownEntities = router.memory.listKnownEntities();
  const matched = knownEntities.find(
    (c) => c.id.toLowerCase() === String(rawEntityId).toLowerCase()
  );
  const resolvedId = matched?.id || String(rawEntityId).trim();
  const resolvedName =
    matched?.name || String(valueObj.name || valueObj.customer_name || resolvedId).trim();

  const weeksRaw = Number(valueObj.weeks);
  const weeks = Number.isFinite(weeksRaw) && weeksRaw >= 1 && weeksRaw <= 12 ? Math.round(weeksRaw) : 2;
  const currentPeriod = router.memory.getLatestPeriod();
  const validUntil = addWeeksToLabel(currentPeriod, weeks);

  const ruleType =
    valueObj.action_type === "start_intervention" ? "intervention_watch" : "grace_period";

  const operatorObj =
    eventObj?.operator && typeof eventObj.operator === "object"
      ? (eventObj.operator as Record<string, unknown>)
      : null;
  const operatorId = String(
    operatorObj?.open_id || payload.open_id || payload.operator_name || "feishu_card_user"
  );

  const defaultReason =
    ruleType === "intervention_watch"
      ? `通过飞书卡片回调标记已介入排查/挽留，观察 ${weeks} 周`
      : `通过飞书卡片回调申请 ${weeks} 周宽限期，暂缓关停`;
  const reason = String(valueObj.reason || defaultReason).trim();

  const savedRule = router.memory.addRule({
    target_id: resolvedId,
    target_name: resolvedName,
    rule_type: ruleType,
    reason,
    valid_until: validUntil,
    created_by: `feishu:${operatorId}`,
  });

  const ack = router.dispatchWeeklyInspection("feishu_callback");
  const actionLabel = ruleType === "intervention_watch" ? "干预复测观察" : "宽限期防误杀";
  const toastContent = `已为「${resolvedName}」写入${actionLabel}记忆（至 ${validUntil}），工单 ${ack.taskId} 正在重算`;

  return {
    statusCode: 200,
    savedRule,
    taskId: ack.taskId,
    body: {
      ok: true,
      savedRule,
      ack,
      toast: {
        type: "success",
        content: toastContent,
      },
      card: {
        config: { wide_screen_mode: true },
        header: {
          title: {
            tag: "plain_text",
            content: `✅ 飞书双向闭环已生效：${resolvedName}（${actionLabel}）`,
          },
          template: "green",
        },
        elements: [
          {
            tag: "div",
            text: {
              tag: "lark_md",
              content: [
                `- **主体**：${resolvedName}（\`${resolvedId}\`）`,
                `- **写入记忆**：#${savedRule.id} · ${actionLabel}（有效期至 **${validUntil}**）`,
                `- **业务备注**：${reason}`,
                `- **触发重算工单**：\`${ack.taskId}\`（操作人：\`${operatorId}\`）`,
              ].join("\n"),
            },
          },
        ],
      },
    },
  };
}

/**
 * 推送异常摘要卡片至飞书自定义机器人 Webhook；
 * 若 webhookUrl 为空，则返回 dryRun 预览结果。
 */
export async function pushToFeishuWebhook(
  webhookUrl: string,
  result: InspectionResult
): Promise<FeishuPushOutcome> {
  const cardPayload = buildFeishuAlertCard(result);
  const trimmedUrl = webhookUrl.trim();

  if (!trimmedUrl) {
    return {
      sent: false,
      dryRun: true,
      message:
        "未配置真实飞书 Webhook URL，已生成标准飞书交互式卡片预览（填入飞书群机器人 Webhook 地址后点击即可真实推送）。",
      cardPayload,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    throw new Error("Webhook 地址格式不正确，请检查是否以 https:// 开头。");
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("仅支持 http/https 协议的 Webhook 地址。");
  }

  const resp = await fetch(trimmedUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cardPayload),
  });

  const bodyText = await resp.text();
  let parsedBody: { code?: number; StatusCode?: number; msg?: string } = {};
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    // ignore non-json
  }

  const okCode =
    resp.ok &&
    (parsedBody.code === undefined || parsedBody.code === 0) &&
    (parsedBody.StatusCode === undefined || parsedBody.StatusCode === 0);

  if (!okCode) {
    throw new Error(
      `飞书 Webhook 推送失败（HTTP ${resp.status}）：${parsedBody.msg || bodyText}`
    );
  }

  return {
    sent: true,
    dryRun: false,
    statusCode: resp.status,
    message: `已成功将 ${result.periodLabel} 异常摘要卡片推送至飞书群！`,
    cardPayload,
  };
}
