import OpenAI from "openai";
import { config } from "../config.js";
import {
  buildLeanInspectionPromptPayload,
  executeOpsTool,
  OPS_AGENT_TOOLS,
  type ToolCallTrace,
} from "../agent/tools.js";
import { DEFAULT_RULE_THRESHOLDS } from "../rules/ruleConfigService.js";
import type {
  CustomerEvaluation,
  EffectiveTier,
  MemoryRuleRow,
  RuleThresholds,
} from "../types.js";

export interface GeneratedReports {
  llmMode: "live" | "mock";
  model: string;
  healthReportMarkdown: string;
  bdScriptsMarkdown: string;
}

export interface ExtractedMemoryIntent {
  intent:
    | "add_memory"
    | "list_memory"
    | "delete_memory"
    | "purge_expired_memory"
    | "trigger_inspection"
    | "query_analytics"
    | "unknown";
  rule_type?: "grace_period" | "intervention_watch";
  ak_id?: string;
  customer_name?: string;
  reason?: string;
  grace_weeks?: number;
  valid_until?: string;
  delete_id?: number;
}

export function hasValidApiKey(): boolean {
  const key = config.apiKey.trim();
  return key.length > 0 && key !== "your_api_key_here";
}

function createOpenAiClient(timeoutMs = 25_000): OpenAI {
  return new OpenAI({
    baseURL: config.apiBase,
    apiKey: config.apiKey,
    timeout: timeoutMs,
    maxRetries: 1,
  });
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  return (
    e.name === "AbortError" ||
    e.name === "APIUserAbortError" ||
    e.code === "ABORT_ERR" ||
    /\babort(ed)?\b/i.test(e.message || "")
  );
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/**
 * 使用大模型进行自然语言意图与实体提取（Router 对话理解层）
 * 若未配置 API_KEY 或在线调用异常，则返回 null，由 Router 无缝降级至本地中文规则解析器。
 */
export async function extractRouterIntentWithLlm(
  userMessage: string,
  knownCustomers: Array<{ ak_id: string; customer_name: string; bd_name: string }>,
  currentWeek: string
): Promise<ExtractedMemoryIntent | null> {
  if (!hasValidApiKey()) {
    return null;
  }

  try {
    const client = createOpenAiClient(15_000);
    const resp = await client.chat.completions.create({
      model: config.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `你是 AI API 漏斗监测与算力治理助手的 Router 意图理解模块。请从用户输入中识别意图，并严格返回 JSON 对象，不要输出任何额外说明。
当前最新业务周次为：${currentWeek}。
已知客户目录如下：
${JSON.stringify(knownCustomers)}

可选 intent：
- "add_memory": 用户想给某个客户添加宽限期/豁免规则，或者记录 Badcase/流失干预后的复测观察。必须提取 ak_id（从客户目录匹配）、customer_name、reason（简洁准确的 BD 反馈或干预排查原因）、grace_weeks（整数周数，默认 2）或 valid_until（形如 YYYY-Www 或 YYYY-MM-DD）、以及 rule_type（如果是排查 Badcase/发教程/修复接口/留存挽回后的复测观察填 "intervention_watch"，否则填 "grace_period"）。
- "list_memory": 用户想查看当前生效的记忆/宽限/干预规则（如 memory list、查看记忆）。
- "delete_memory": 用户想删除某条记忆规则，需提取 delete_id（数字）。
- "purge_expired_memory": 用户想清理过期记忆规则。
- "trigger_inspection": 用户想立即触发一次周度巡检。
- "query_analytics": 用户在询问业务数据或客户/BD 现状（如“哪些客户生成了没下载或失败率高？”、“本周哪个BD名下空耗最严重？”、“哪些客户建议关停？”、“查一下某客户的漏斗数据”）。
- "unknown": 无法归类。`,
        },
        {
          role: "user",
          content: userMessage,
        },
      ],
    });

    const content = resp.choices[0]?.message?.content?.trim();
    if (!content) return null;
    return JSON.parse(stripJsonCodeFence(content)) as ExtractedMemoryIntent;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️  [LLM] Router 意图提取失败，已自动降级本地解析器：${msg}`);
    return null;
  }
}

export type ChatCompletionCreator = (
  params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
  options?: { signal?: AbortSignal }
) => Promise<OpenAI.Chat.Completions.ChatCompletion>;

export interface ToolAgentAnswerResult {
  answer: string;
  toolTrace: ToolCallTrace[];
}

/**
 * 基于 OpenAI Tool Calling（按需查库 ReAct 循环，最多 4 轮）回答运营数据问答，
 * 避免将全量客户 JSON 直接灌入 Prompt；未配置 API_KEY 或在线异常时返回 null 交由本地统计引擎回答。
 */
export async function answerOpsQuestionWithLlm(
  question: string,
  weekLabel: string,
  evaluations: CustomerEvaluation[],
  options?: {
    thresholds?: RuleThresholds;
    memoryRules?: MemoryRuleRow[];
    maxToolRounds?: number;
    chatCreator?: ChatCompletionCreator;
  }
): Promise<ToolAgentAnswerResult | null> {
  if (!options?.chatCreator && !hasValidApiKey()) {
    return null;
  }

  const thresholds = options?.thresholds ?? DEFAULT_RULE_THRESHOLDS;
  const memoryRules = options?.memoryRules ?? [];
  const maxRounds = options?.maxToolRounds ?? 4;
  const toolTrace: ToolCallTrace[] = [];

  try {
    const createCompletion: ChatCompletionCreator =
      options?.chatCreator ??
      ((params, reqOpts) => createOpenAiClient(20_000).chat.completions.create(params, reqOpts));

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: "system",
        content:
          `你是 AI API 全链路漏斗监测与算力成本治理 Agent（当前业务周次：${weekLabel}，在册客户共 ${evaluations.length} 家）。\n` +
          "请优先调用工具按需查询精确数据（不要臆测或编造任何未从工具返回的客户名与数字），基于工具返回的真实统计结果给出简洁、专业、可执行的中文回答。",
      },
      {
        role: "user",
        content: question,
      },
    ];

    for (let round = 0; round < maxRounds; round++) {
      const resp = await createCompletion({
        model: config.model,
        temperature: 0.2,
        tools: OPS_AGENT_TOOLS,
        tool_choice: round === maxRounds - 1 ? "none" : "auto",
        messages,
      });

      const assistantMsg = resp.choices[0]?.message;
      if (!assistantMsg) return null;

      const toolCalls = assistantMsg.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        const finalText = assistantMsg.content?.trim();
        return finalText ? { answer: finalText, toolTrace } : null;
      }

      messages.push({
        role: "assistant",
        content: assistantMsg.content ?? null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        if (tc.type !== "function") continue;
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          parsedArgs = {};
        }

        toolTrace.push({ name: tc.function.name, args: parsedArgs });
        const toolResult = executeOpsTool(tc.function.name, parsedArgs, {
          weekLabel,
          evaluations,
          thresholds,
          memoryRules,
        });

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
    }

    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️  [LLM] Tool Calling 数据问答调用失败，已自动降级本地统计引擎：${msg}`);
    return null;
  }
}

function fmtNum(n: number): string {
  return n.toLocaleString("zh-CN");
}

function fmtWan(n: number): string {
  if (n >= 10_000) {
    return `${(n / 10_000).toFixed(1)} 万`;
  }
  return fmtNum(n);
}

/**
 * 调用 OpenAI 兼容格式大模型生成周报与 BD 沟通话术；
 * 若本地未配置有效 API_KEY 或在线接口发生非取消类异常，自动降级为本地离线引擎。
 */
export async function generateInspectionReports(
  weekLabel: string,
  evaluations: CustomerEvaluation[],
  options?: { signal?: AbortSignal; thresholds?: RuleThresholds }
): Promise<GeneratedReports> {
  if (!hasValidApiKey()) {
    console.log(
      "ℹ️  [LLM] 未在 .env 中检测到有效 API_KEY，已自动使用本地离线引擎生成演示报告（配置 .env 后将自动调用真实大模型）。"
    );
    return {
      llmMode: "mock",
      model: `${config.model} (offline-demo)`,
      healthReportMarkdown: buildOfflineHealthReport(weekLabel, evaluations),
      bdScriptsMarkdown: buildOfflineBdScripts(weekLabel, evaluations),
    };
  }

  const client = createOpenAiClient(30_000);
  const thresholds = options?.thresholds ?? DEFAULT_RULE_THRESHOLDS;
  // 使用精简上下文载荷（完整大盘聚合 + 异常/观察客户明细 + 标杆 Top 10），避免全量灌入撑爆 Token
  const payloadForLlm = buildLeanInspectionPromptPayload(weekLabel, evaluations, thresholds);

  console.log(`🤖 [LLM] 正在调用大模型 (${config.model}) 生成周度报告与 BD 沟通话术...`);

  try {
    const requestOptions = options?.signal ? { signal: options.signal } : undefined;
    const [reportResp, bdResp] = await Promise.all([
      client.chat.completions.create(
        {
          model: config.model,
          temperature: 0.3,
          messages: [
            {
              role: "system",
              content:
                "你是一名资深的 AI 产品运营与算力成本治理专家。请严格基于提供的 JSON 巡检数据，用清晰的中文 Markdown 撰写一份《AI API 全链路健康度与漏斗巡检周报》，包含：1) 核心总览指标（算力消耗、全局生成失败率、生成→下载转化率及浪费估算）；2) 分级明细清单（必须将命中 grace_period 宽限规则的客户归类到「宽限期观察」，将命中 intervention_watch 干预规则的客户归类到「干预复测观察」并对比环比变化，同时不能遗漏 secondary_risk_notes 中的并发风险；其余按建议关停、高失败预警、低下载预警(Badcase/隐性流失)、空耗预警、潜力观察、健康高产列示）；3) 本周重点治理与 Badcase 排查动作建议。不得编造未出现在数据中的客户或数字。",
            },
            {
              role: "user",
              content: `以下是 ${weekLabel} 周的完整巡检统计数据，请生成《AI API 全链路健康度与漏斗巡检周报》：\n\`\`\`json\n${JSON.stringify(
                payloadForLlm,
                null,
                2
              )}\n\`\`\``,
            },
          ],
        },
        requestOptions
      ),
      client.chat.completions.create(
        {
          model: config.model,
          temperature: 0.4,
          messages: [
            {
              role: "system",
              content:
                "你是一名 AI 产品运营负责人。请仅针对数据中的异常客户（raw_tier 为「建议关停」「空耗预警」「高失败预警」「低下载预警」的客户，包括处于宽限观察或干预复测中的客户），按 `bd_name` 分组生成《BD 异常客户确认、Badcase 排查与挽留话术》。每位 BD 下方先用表格明确列出：客户名、AK、核心异常指标（消耗/分发或失败率/下载率）、建议动作（若命中 memory_rules 必须注明规则类型与原因，若存在 secondary_risk_notes 需一并提醒），再针对不同异常类型给出可直接复制发给该 BD 或客户的专业飞书/微信沟通话术（空耗讲核查限流、高失败讲接口排障、低下载讲 Badcase 样本收集与效果调优）。",
            },
            {
              role: "user",
              content: `以下是 ${weekLabel} 周的巡检数据，请按 bd_name 分组生成《BD 异常客户确认、Badcase 排查与挽留话术》：\n\`\`\`json\n${JSON.stringify(
                payloadForLlm,
                null,
                2
              )}\n\`\`\``,
            },
          ],
        },
        requestOptions
      ),
    ]);

    const healthReportMarkdown =
      reportResp.choices[0]?.message?.content?.trim() ||
      buildOfflineHealthReport(weekLabel, evaluations);
    const bdScriptsMarkdown =
      bdResp.choices[0]?.message?.content?.trim() ||
      buildOfflineBdScripts(weekLabel, evaluations);

    return {
      llmMode: "live",
      model: config.model,
      healthReportMarkdown,
      bdScriptsMarkdown,
    };
  } catch (err) {
    if (options?.signal?.aborted || isAbortError(err)) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️  [LLM] 周报生成调用失败，已自动降级本地离线引擎：${msg}`);
    return {
      llmMode: "mock",
      model: `${config.model} (fallback-offline)`,
      healthReportMarkdown: buildOfflineHealthReport(weekLabel, evaluations),
      bdScriptsMarkdown: buildOfflineBdScripts(weekLabel, evaluations),
    };
  }
}

/**
 * 离线模板引擎 A：《TTS API 周度算力健康报告》
 */
function buildOfflineHealthReport(
  weekLabel: string,
  evaluations: CustomerEvaluation[]
): string {
  const byTier = (tier: EffectiveTier) =>
    evaluations.filter((e) => e.effective_tier === tier);

  const shutdownList = byTier("建议关停");
  const highFailList = byTier("高失败预警");
  const lowDlList = byTier("低下载预警");
  const warningList = byTier("空耗预警");
  const graceList = byTier("宽限期观察");
  const interventionList = byTier("干预复测观察");
  const potentialList = byTier("潜力观察");
  const healthyList = byTier("健康高产");
  const normalList = byTier("常规平稳");

  const totalChars = evaluations.reduce((sum, e) => sum + e.latest_chars_used, 0);
  const totalViews = evaluations.reduce((sum, e) => sum + e.latest_video_views, 0);
  const totalSubmitted = evaluations.reduce((sum, e) => sum + e.latest_tasks_submitted, 0);
  const totalFailed = evaluations.reduce((sum, e) => sum + e.latest_tasks_failed, 0);
  const totalSucceeded = evaluations.reduce((sum, e) => sum + e.latest_tasks_succeeded, 0);
  const totalDownloaded = evaluations.reduce((sum, e) => sum + e.latest_tasks_downloaded, 0);
  const overallFailRate =
    totalSubmitted > 0 ? ((totalFailed / totalSubmitted) * 100).toFixed(1) : "0.0";
  const overallDlRate =
    totalSucceeded > 0 ? ((totalDownloaded / totalSucceeded) * 100).toFixed(1) : "0.0";

  const wastedChars = [...shutdownList, ...warningList].reduce(
    (sum, e) => sum + e.latest_chars_used,
    0
  );
  const wasteRatio = totalChars > 0 ? ((wastedChars / totalChars) * 100).toFixed(1) : "0.0";

  const lines: string[] = [
    `# 📊 AI API 全链路漏斗与算力健康周报（${weekLabel}）`,
    "",
    "## 1. 本周全链路漏斗与算力大盘总览",
    `- **巡检客户总数**：${evaluations.length} 家`,
    `- **生成转化漏斗**：发起生成 **${fmtNum(totalSubmitted)}** 次 → 失败 **${fmtNum(totalFailed)}** 次（全局失败率 **${overallFailRate}%**）→ 成功 **${fmtNum(totalSucceeded)}** 次 → 最终下载 **${fmtNum(totalDownloaded)}** 次（成片下载率 **${overallDlRate}%**）`,
    `- **本周总算力消耗 / 分发**：${fmtNum(totalChars)}（约 ${fmtWan(totalChars)}） / ${fmtNum(totalViews)} 次（约 ${fmtWan(totalViews)}）`,
    `- **高风险空耗算力（建议关停 + 空耗预警）**：${fmtNum(wastedChars)}，占总消耗的 **${wasteRatio}%**`,
    "",
    "| 健康度分级 | 客户数 | 本周算力消耗 | 治理优先级与方向 |",
    "| :--- | :---: | :---: | :--- |",
    `| 🔴 建议关停 | ${shutdownList.length} | ${fmtWan(shutdownList.reduce((s, e) => s + e.latest_chars_used, 0))} | P0 - 算力止血：限流/关停配额 |`,
    `| 💥 高失败预警 | ${highFailList.length} | ${fmtWan(highFailList.reduce((s, e) => s + e.latest_chars_used, 0))} | P0 - 硬失败流失：优先查系统超时/素材日志 |`,
    `| 🔍 低下载预警 | ${lowDlList.length} | ${fmtWan(lowDlList.reduce((s, e) => s + e.latest_chars_used, 0))} | P1 - Badcase 雷达：抽检未下载样本+客户挽留 |`,
    `| 🟠 空耗预警 | ${warningList.length} | ${fmtWan(warningList.reduce((s, e) => s + e.latest_chars_used, 0))} | P1 - 48h 内排查异常调用或未发布原因 |`,
    `| 🟣 宽限期观察 | ${graceList.length} | ${fmtWan(graceList.reduce((s, e) => s + e.latest_chars_used, 0))} | P2 - 跨周记忆豁免，防误杀跟进上线 |`,
    `| 🩺 干预复测观察 | ${interventionList.length} | ${fmtWan(interventionList.reduce((s, e) => s + e.latest_chars_used, 0))} | P2 - 已介入排查，持续复测下载/失败率恢复 |`,
    `| 🌟 潜力观察 | ${potentialList.length} | ${fmtWan(potentialList.reduce((s, e) => s + e.latest_chars_used, 0))} | 增长机会 - 主动运营孵化扩量 |`,
    `| 🟢 健康高产 | ${healthyList.length} | ${fmtWan(healthyList.reduce((s, e) => s + e.latest_chars_used, 0))} | 核心资产 - 稳定保供 |`,
    `| ⚪ 常规平稳 | ${normalList.length} | ${fmtWan(normalList.reduce((s, e) => s + e.latest_chars_used, 0))} | 常规监控 |`,
    "",
    "## 2. 重点异常排查与流失治理明细",
    "",
    "### 💥 高失败预警（生成失败率 ≥25%，硬失败劝退流失高危）",
  ];

  if (highFailList.length === 0) {
    lines.push("- 本周无生成失败率异常飙升的客户。");
  } else {
    lines.push("| 客户名 | AK | 对接 BD | 失败/发起 | 失败率(周环比) | 建议排查动作 |");
    lines.push("| :--- | :--- | :--- | :-: | :-: | :--- |");
    for (const c of highFailList) {
      const delta =
        c.failure_rate_delta !== null
          ? ` (${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%)`
          : "";
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${c.latest_tasks_failed}/${c.latest_tasks_submitted} | **${c.failure_rate}%**${delta} | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🔍 低下载预警（生成成功 ≥10 次但下载率 <25% · Badcase 与隐性流失雷达）");
  if (lowDlList.length === 0) {
    lines.push("- 本周无生成后未下载异常客户。");
  } else {
    lines.push("| 客户名 | AK | 对接 BD | 下载/成功 | 下载率(周环比) | 建议排查与挽留动作 |");
    lines.push("| :--- | :--- | :--- | :-: | :-: | :--- |");
    for (const c of lowDlList) {
      const delta =
        c.download_rate_delta !== null
          ? ` (${c.download_rate_delta >= 0 ? "+" : ""}${c.download_rate_delta}%)`
          : "";
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${c.latest_tasks_downloaded}/${c.latest_tasks_succeeded} | **${c.download_rate}%**${delta} | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🔴 建议关停（连续 ≥2 周高耗低播，且无有效豁免）");
  if (shutdownList.length === 0) {
    lines.push("- 本周无需要立即关停的客户。");
  } else {
    lines.push("| 客户名 | AK | 对接 BD | 本周消耗 | 本周分发 | 连续异常周数 | 建议动作 |");
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :--- |");
    for (const c of shutdownList) {
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${fmtNum(c.latest_chars_used)} | ${fmtNum(c.latest_video_views)} | ${c.consecutive_anomaly_weeks} 周 | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🟠 空耗预警（本周首次触发高耗低播）");
  if (warningList.length === 0) {
    lines.push("- 本周无新增空耗预警客户。");
  } else {
    lines.push("| 客户名 | AK | 对接 BD | 本周消耗 | 本周分发 | 连续异常周数 | 建议动作 |");
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :--- |");
    for (const c of warningList) {
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${fmtNum(c.latest_chars_used)} | ${fmtNum(c.latest_video_views)} | ${c.consecutive_anomaly_weeks} 周 | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🟣 宽限期观察（命中跨周业务记忆，自动移出建议关停）");
  if (graceList.length === 0) {
    lines.push("- 本周无处于宽限期观察的异常客户。");
  } else {
    lines.push("| 客户名 | AK | 对接 BD | 本周消耗 | 本周分发 | 连续异常周数 | 宽限截止 | BD 备注原因 |");
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :-: | :--- |");
    for (const c of graceList) {
      const rule = c.active_memory_rule!;
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${fmtNum(
          c.latest_chars_used
        )} | ${fmtNum(c.latest_video_views)} | ${c.consecutive_anomaly_weeks} 周 | ${
          rule.valid_until
        } | ${rule.reason} |`
      );
    }
  }

  if (interventionList.length > 0) {
    lines.push("", "### 🩺 干预复测观察（已介入排查/挽留，追踪周环比恢复）");
    lines.push("| 客户名 | AK | 对接 BD | 失败率(周环比) | 下载率(周环比) | 观察截止 | 干预备注 |");
    lines.push("| :--- | :--- | :--- | :-: | :-: | :-: | :--- |");
    for (const c of interventionList) {
      const rule = c.active_memory_rule!;
      const fDelta = c.failure_rate_delta !== null ? ` (${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%)` : "";
      const dDelta = c.download_rate_delta !== null ? ` (${c.download_rate_delta >= 0 ? "+" : ""}${c.download_rate_delta}%)` : "";
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${c.bd_name} | ${c.failure_rate}%${fDelta} | ${c.download_rate}%${dDelta} | ${rule.valid_until} | ${rule.reason} |`
      );
    }
  }

  lines.push("", "### 🌟 潜力观察（低消耗高分发，高 ROI 标杆）");
  for (const c of potentialList) {
    lines.push(
      `- **${c.customer_name}**（\`${c.ak_id}\`，BD：${c.bd_name}）：仅消耗 **${fmtNum(
        c.latest_chars_used
      )}**，撬动 **${fmtNum(c.latest_video_views)}** 分发量（下载率 ${c.download_rate}%），建议重点跟进扩量。`
    );
  }

  lines.push("", "### 🟢 健康高产客户汇总");
  lines.push(
    `- 共 **${healthyList.length}** 家（${healthyList
      .map((c) => `${c.customer_name}[${c.ak_id}]`)
      .join("、")}），合计消耗 ${fmtWan(
      healthyList.reduce((s, e) => s + e.latest_chars_used, 0)
    )}，贡献 ${fmtWan(
      healthyList.reduce((s, e) => s + e.latest_video_views, 0)
    )} 次分发，整体漏斗健康。`
  );

  lines.push(
    "",
    "## 3. 本周运营治理与防流失行动建议",
    `1. **硬失败排障**：优先拉取「高失败预警」${highFailList.length} 家客户的任务日志，先区分系统超时/潮汐限流与客户素材不合规，避免稳定体验问题导致直接流失。`,
    `2. **Badcase 抽检与挽留**：针对「低下载预警」${lowDlList.length} 家“生成了但没下载”的客户，定向抽检未导出样本定位模型/提示词短板，并同步推送防崩教程或补偿积分。`,
    `3. **算力止血**：针对「建议关停」的 ${shutdownList.length} 家账号下发限流/关停通知，预计每周释放 **${fmtWan(
      shutdownList.reduce((s, e) => s + e.latest_chars_used, 0)
    )}** 算力消耗。`,
    `4. **记忆闭环**：对宽限期（${graceList.length} 家）与干预复测（${interventionList.length} 家）客户按截止周次持续追踪恢复指标。`
  );

  return lines.join("\n");
}

/**
 * 离线模板引擎 B：按 bd_name 分组的《BD 异常客户确认与关停沟通话术》
 */
function buildOfflineBdScripts(
  weekLabel: string,
  evaluations: CustomerEvaluation[]
): string {
  const abnormal = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低下载预警"
  );

  const lines: string[] = [
    `# 💬 BD / 运营异常排查与客户挽留沟通话术（${weekLabel}）`,
    "",
    `> 共涉及 **${abnormal.length}** 家漏斗/算力异常客户（含高失败排查、生成未下载 Badcase 挽留及空耗核实），已按负责人自动分组。`,
  ];

  if (abnormal.length === 0) {
    lines.push("", "本周无异常客户，无需介入沟通。");
    return lines.join("\n");
  }

  const byBd = new Map<string, CustomerEvaluation[]>();
  for (const item of abnormal) {
    const list = byBd.get(item.bd_name) || [];
    list.push(item);
    byBd.set(item.bd_name, list);
  }

  for (const [bdName, items] of byBd.entries()) {
    lines.push("", `---`, "", `## 👤 负责人 / BD：${bdName}（共 ${items.length} 家需跟进）`, "");
    lines.push("| 客户名 | AK | 消耗 / 分发 | 失败率 | 下载率 | 当前状态 | 建议动作 |");
    lines.push("| :--- | :--- | :-: | :-: | :-: | :--- | :--- |");

    for (const c of items) {
      lines.push(
        `| ${c.customer_name} | \`${c.ak_id}\` | ${fmtWan(c.latest_chars_used)} / ${fmtWan(c.latest_video_views)} | ${c.failure_rate}% | ${c.download_rate}% | ${c.effective_tier} | ${c.recommended_action} |`
      );
    }

    lines.push("", "**📋 可直接复制的沟通与排查话术：**", "");
    lines.push("```text");
    lines.push(`@${bdName} 同步一下 ${weekLabel} 周 AI API 漏斗与算力健康巡检，您名下有 ${items.length} 家客户触发异常预警，辛苦按类型协同跟进：`);
    lines.push("");

    let idx = 1;
    for (const c of items) {
      if (c.effective_tier === "高失败预警") {
        lines.push(
          `${idx}. 【高失败排查】${c.customer_name}（AK: ${c.ak_id}）：本周发起生成 ${c.latest_tasks_submitted} 次，失败 ${c.latest_tasks_failed} 次（失败率 ${c.failure_rate}%），存在硬失败流失风险。建议同步研发核查是否为高峰超时/限流或客户素材格式报错，同时向客户同步避坑规范。`
        );
      } else if (c.effective_tier === "低下载预警") {
        lines.push(
          `${idx}. 【生成未下载 / Badcase 挽留】${c.customer_name}（AK: ${c.ak_id}）：本周生成成功 ${c.latest_tasks_succeeded} 次但仅下载 ${c.latest_tasks_downloaded} 次（下载率 ${c.download_rate}%），大概率对生成效果不满意或抽卡踩坑。建议抽检其未导出样本定位 Badcase，并主动回访提供针对性模板/积分补偿防止流失。`
        );
      } else if (c.effective_tier === "建议关停") {
        lines.push(
          `${idx}. 【建议关停】${c.customer_name}（AK: ${c.ak_id}）：本周消耗 ${fmtNum(
            c.latest_chars_used
          )}，分发仅 ${fmtNum(c.latest_video_views)}，已连续 ${
            c.consecutive_anomaly_weeks
          } 周空耗。如无特殊上线计划，拟 24 小时后限流/关停；如需申请宽限请回复原因及预计上线周次。`
        );
      } else if (c.effective_tier === "空耗预警") {
        lines.push(
          `${idx}. 【空耗预警】${c.customer_name}（AK: ${c.ak_id}）：本周首次大额空耗（消耗 ${fmtNum(
            c.latest_chars_used
          )}，分发 ${fmtNum(c.latest_video_views)}），麻烦 48 小时内联系确认是否为异常重试或尚未上线。`
        );
      } else {
        const rule = c.active_memory_rule;
        lines.push(
          `${idx}. 【${c.effective_tier}】${c.customer_name}（AK: ${c.ak_id}）：系统已记录跨周备注（${rule?.reason || "已介入跟进"}，有效期至 ${rule?.valid_until || "-"}），本周失败率 ${c.failure_rate}%、下载率 ${c.download_rate}%，烦请同步下最新进展~`
        );
      }
      idx++;
    }

    lines.push("");
    lines.push("如有新排查结论或挽留动作，直接发给巡检助手即可写入跨周期记忆，下周自动复测恢复效果！");
    lines.push("```");
  }

  return lines.join("\n");
}
