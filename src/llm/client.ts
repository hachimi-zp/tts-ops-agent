import OpenAI from "openai";
import { config } from "../config.js";
import {
  buildLeanInspectionPromptPayload,
  buildWriteProposalFromTool,
  executeOpsTool,
  OPS_AGENT_TOOLS,
  OPS_UNIFIED_TOOLS,
  type ToolCallTrace,
} from "../agent/tools.js";
import type { ChatTurnMessage, PendingAgentAction } from "../agent/sessionService.js";
import { DEFAULT_DOMAIN_PROFILE } from "../rules/domainProfileService.js";
import { DEFAULT_RULE_THRESHOLDS } from "../rules/ruleConfigService.js";
import {
  createPrivacyMaskerForEvaluations,
  getPrivacySettings,
  PrivacyMasker,
  type PrivacySettings,
} from "./privacyMasker.js";
import type {
  DomainProfile,
  EffectiveTier,
  EntityEvaluation,
  MemoryRuleRow,
  RuleThresholds,
} from "../types.js";

export interface GeneratedReports {
  llmMode: "live" | "mock";
  model: string;
  healthReportMarkdown: string;
  ownerScriptsMarkdown: string;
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
  target_id?: string;
  target_name?: string;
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
 * 支持任意格式的 ID（不再限定 ak_ 前缀）；异常时返回 null 交由本地规则解析器降级。
 */
export async function extractRouterIntentWithLlm(
  userMessage: string,
  knownEntities: Array<{ id: string; name: string; owner: string }>,
  currentPeriod: string,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE,
  options?: { privacySettings?: PrivacySettings; chatCreator?: ChatCompletionCreator }
): Promise<ExtractedMemoryIntent | null> {
  if (!options?.chatCreator && !hasValidApiKey()) {
    return null;
  }

  try {
    const masker = new PrivacyMasker(
      knownEntities,
      [],
      options?.privacySettings ?? getPrivacySettings()
    );
    const maskedCatalog = masker.maskObject(knownEntities.slice(0, 200));
    const maskedMessage = masker.maskText(userMessage);
    const createCompletion: ChatCompletionCreator =
      options?.chatCreator ??
      ((params, reqOpts) => createOpenAiClient(15_000).chat.completions.create(params, reqOpts));

    const resp = await createCompletion({
      model: config.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `你是「${domain.appTitle}」的 Router 意图理解模块。请从用户输入中识别意图，并严格返回 JSON 对象，不要输出任何额外说明。
当前最新统计周期为：${currentPeriod}。
已知${domain.entityLabel}目录如下（最多列出前 200 条）：
${JSON.stringify(maskedCatalog)}

可选 intent：
- "add_memory": 用户想给某个${domain.entityLabel}添加宽限期/豁免规则，或者记录 Badcase/流失干预后的复测观察。提取 target_id（从目录匹配的唯一 ID）、target_name、reason（简洁准确的备注或排查原因）、grace_weeks（整数周数，默认 2）或 valid_until（形如 YYYY-Www 或 YYYY-MM-DD）、以及 rule_type（如果是排查 Badcase/发教程/修复接口/留存挽回后的复测观察填 "intervention_watch"，否则填 "grace_period"）。
- "list_memory": 用户想查看当前生效的记忆/宽限/干预规则（如 memory list、查看记忆）。
- "delete_memory": 用户想删除某条记忆规则，需提取 delete_id（数字）。
- "purge_expired_memory": 用户想清理过期记忆规则。
- "trigger_inspection": 用户想立即触发一次周期巡检。
- "query_analytics": 用户在询问业务数据、漏斗失败率、低${domain.adoptionRateLabel} Badcase、${domain.ownerLabel}空耗排行或单个${domain.entityLabel}诊断。
- "unknown": 无法归类。`,
        },
        {
          role: "user",
          content: maskedMessage,
        },
      ],
    });

    const content = resp.choices[0]?.message?.content?.trim();
    if (!content) return null;
    const raw = JSON.parse(stripJsonCodeFence(content)) as ExtractedMemoryIntent & {
      ak_id?: string;
      customer_name?: string;
    };
    const rawTargetName = raw.target_name || raw.customer_name;
    return {
      ...raw,
      target_id: raw.target_id || raw.ak_id,
      target_name: rawTargetName ? masker.unmaskText(rawTargetName) : undefined,
      reason: raw.reason ? masker.unmaskText(raw.reason) : undefined,
    };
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
  pendingAction?: PendingAgentAction;
}

/**
 * 读写统一多轮 Tool Calling Agent 循环（支持最近 8 轮会话上下文 + 7 大读工具 + 3 大写提案确认工具）
 */
export async function runUnifiedAgentTurnWithLlm(
  question: string,
  periodLabel: string,
  evaluations: EntityEvaluation[],
  options?: {
    thresholds?: RuleThresholds;
    memoryRules?: MemoryRuleRow[];
    domain?: DomainProfile;
    sessionHistory?: ChatTurnMessage[];
    maxToolRounds?: number;
    chatCreator?: ChatCompletionCreator;
    privacySettings?: PrivacySettings;
  }
): Promise<ToolAgentAnswerResult | null> {
  if (!options?.chatCreator && !hasValidApiKey()) {
    return null;
  }

  const thresholds = options?.thresholds ?? DEFAULT_RULE_THRESHOLDS;
  const memoryRules = options?.memoryRules ?? [];
  const domain = options?.domain ?? DEFAULT_DOMAIN_PROFILE;
  const maxRounds = options?.maxToolRounds ?? 4;
  const toolTrace: ToolCallTrace[] = [];
  let capturedPendingAction: PendingAgentAction | undefined;
  const masker = createPrivacyMaskerForEvaluations(
    evaluations,
    memoryRules,
    options?.privacySettings
  );

  try {
    const createCompletion: ChatCompletionCreator =
      options?.chatCreator ??
      ((params, reqOpts) => createOpenAiClient(20_000).chat.completions.create(params, reqOpts));

    const historyMsgs: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = (
      options?.sessionHistory || []
    )
      .slice(-12)
      .map((m) => ({
        role: m.role,
        content: masker.maskText(m.content),
      }));

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: "system",
        content:
          `你是「${domain.appTitle}」统一运营治理 Agent（当前周期：${periodLabel}，在册${domain.entityLabel}共 ${evaluations.length} 个）。\n` +
          `业务术语口径：主体=${domain.entityLabel}(${domain.idLabel})，负责人=${domain.ownerLabel}，消耗=${domain.usageLabel}(${domain.usageUnit})，产出=${domain.outcomeLabel}(${domain.outcomeUnit})，漏斗=${domain.submittedLabel}→${domain.failedLabel}/${domain.succeededLabel}→${domain.adoptedLabel}(${domain.adoptionRateLabel})。\n` +
          "规则：\n" +
          "1. 回答任何数据或指代追问时，先调用只读工具核实精确 ID 与数字，绝不编造。\n" +
          "2. 当用户希望新增/删除跨周期记忆或触发巡检时，调用对应的 propose_* 写提案工具，并在回复中清晰列出待确认的操作摘要，提醒用户点击确认或回复「确认」。",
      },
      ...historyMsgs,
      {
        role: "user",
        content: masker.maskText(question),
      },
    ];

    const writeToolNames = new Set([
      "propose_memory_rule",
      "propose_delete_memory",
      "propose_trigger_inspection",
    ]);

    for (let round = 0; round < maxRounds; round++) {
      const resp = await createCompletion({
        model: config.model,
        temperature: 0.2,
        tools: OPS_UNIFIED_TOOLS,
        tool_choice: round === maxRounds - 1 ? "none" : "auto",
        messages,
      });

      const assistantMsg = resp.choices[0]?.message;
      if (!assistantMsg) return null;

      const toolCalls = assistantMsg.tool_calls;
      if (!toolCalls || toolCalls.length === 0) {
        const finalText = assistantMsg.content?.trim();
        return finalText
          ? {
              answer: masker.unmaskText(finalText),
              toolTrace,
              pendingAction: capturedPendingAction,
            }
          : null;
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

        const cleanArgs = masker.unmaskObject(parsedArgs);
        toolTrace.push({ name: tc.function.name, args: cleanArgs });

        let toolResult: Record<string, unknown>;
        if (writeToolNames.has(tc.function.name)) {
          const proposed = buildWriteProposalFromTool(tc.function.name, cleanArgs, {
            periodLabel,
            evaluations,
            thresholds,
            memoryRules,
            domain,
          });
          if (proposed.pendingAction) {
            capturedPendingAction = proposed.pendingAction;
          }
          toolResult = proposed.toolResponse;
        } else {
          toolResult = executeOpsTool(tc.function.name, cleanArgs, {
            periodLabel,
            evaluations,
            thresholds,
            memoryRules,
            domain,
          });
        }

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(masker.maskObject(toolResult)),
        });
      }
    }

    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`⚠️  [LLM] 统一多轮 Tool Calling 调用失败，已自动降级本地引擎：${msg}`);
    return null;
  }
}

/**
 * 基于 OpenAI Tool Calling（按需查库 ReAct 循环，最多 4 轮）回答运营数据问答，
 * 完全领域无关，自动采用当前 DomainProfile 术语；异常时返回 null 交由本地统计引擎降级。
 */
export async function answerOpsQuestionWithLlm(
  question: string,
  periodLabel: string,
  evaluations: EntityEvaluation[],
  options?: {
    thresholds?: RuleThresholds;
    memoryRules?: MemoryRuleRow[];
    domain?: DomainProfile;
    maxToolRounds?: number;
    chatCreator?: ChatCompletionCreator;
    privacySettings?: PrivacySettings;
  }
): Promise<ToolAgentAnswerResult | null> {
  if (!options?.chatCreator && !hasValidApiKey()) {
    return null;
  }

  const thresholds = options?.thresholds ?? DEFAULT_RULE_THRESHOLDS;
  const memoryRules = options?.memoryRules ?? [];
  const domain = options?.domain ?? DEFAULT_DOMAIN_PROFILE;
  const maxRounds = options?.maxToolRounds ?? 4;
  const toolTrace: ToolCallTrace[] = [];
  const masker = createPrivacyMaskerForEvaluations(
    evaluations,
    memoryRules,
    options?.privacySettings
  );

  try {
    const createCompletion: ChatCompletionCreator =
      options?.chatCreator ??
      ((params, reqOpts) => createOpenAiClient(20_000).chat.completions.create(params, reqOpts));

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: "system",
        content:
          `你是「${domain.appTitle}」运营治理 Agent（当前周期：${periodLabel}，在册${domain.entityLabel}共 ${evaluations.length} 个）。\n` +
          `业务术语口径：主体=${domain.entityLabel}(${domain.idLabel})，负责人=${domain.ownerLabel}，消耗=${domain.usageLabel}(${domain.usageUnit})，产出=${domain.outcomeLabel}(${domain.outcomeUnit})，漏斗=${domain.submittedLabel}→${domain.failedLabel}/${domain.succeededLabel}→${domain.adoptedLabel}(${domain.adoptionRateLabel})。\n` +
          "请优先调用工具按需查询精确数据（不要臆测或编造任何未从工具返回的名称与数字），基于工具返回的真实统计结果给出简洁、专业、可执行的中文回答。",
      },
      {
        role: "user",
        content: masker.maskText(question),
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
        return finalText ? { answer: masker.unmaskText(finalText), toolTrace } : null;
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

        const cleanArgs = masker.unmaskObject(parsedArgs);
        toolTrace.push({ name: tc.function.name, args: cleanArgs });
        const toolResult = executeOpsTool(tc.function.name, cleanArgs, {
          periodLabel,
          evaluations,
          thresholds,
          memoryRules,
          domain,
        });

        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(masker.maskObject(toolResult)),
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
 * 调用 OpenAI 兼容格式大模型生成周期健康报告与按负责人分组的沟通话术；
 * 严格使用当前 DomainProfile 行业术语，并在非取消类 API 故障时自动降级本地离线引擎。
 */
export async function generateInspectionReports(
  periodLabel: string,
  evaluations: EntityEvaluation[],
  options?: {
    signal?: AbortSignal;
    thresholds?: RuleThresholds;
    domain?: DomainProfile;
    privacySettings?: PrivacySettings;
    chatCreator?: ChatCompletionCreator;
  }
): Promise<GeneratedReports> {
  const thresholds = options?.thresholds ?? DEFAULT_RULE_THRESHOLDS;
  const domain = options?.domain ?? DEFAULT_DOMAIN_PROFILE;

  if (!options?.chatCreator && !hasValidApiKey()) {
    console.log(
      "ℹ️  [LLM] 未在 .env 中检测到有效 API_KEY，已自动使用本地离线引擎生成演示报告（配置 .env 后将自动调用真实大模型）。"
    );
    return {
      llmMode: "mock",
      model: `${config.model} (offline-demo)`,
      healthReportMarkdown: buildOfflineHealthReport(periodLabel, evaluations, thresholds, domain),
      ownerScriptsMarkdown: buildOfflineOwnerScripts(periodLabel, evaluations, domain),
    };
  }

  const masker = createPrivacyMaskerForEvaluations(evaluations, [], options?.privacySettings);
  const rawPayload = buildLeanInspectionPromptPayload(
    periodLabel,
    evaluations,
    thresholds,
    domain
  );
  const payloadForLlm = masker.maskObject(rawPayload);

  const createCompletion: ChatCompletionCreator =
    options?.chatCreator ??
    ((params, reqOpts) => createOpenAiClient(30_000).chat.completions.create(params, reqOpts));

  const maskNote = masker.isActive() ? "（🛡️ 隐私脱敏保护已启用）" : "（未开启脱敏）";
  console.log(
    `🤖 [LLM] 正在调用大模型 (${config.model}) 生成周期报告与${domain.ownerLabel}沟通话术${maskNote}...`
  );

  try {
    const requestOptions = options?.signal ? { signal: options.signal } : undefined;
    const [reportResp, scriptResp] = await Promise.all([
      createCompletion(
        {
          model: config.model,
          temperature: 0.3,
          messages: [
            {
              role: "system",
              content:
                `你是一名资深的商业化产品运营与成本治理专家。请严格基于提供的 JSON 巡检数据，使用 domain 中定义的行业术语（主体：${domain.entityLabel}，负责人：${domain.ownerLabel}，消耗：${domain.usageLabel}/${domain.usageUnit}，产出：${domain.outcomeLabel}/${domain.outcomeUnit}，漏斗：${domain.submittedLabel}→${domain.failedLabel}/${domain.succeededLabel}→${domain.adoptedLabel}），用清晰的中文 Markdown 撰写《${domain.presetName} 全链路健康度与漏斗巡检周报》。必须包含：1) 核心总览指标；2) 分级明细清单（命中 grace_period 归入「宽限期观察」，命中 intervention_watch 归入「干预复测观察」，不能遗漏 secondary_risk_notes 并发风险）；3) 本期重点治理与 Badcase 排查动作建议。不得编造未出现在数据中的名称或数字，请原样保留输入中的实体名称与负责人代号。`,
            },
            {
              role: "user",
              content: `以下是 ${periodLabel} 周期的巡检统计数据，请生成巡检周报：\n\`\`\`json\n${JSON.stringify(
                payloadForLlm,
                null,
                2
              )}\n\`\`\``,
            },
          ],
        },
        requestOptions
      ),
      createCompletion(
        {
          model: config.model,
          temperature: 0.4,
          messages: [
            {
              role: "system",
              content:
                `你是一名商业化运营负责人。请仅针对数据中的异常${domain.entityLabel}（raw_tier 为「建议关停」「空耗预警」「高失败预警」「低采纳预警」，含处于宽限期观察或干预复测观察中的主体），按 \`owner\`（${domain.ownerLabel}）分组生成《${domain.ownerLabel} 异常排查与挽留沟通话术》。每位${domain.ownerLabel}下方先用表格列出：${domain.entityLabel}名、${domain.idLabel}、核心异常指标、建议动作（命中 memory_rules 必须注明规则类型与原因，存在 secondary_risk_notes 需一并提醒），再给出可直接复制发送的飞书/微信专业沟通话术。请原样保留输入中的实体名称与负责人代号。`,
            },
            {
              role: "user",
              content: `以下是 ${periodLabel} 周期的巡检数据，请按 owner 分组生成沟通话术：\n\`\`\`json\n${JSON.stringify(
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

    const rawHealthReport = reportResp.choices[0]?.message?.content?.trim();
    const rawOwnerScripts = scriptResp.choices[0]?.message?.content?.trim();

    const healthReportMarkdown = rawHealthReport
      ? masker.unmaskText(rawHealthReport)
      : buildOfflineHealthReport(periodLabel, evaluations, thresholds, domain);
    const ownerScriptsMarkdown = rawOwnerScripts
      ? masker.unmaskText(rawOwnerScripts)
      : buildOfflineOwnerScripts(periodLabel, evaluations, domain);

    return {
      llmMode: "live",
      model: config.model,
      healthReportMarkdown,
      ownerScriptsMarkdown,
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
      healthReportMarkdown: buildOfflineHealthReport(periodLabel, evaluations, thresholds, domain),
      ownerScriptsMarkdown: buildOfflineOwnerScripts(periodLabel, evaluations, domain),
    };
  }
}

/**
 * 离线模板引擎 A：领域无关全链路漏斗与资源健康周报（动态跟随 DomainProfile）
 */
export function buildOfflineHealthReport(
  periodLabel: string,
  evaluations: EntityEvaluation[],
  thresholds: RuleThresholds = DEFAULT_RULE_THRESHOLDS,
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE
): string {
  const byTier = (tier: EffectiveTier) =>
    evaluations.filter((e) => e.effective_tier === tier);

  const shutdownList = byTier("建议关停");
  const highFailList = byTier("高失败预警");
  const lowAdoptList = byTier("低采纳预警");
  const warningList = byTier("空耗预警");
  const graceList = byTier("宽限期观察");
  const interventionList = byTier("干预复测观察");
  const potentialList = byTier("潜力观察");
  const healthyList = byTier("健康高产");
  const normalList = byTier("常规平稳");

  const totalUsage = evaluations.reduce((sum, e) => sum + e.latest_usage, 0);
  const totalOutcome = evaluations.reduce((sum, e) => sum + e.latest_outcome, 0);
  const totalSubmitted = evaluations.reduce((sum, e) => sum + e.latest_submitted, 0);
  const totalFailed = evaluations.reduce((sum, e) => sum + e.latest_failed, 0);
  const totalSucceeded = evaluations.reduce((sum, e) => sum + e.latest_succeeded, 0);
  const totalAdopted = evaluations.reduce((sum, e) => sum + e.latest_adopted, 0);
  const overallFailRate =
    totalSubmitted > 0 ? ((totalFailed / totalSubmitted) * 100).toFixed(1) : "0.0";
  const overallAdoptRate =
    totalSucceeded > 0 ? ((totalAdopted / totalSucceeded) * 100).toFixed(1) : "0.0";

  const wastedUsage = [...shutdownList, ...warningList].reduce(
    (sum, e) => sum + e.latest_usage,
    0
  );
  const wasteRatio = totalUsage > 0 ? ((wastedUsage / totalUsage) * 100).toFixed(1) : "0.0";

  const lines: string[] = [
    `# 📊 ${domain.presetName} 全链路漏斗与健康度巡检周报（${periodLabel}）`,
    "",
    "## 1. 本期全链路漏斗与大盘总览",
    `- **巡检${domain.entityLabel}总数**：${evaluations.length} 个`,
    `- **核心转化漏斗**：${domain.submittedLabel} **${fmtNum(totalSubmitted)}** 次 → ${domain.failedLabel} **${fmtNum(totalFailed)}** 次（全局失败率 **${overallFailRate}%**）→ ${domain.succeededLabel} **${fmtNum(totalSucceeded)}** 次 → ${domain.adoptedLabel} **${fmtNum(totalAdopted)}** 次（${domain.adoptionRateLabel} **${overallAdoptRate}%**）`,
    `- **总${domain.usageLabel} / ${domain.outcomeLabel}**：${fmtNum(totalUsage)} ${domain.usageUnit}（约 ${fmtWan(totalUsage)}） / ${fmtNum(totalOutcome)} ${domain.outcomeUnit}（约 ${fmtWan(totalOutcome)}）`,
    `- **高风险空耗（建议关停 + 空耗预警）**：${fmtNum(wastedUsage)} ${domain.usageUnit}，占总消耗的 **${wasteRatio}%**`,
    "",
    `| 健康度分级 | ${domain.entityLabel}数 | 本期${domain.usageLabel} | 治理优先级与方向 |`,
    "| :--- | :---: | :---: | :--- |",
    `| 🔴 建议关停 | ${shutdownList.length} | ${fmtWan(shutdownList.reduce((s, e) => s + e.latest_usage, 0))} | P0 - 止血限流：回收或下调配额 |`,
    `| 💥 高失败预警 | ${highFailList.length} | ${fmtWan(highFailList.reduce((s, e) => s + e.latest_usage, 0))} | P0 - 硬失败流失：优先排查超时/限流/入参日志 |`,
    `| 🔍 低采纳预警 | ${lowAdoptList.length} | ${fmtWan(lowAdoptList.reduce((s, e) => s + e.latest_usage, 0))} | P1 - Badcase 雷达：抽检未${domain.adoptedLabel}样本+回访挽留 |`,
    `| 🟠 空耗预警 | ${warningList.length} | ${fmtWan(warningList.reduce((s, e) => s + e.latest_usage, 0))} | P1 - 48h 内排查异常调用或未上线原因 |`,
    `| 🟣 宽限期观察 | ${graceList.length} | ${fmtWan(graceList.reduce((s, e) => s + e.latest_usage, 0))} | P2 - 跨周期记忆豁免，防误杀跟进上线 |`,
    `| 🩺 干预复测观察 | ${interventionList.length} | ${fmtWan(interventionList.reduce((s, e) => s + e.latest_usage, 0))} | P2 - 已介入排查，持续复测恢复趋势 |`,
    `| 🌟 潜力观察 | ${potentialList.length} | ${fmtWan(potentialList.reduce((s, e) => s + e.latest_usage, 0))} | 增长机会 - 主动运营孵化扩量 |`,
    `| 🟢 健康高产 | ${healthyList.length} | ${fmtWan(healthyList.reduce((s, e) => s + e.latest_usage, 0))} | 核心资产 - 稳定保供 |`,
    `| ⚪ 常规平稳 | ${normalList.length} | ${fmtWan(normalList.reduce((s, e) => s + e.latest_usage, 0))} | 常规监控 |`,
    "",
    "## 2. 重点异常排查与流失治理明细",
    "",
    `### 💥 高失败预警（失败率 ≥${thresholds.highFailureRatePct}%，硬失败劝退流失高危）`,
  ];

  if (highFailList.length === 0) {
    lines.push(`- 本期无失败率异常飙升的${domain.entityLabel}。`);
  } else {
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | 失败/发起 | 失败率(周环比) | 建议排查动作 |`);
    lines.push("| :--- | :--- | :--- | :-: | :-: | :--- |");
    for (const c of highFailList) {
      const delta =
        c.failure_rate_delta !== null
          ? ` (${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%)`
          : "";
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${c.latest_failed}/${c.latest_submitted} | **${c.failure_rate}%**${delta} | ${c.recommended_action} |`
      );
    }
  }

  lines.push(
    "",
    `### 🔍 低采纳预警（${domain.succeededLabel} ≥${thresholds.minSucceededForAdoptionRate} 次但${domain.adoptionRateLabel} <${thresholds.lowAdoptionRatePct}% · Badcase 雷达）`
  );
  if (lowAdoptList.length === 0) {
    lines.push(`- 本期无低${domain.adoptionRateLabel}异常${domain.entityLabel}。`);
  } else {
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | ${domain.adoptedLabel}/${domain.succeededLabel} | ${domain.adoptionRateLabel}(周环比) | 建议排查与挽留动作 |`);
    lines.push("| :--- | :--- | :--- | :-: | :-: | :--- |");
    for (const c of lowAdoptList) {
      const delta =
        c.adoption_rate_delta !== null
          ? ` (${c.adoption_rate_delta >= 0 ? "+" : ""}${c.adoption_rate_delta}%)`
          : "";
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${c.latest_adopted}/${c.latest_succeeded} | **${c.adoption_rate}%**${delta} | ${c.recommended_action} |`
      );
    }
  }

  lines.push(
    "",
    `### 🔴 建议关停（连续 ≥${thresholds.shutdownConsecutivePeriods} 期高耗低产，且无有效豁免）`
  );
  if (shutdownList.length === 0) {
    lines.push(`- 本期无需要立即关停的${domain.entityLabel}。`);
  } else {
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | ${domain.usageLabel} | ${domain.outcomeLabel} | 连续异常期数 | 建议动作 |`);
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :--- |");
    for (const c of shutdownList) {
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${fmtNum(c.latest_usage)} | ${fmtNum(c.latest_outcome)} | ${c.consecutive_anomaly_periods} 周 | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🟠 空耗预警（本期首次触发高耗低产）");
  if (warningList.length === 0) {
    lines.push(`- 本期无新增空耗预警${domain.entityLabel}。`);
  } else {
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | ${domain.usageLabel} | ${domain.outcomeLabel} | 连续异常期数 | 建议动作 |`);
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :--- |");
    for (const c of warningList) {
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${fmtNum(c.latest_usage)} | ${fmtNum(c.latest_outcome)} | ${c.consecutive_anomaly_periods} 周 | ${c.recommended_action} |`
      );
    }
  }

  lines.push("", "### 🟣 宽限期观察（命中跨周期业务记忆，自动移出建议关停）");
  if (graceList.length === 0) {
    lines.push(`- 本期无处于宽限期观察的异常${domain.entityLabel}。`);
  } else {
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | ${domain.usageLabel} | ${domain.outcomeLabel} | 连续异常 | 宽限截止 | ${domain.ownerLabel}备注原因 |`);
    lines.push("| :--- | :--- | :--- | --: | --: | :-: | :-: | :--- |");
    for (const c of graceList) {
      const rule = c.active_memory_rule!;
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${fmtNum(c.latest_usage)} | ${fmtNum(c.latest_outcome)} | ${c.consecutive_anomaly_periods} 周 | ${rule.valid_until} | ${rule.reason} |`
      );
    }
  }

  if (interventionList.length > 0) {
    lines.push("", "### 🩺 干预复测观察（已介入排查/挽留，追踪周环比恢复）");
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | 失败率(周环比) | ${domain.adoptionRateLabel}(周环比) | 观察截止 | 干预备注 |`);
    lines.push("| :--- | :--- | :--- | :-: | :-: | :-: | :--- |");
    for (const c of interventionList) {
      const rule = c.active_memory_rule!;
      const fDelta = c.failure_rate_delta !== null ? ` (${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%)` : "";
      const aDelta = c.adoption_rate_delta !== null ? ` (${c.adoption_rate_delta >= 0 ? "+" : ""}${c.adoption_rate_delta}%)` : "";
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${c.owner} | ${c.failure_rate}%${fDelta} | ${c.adoption_rate}%${aDelta} | ${rule.valid_until} | ${rule.reason} |`
      );
    }
  }

  lines.push("", `### 🌟 潜力观察（低消耗高${domain.outcomeLabel}，高 ROI 标杆）`);
  for (const c of potentialList) {
    lines.push(
      `- **${c.name}**（\`${c.id}\`，${domain.ownerLabel}：${c.owner}）：仅消耗 **${fmtNum(c.latest_usage)}** ${domain.usageUnit}，撬动 **${fmtNum(c.latest_outcome)}** ${domain.outcomeUnit}${domain.outcomeLabel}（${domain.adoptionRateLabel} ${c.adoption_rate}%），建议重点跟进扩量。`
    );
  }

  const customAlertList = evaluations.filter((e) => e.custom_alert_hits.length > 0);
  if (customAlertList.length > 0) {
    lines.push("", `### 🎯 自定义业务预警命中清单（共 ${customAlertList.length} 个）`);
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.ownerLabel} | 命中规则与指标明细 | 建议动作 |`);
    lines.push("| :--- | :--- | :--- | :--- | :--- |");
    for (const c of customAlertList.slice(0, 30)) {
      const hitDesc = c.custom_alert_hits.map((h) => `【${h.name}】${h.summary}`).join("；");
      const hitAct = c.custom_alert_hits.map((h) => h.actionNote).join("；");
      lines.push(`| ${c.name} | \`${c.id}\` | ${c.owner} | ${hitDesc} | ${hitAct} |`);
    }
  }

  lines.push("", `### 🟢 健康高产${domain.entityLabel}汇总`);
  lines.push(
    `- 共 **${healthyList.length}** 个（${healthyList
      .map((c) => `${c.name}[${c.id}]`)
      .join("、")}），合计消耗 ${fmtWan(
      healthyList.reduce((s, e) => s + e.latest_usage, 0)
    )} ${domain.usageUnit}，贡献 ${fmtWan(
      healthyList.reduce((s, e) => s + e.latest_outcome, 0)
    )} ${domain.outcomeUnit}${domain.outcomeLabel}，整体漏斗健康。`
  );

  lines.push(
    "",
    "## 3. 本期运营治理与防流失行动建议",
    `1. **硬失败排障**：优先拉取「高失败预警」${highFailList.length} 个${domain.entityLabel}的调用日志，先区分系统超时/潮汐限流与入参不合规，避免稳定性问题导致直接流失。`,
    `2. **Badcase 抽检与挽留**：针对「低采纳预警」${lowAdoptList.length} 个低${domain.adoptionRateLabel}${domain.entityLabel}，定向抽检未${domain.adoptedLabel}样本定位效果短板，并同步推送最佳实践或补偿额度。`,
    `3. **资源止血**：针对「建议关停」的 ${shutdownList.length} 个主体下发限流/回收通知，预计每周释放 **${fmtWan(
      shutdownList.reduce((s, e) => s + e.latest_usage, 0)
    )}** ${domain.usageUnit}。`,
    `4. **记忆闭环**：对宽限期（${graceList.length} 个）与干预复测（${interventionList.length} 个）主体按截止周期持续追踪恢复指标。`
  );

  return lines.join("\n");
}

/**
 * 离线模板引擎 B：按 owner 分组的异常排查与挽留沟通话术（动态跟随 DomainProfile）
 */
export function buildOfflineOwnerScripts(
  periodLabel: string,
  evaluations: EntityEvaluation[],
  domain: DomainProfile = DEFAULT_DOMAIN_PROFILE
): string {
  const abnormal = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低采纳预警" ||
      e.custom_alert_hits.length > 0
  );

  const lines: string[] = [
    `# 💬 ${domain.ownerLabel} 异常排查与${domain.entityLabel}挽留沟通话术（${periodLabel}）`,
    "",
    `> 共涉及 **${abnormal.length}** 个漏斗/资源异常${domain.entityLabel}（含高失败排查、低${domain.adoptionRateLabel} Badcase 挽留及空耗核实），已按${domain.ownerLabel}自动分组。`,
  ];

  if (abnormal.length === 0) {
    lines.push("", `本期无异常${domain.entityLabel}，无需介入沟通。`);
    return lines.join("\n");
  }

  const byOwner = new Map<string, EntityEvaluation[]>();
  for (const item of abnormal) {
    const list = byOwner.get(item.owner) || [];
    list.push(item);
    byOwner.set(item.owner, list);
  }

  for (const [ownerName, items] of byOwner.entries()) {
    lines.push("", "---", "", `## 👤 ${domain.ownerLabel}：${ownerName}（共 ${items.length} 个需跟进）`, "");
    lines.push(`| ${domain.entityLabel}名 | ${domain.idLabel} | ${domain.usageLabel} / ${domain.outcomeLabel} | 失败率 | ${domain.adoptionRateLabel} | 当前状态 | 建议动作 |`);
    lines.push("| :--- | :--- | :-: | :-: | :-: | :--- | :--- |");

    for (const c of items) {
      lines.push(
        `| ${c.name} | \`${c.id}\` | ${fmtWan(c.latest_usage)} / ${fmtWan(c.latest_outcome)} | ${c.failure_rate}% | ${c.adoption_rate}% | ${c.effective_tier} | ${c.recommended_action} |`
      );
    }

    lines.push("", "**📋 可直接复制的沟通与排查话术：**", "");
    lines.push("```text");
    lines.push(`@${ownerName} 同步一下 ${periodLabel} 周期「${domain.presetName}」健康巡检，您名下有 ${items.length} 个${domain.entityLabel}触发异常预警，辛苦按类型协同跟进：`);
    lines.push("");

    let idx = 1;
    for (const c of items) {
      if (c.effective_tier === "高失败预警") {
        lines.push(
          `${idx}. 【高失败排查】${c.name}（${domain.idLabel}: ${c.id}）：本期${domain.submittedLabel} ${c.latest_submitted} 次，${domain.failedLabel} ${c.latest_failed} 次（失败率 ${c.failure_rate}%），存在硬失败流失风险。建议同步研发核查高峰超时/限流或入参报错日志，并向${domain.entityLabel}同步避坑规范。`
        );
      } else if (c.effective_tier === "低采纳预警") {
        lines.push(
          `${idx}. 【低${domain.adoptionRateLabel} / Badcase 挽留】${c.name}（${domain.idLabel}: ${c.id}）：本期${domain.succeededLabel} ${c.latest_succeeded} 次但仅${domain.adoptedLabel} ${c.latest_adopted} 次（${domain.adoptionRateLabel} ${c.adoption_rate}%），疑似效果不达预期。建议抽检未${domain.adoptedLabel}样本定位 Badcase，并主动回访提供最佳实践或额度补偿防止流失。`
        );
      } else if (c.effective_tier === "建议关停") {
        lines.push(
          `${idx}. 【建议关停】${c.name}（${domain.idLabel}: ${c.id}）：本期消耗 ${fmtNum(c.latest_usage)} ${domain.usageUnit}，${domain.outcomeLabel}仅 ${fmtNum(c.latest_outcome)} ${domain.outcomeUnit}，已连续 ${c.consecutive_anomaly_periods} 期空耗。如无特殊上线计划拟 24 小时后限流/回收配额；如需申请宽限请回复原因及截止周期。`
        );
      } else if (c.effective_tier === "空耗预警") {
        lines.push(
          `${idx}. 【空耗预警】${c.name}（${domain.idLabel}: ${c.id}）：本期首次大额空耗（消耗 ${fmtNum(c.latest_usage)} ${domain.usageUnit}，${domain.outcomeLabel} ${fmtNum(c.latest_outcome)} ${domain.outcomeUnit}），麻烦 48 小时内联系确认是否为异常重试或尚未上线。`
        );
      } else {
        const rule = c.active_memory_rule;
        lines.push(
          `${idx}. 【${c.effective_tier}】${c.name}（${domain.idLabel}: ${c.id}）：系统已记录跨周期备注（${rule?.reason || "已介入跟进"}，有效期至 ${rule?.valid_until || "-"}），本期失败率 ${c.failure_rate}%、${domain.adoptionRateLabel} ${c.adoption_rate}%，烦请同步下最新进展~`
        );
      }
      idx++;
    }

    lines.push("");
    lines.push("如有新排查结论或挽留动作，直接发给巡检助手即可写入跨周期记忆，下期自动复测恢复效果！");
    lines.push("```");
  }

  return lines.join("\n");
}
