import type { InspectionResult } from "../types.js";

export interface FeishuPushOutcome {
  sent: boolean;
  dryRun: boolean;
  statusCode?: number;
  message: string;
  cardPayload: Record<string, unknown>;
}

function fmtNum(n: number): string {
  return n.toLocaleString("zh-CN");
}

function fmtWan(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : fmtNum(n);
}

/**
 * 构建飞书自定义机器人交互式消息卡片（Interactive Card）
 */
export function buildFeishuAlertCard(result: InspectionResult): Record<string, unknown> {
  const shutdownList = result.evaluations.filter((e) => e.effective_tier === "建议关停");
  const warningList = result.evaluations.filter((e) => e.effective_tier === "空耗预警");
  const highFailList = result.evaluations.filter((e) => e.effective_tier === "高失败预警");
  const lowDlList = result.evaluations.filter((e) => e.effective_tier === "低下载预警");
  const graceList = result.evaluations.filter(
    (e) => e.effective_tier === "宽限期观察" || e.effective_tier === "干预复测观察"
  );
  const wastedChars = [...shutdownList, ...warningList].reduce(
    (s, e) => s + e.latest_chars_used,
    0
  );

  const shutdownText =
    shutdownList.length > 0
      ? shutdownList
          .map(
            (c) =>
              `• **${c.customer_name}** (\`${c.ak_id}\` | BD: ${c.bd_name})：消耗 ${fmtNum(
                c.latest_chars_used
              )}，分发 ${fmtNum(c.latest_video_views)}，连续异常 **${
                c.consecutive_anomaly_weeks
              } 周**`
          )
          .join("\n")
      : "本周暂无需要立即关停的客户 🎉";

  const funnelRiskLines: string[] = [];
  for (const c of highFailList) {
    funnelRiskLines.push(
      `• [硬失败] **${c.customer_name}** (\`${c.ak_id}\` | ${c.bd_name})：失败率 **${c.failure_rate}%**（${c.latest_tasks_failed}/${c.latest_tasks_submitted}），建议优先查超时/素材日志`
    );
  }
  for (const c of lowDlList) {
    funnelRiskLines.push(
      `• [生成未下载/Badcase] **${c.customer_name}** (\`${c.ak_id}\` | ${c.bd_name})：成功 ${c.latest_tasks_succeeded} 次仅下载 ${c.latest_tasks_downloaded} 次（下载率 **${c.download_rate}%**），建议抽检 Badcase 并回访挽留`
    );
  }
  const funnelRiskText =
    funnelRiskLines.length > 0 ? funnelRiskLines.join("\n") : "本周无高失败或低下载流失预警";

  const warningText =
    warningList.length > 0
      ? warningList
          .map(
            (c) =>
              `• **${c.customer_name}** (\`${c.ak_id}\` | BD: ${c.bd_name})：消耗 ${fmtNum(
                c.latest_chars_used
              )}，分发 ${fmtNum(c.latest_video_views)}`
          )
          .join("\n")
      : "本周无新增空耗预警客户";

  const graceText =
    graceList.length > 0
      ? graceList
          .map(
            (c) =>
              `• **${c.customer_name}** (\`${c.ak_id}\` | ${c.effective_tier} 至 ${
                c.active_memory_rule?.valid_until || "-"
              })：${c.active_memory_rule?.reason || "已命中业务记忆"}`
          )
          .join("\n")
      : "无";

  return {
    msg_type: "interactive",
    card: {
      config: { wide_screen_mode: true },
      header: {
        title: {
          tag: "plain_text",
          content: `🚨 AI API 全链路漏斗与算力健康巡检摘要（${result.weekLabel}）`,
        },
        template: shutdownList.length > 0 || highFailList.length > 0 ? "red" : "orange",
      },
      elements: [
        {
          tag: "div",
          fields: [
            {
              is_short: true,
              text: {
                tag: "lark_md",
                content: `**本周总消耗 / 分发**\n${fmtWan(result.totalCharsUsed)} / ${fmtWan(result.totalVideoViews)}`,
              },
            },
            {
              is_short: true,
              text: {
                tag: "lark_md",
                content: `**全局失败率 / 下载率**\n${result.overallFailureRate}% / ${result.overallDownloadRate}%`,
              },
            },
            {
              is_short: true,
              text: {
                tag: "lark_md",
                content: `**高失败 / 低下载Badcase**\n💥 ${highFailList.length} 家 / 🔍 ${lowDlList.length} 家`,
              },
            },
            {
              is_short: true,
              text: {
                tag: "lark_md",
                content: `**建议关停 / 高危空耗**\n🔴 ${shutdownList.length} 家 (${fmtWan(wastedChars)})`,
              },
            },
          ],
        },
        { tag: "hr" },
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: `**💥 生成高失败 & 🔍 生成未下载（流失与 Badcase 排查）**\n${funnelRiskText}`,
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
            content: `**🟣 宽限 / 干预复测观察（跨周记忆生效）**\n${graceText}`,
          },
        },
        {
          tag: "note",
          elements: [
            {
              tag: "plain_text",
              content: `工单号：${result.taskId} | 生成时间：${result.generatedAt}`,
            },
          ],
        },
      ],
    },
  };
}

/**
 * 推送异常摘要卡片至飞书自定义机器人 Webhook；
 * 若 webhookUrl 为空，则返回 dryRun 预览结果，方便本地录屏演示。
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
    message: `已成功将 ${result.weekLabel} 异常摘要卡片推送至飞书群！`,
    cardPayload,
  };
}
