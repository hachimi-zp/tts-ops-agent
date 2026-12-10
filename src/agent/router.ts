import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { getDb } from "../db/index.js";
import {
  answerOpsQuestionWithLlm,
  extractRouterIntentWithLlm,
  type ExtractedMemoryIntent,
} from "../llm/client.js";
import type { ToolCallTrace } from "./tools.js";
import { evaluateEntities } from "../rules/healthClassifier.js";
import { getDomainProfile } from "../rules/domainProfileService.js";
import { getRuleThresholds } from "../rules/ruleConfigService.js";
import {
  MemoryService,
  addWeeksToLabel,
  type KnownEntity,
  type MemoryRuleWithStatus,
} from "./memoryService.js";
import type {
  DomainProfile,
  EntityEvaluation,
  MemoryRuleRow,
  RuleThresholds,
  TaskRow,
  UsageRow,
} from "../types.js";

export interface DispatchAck {
  taskId: string;
  taskType: string;
  status: "pending";
  createdAt: string;
  message: string;
}

export interface RouterReply {
  intent: ExtractedMemoryIntent["intent"];
  reply: string;
  taskAck?: DispatchAck;
  savedRule?: MemoryRuleRow;
  rules?: MemoryRuleWithStatus[];
  deletedId?: number;
  purgedCount?: number;
  toolTrace?: ToolCallTrace[];
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 从自然语言文本中按最长优先 + 安全边界匹配任意格式 ID（支持数字、字母、下划线、连字符，不再硬编码 ak_ 前缀）
 */
function findEntityByAnyIdInText(text: string, knownEntities: KnownEntity[]): KnownEntity | undefined {
  const sortedByIdLen = [...knownEntities].sort((a, b) => b.id.length - a.id.length);
  for (const entity of sortedByIdLen) {
    if (!entity.id) continue;
    const re = new RegExp(`(?<![a-zA-Z0-9_-])${escapeRegExp(entity.id)}(?![a-zA-Z0-9_-])`, "i");
    if (re.test(text)) {
      return entity;
    }
  }
  return undefined;
}

function findEntityByNameInText(text: string, knownEntities: KnownEntity[]): KnownEntity | undefined {
  const sortedByLen = [...knownEntities].sort((a, b) => b.name.length - a.name.length);
  return (
    sortedByLen.find((c) => text.includes(c.name)) ||
    sortedByLen.find((c) => {
      const prefix = c.name.slice(0, 3);
      return prefix.length >= 3 && text.includes(prefix);
    })
  );
}

const CN_NUM_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
};

/**
 * Router（轻量路由与自然语言对话层）：
 * 完全领域无关，自动适配任意格式实体 ID 与当前 DomainProfile 术语。
 */
export class OpsRouter extends EventEmitter {
  public readonly memory = new MemoryService();

  /**
   * 创建周期巡检工单并异步派发给 Worker
   */
  public dispatchWeeklyInspection(
    triggerSource: "manual" | "cron" | "chat" | "feishu_callback",
    targetPeriod?: string
  ): DispatchAck {
    const db = getDb();
    const now = new Date();
    const nowIso = now.toISOString();
    const shortRand = crypto.randomBytes(3).toString("hex");
    const taskId = `task_${now
      .toISOString()
      .replace(/[-:T.Z]/g, "")
      .slice(0, 14)}_${shortRand}`;

    const payload = JSON.stringify({
      triggerSource,
      targetPeriod: targetPeriod || null,
    });

    db.prepare(`
      INSERT INTO tasks (id, task_type, payload, status, created_at, updated_at)
      VALUES (?, 'weekly_health_audit', ?, 'pending', ?, ?)
    `).run(taskId, payload, nowIso, nowIso);

    setImmediate(() => {
      this.emit("task:dispatched", taskId);
    });

    return {
      taskId,
      taskType: "weekly_health_audit",
      status: "pending",
      createdAt: nowIso,
      message: `已受理周期巡检请求（来源: ${triggerSource}），工单 ${taskId} 已写入队列并派发至后台 Worker 异步执行。`,
    };
  }

  /**
   * 统一自然语言对话入口：支持宽限/干预记忆录入、记忆查询/删除、触发巡检与 Tool Calling 数据问答
   */
  public async handleUserMessage(userMessage: string): Promise<RouterReply> {
    const text = userMessage.trim();
    const knownEntities = this.memory.listKnownEntities();
    const currentPeriod = this.memory.getLatestPeriod();
    const domain = getDomainProfile();

    const fastCommand = this.parseFastCommand(text);
    let parsed: ExtractedMemoryIntent | null = fastCommand;

    if (!parsed) {
      parsed =
        (await extractRouterIntentWithLlm(text, knownEntities, currentPeriod, domain)) ||
        this.parseNaturalLanguageFallback(text, knownEntities, currentPeriod);
    }

    switch (parsed.intent) {
      case "add_memory": {
        const matched = this.resolveEntity(
          parsed.target_id,
          parsed.target_name,
          knownEntities
        );
        if (!matched) {
          const sample = knownEntities[0];
          const sampleHint = sample
            ? `（如「${sample.name}」或 ${domain.idLabel} \`${sample.id}\`）`
            : "";
          return {
            intent: "unknown",
            reply: `⚠️ 我理解你想记录一条${domain.entityLabel}跨周期规则，但没能匹配到具体名称或 ${domain.idLabel}。请带上准确的${domain.entityLabel}名称或 ${domain.idLabel}${sampleHint}再试一次。`,
          };
        }

        const validUntil =
          parsed.valid_until ||
          addWeeksToLabel(currentPeriod, parsed.grace_weeks ?? 2);
        const reason = parsed.reason?.trim() || text;
        const ruleType = parsed.rule_type || "grace_period";

        const saved = this.memory.addRule({
          target_id: matched.id,
          target_name: matched.name,
          rule_type: ruleType,
          reason,
          valid_until: validUntil,
          created_by: "ops_chat_router",
        });

        const isIntervention = ruleType === "intervention_watch";
        return {
          intent: "add_memory",
          savedRule: saved,
          reply: [
            isIntervention
              ? `🩺 已记录该${domain.entityLabel}的挽留/排查干预记忆（记忆 ID: #${saved.id}），后续巡检将自动追踪恢复效果：`
              : `🧠 已记住该跨周期业务规则（记忆 ID: #${saved.id}），后续巡检将自动生效防误杀：`,
            `   • ${domain.entityLabel}信息：${saved.target_name}（${domain.idLabel}: ${saved.target_id}，${domain.ownerLabel}: ${matched.owner}）`,
            `   • 规则类型：${isIntervention ? "干预复测观察 (intervention_watch)" : "宽限期防误杀 (grace_period)"}`,
            `   • 业务备注：${saved.reason}`,
            `   • 观察截止：${saved.valid_until}（含该周期）`,
            isIntervention
              ? `   • 生效效果：有效期内若仍命中高失败/低${domain.adoptionRateLabel}预警，将归入【干预复测观察】并持续对比周环比恢复变化。`
              : `   • 生效效果：有效期内若触发【建议关停】，将自动移入【宽限期观察】板块，暂缓关停。`,
          ].join("\n"),
        };
      }

      case "list_memory": {
        const rules = this.memory.listRules({ referencePeriod: currentPeriod });
        if (rules.length === 0) {
          return {
            intent: "list_memory",
            rules,
            reply: "📭 当前 `memory_rules` 中暂无生效的跨周期业务记忆。",
          };
        }

        const summaryLines = [
          `🧠 当前共有 ${rules.length} 条记忆规则（对照周期：${currentPeriod}）：`,
          ...rules.map(
            (r) =>
              `   #${r.id} [${r.status_label}] ${r.target_name} (${r.target_id}) | 截止: ${r.valid_until} | 原因: ${r.reason}`
          ),
        ];

        return {
          intent: "list_memory",
          rules,
          reply: summaryLines.join("\n"),
        };
      }

      case "delete_memory": {
        if (!parsed.delete_id) {
          return {
            intent: "unknown",
            reply: "⚠️ 请提供要删除的记忆规则 ID，例如：`memory delete 2`。",
          };
        }
        const ok = this.memory.deleteRule(parsed.delete_id);
        return {
          intent: "delete_memory",
          deletedId: parsed.delete_id,
          reply: ok
            ? `🗑️ 已删除记忆规则 #${parsed.delete_id}，下一次巡检将恢复按标准规则判定。`
            : `⚠️ 未找到 ID 为 #${parsed.delete_id} 的记忆规则，可使用 \`memory list\` 核对。`,
        };
      }

      case "purge_expired_memory": {
        const count = this.memory.purgeExpiredRules(currentPeriod);
        return {
          intent: "purge_expired_memory",
          purgedCount: count,
          reply:
            count > 0
              ? `🧹 已清理 ${count} 条已过期的跨周期记忆规则。`
              : `✨ 当前没有已过期的记忆规则需要清理（对照周期：${currentPeriod}）。`,
        };
      }

      case "trigger_inspection": {
        const ack = this.dispatchWeeklyInspection("chat");
        return {
          intent: "trigger_inspection",
          taskAck: ack,
          reply: `📨 ${ack.message}`,
        };
      }

      case "query_analytics": {
        const qa = await this.answerAnalyticsQuestion(text);
        return {
          intent: "query_analytics",
          reply: qa.reply,
          toolTrace: qa.toolTrace,
        };
      }

      default:
        return {
          intent: "unknown",
          reply: [
            `🤖 我是「${domain.appTitle}」助手，你可以这样对我说：`,
            `  1. 漏斗与 Badcase 排查：「哪些${domain.entityLabel}${domain.adoptionRateLabel}低或失败率高？」/「查一下某${domain.entityLabel}的漏斗数据」`,
            `  2. 资源与${domain.ownerLabel}统计：「本期哪个${domain.ownerLabel}名下空耗最严重？」/「哪些${domain.entityLabel}建议关停？」/「有哪些潜力${domain.entityLabel}？」`,
            `  3. 录入宽限/干预复测记忆：「给某${domain.entityLabel}(或ID)2周宽限期」或「已对某${domain.entityLabel}排查Badcase并发送教程，观察2周」`,
            "  4. 查看/管理记忆：`memory list`、`memory delete <ID>`、`memory clean`",
            "  5. 立即触发巡检：`inspect` 或「帮我跑一次本期巡检」",
          ].join("\n"),
        };
    }
  }

  private parseFastCommand(text: string): ExtractedMemoryIntent | null {
    const lower = text.toLowerCase();
    if (lower === "memory list" || lower === "mem list" || lower === "memory ls") {
      return { intent: "list_memory" };
    }
    if (lower === "memory clean" || lower === "memory purge") {
      return { intent: "purge_expired_memory" };
    }
    const delMatch = lower.match(/^memory\s+(?:delete|del|rm|remove)\s+#?(\d+)$/);
    if (delMatch) {
      return { intent: "delete_memory", delete_id: Number(delMatch[1]) };
    }
    if (lower === "inspect" || lower === "run inspect") {
      return { intent: "trigger_inspection" };
    }
    return null;
  }

  /**
   * 本地中文自然语言解析器（支持任意格式 ID 与通用行业关键词）
   */
  private parseNaturalLanguageFallback(
    text: string,
    knownEntities: KnownEntity[],
    currentPeriod: string
  ): ExtractedMemoryIntent {
    // 1. 删除记忆
    const delMatch = text.match(/(?:删除|移除|取消).*?(?:记忆|规则|豁免).*?#?(\d+)/);
    if (delMatch) {
      return { intent: "delete_memory", delete_id: Number(delMatch[1]) };
    }

    // 2. 清理过期记忆
    if (/(清理|清除|删除).*(过期)/.test(text)) {
      return { intent: "purge_expired_memory" };
    }

    // 3. 查看记忆
    if (/(查看|列出|显示|核对|有哪些).*(记忆|豁免|宽限)/.test(text)) {
      return { intent: "list_memory" };
    }

    // 4. 录入宽限期 / 豁免规则 或 干预复测观察规则
    if (
      /(宽限|豁免|暂缓|别关停|不要关停|先别关|放过|延后|干预观察|复测观察)/.test(text) ||
      /(已.{0,16}(?:排查|回访|补偿|发送|修复|处理|跟进)|(?:排查|回访|补偿|教程|修复).{0,16}(?:观察|复测))/.test(
        text
      )
    ) {
      const isIntervention =
        /(排查|回访|补偿|教程|修复|干预|复测|badcase|下载率|采纳率|确认率|失败率)/i.test(text) &&
        !/(别关停|不要关停|宽限)/.test(text);

      // 动态匹配任意格式 ID（数字/字母/连字符/下划线）或实体名
      const matchedEntity =
        findEntityByAnyIdInText(text, knownEntities) ||
        findEntityByNameInText(text, knownEntities);

      let validUntil: string | undefined;
      let graceWeeks = 2;

      const explicitWeek = text.match(/\b(\d{4}-W\d{2})\b/);
      const explicitDate = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
      if (explicitWeek) {
        validUntil = explicitWeek[1];
      } else if (explicitDate) {
        validUntil = explicitDate[1];
      } else {
        const weekNumMatch = text.match(/(\d+|[一二两三四五六七八])\s*(?:个)?周/);
        const dayNumMatch = text.match(/(\d+)\s*天/);
        if (weekNumMatch) {
          const raw = weekNumMatch[1];
          graceWeeks = CN_NUM_MAP[raw] ?? (Number(raw) || 2);
        } else if (dayNumMatch) {
          graceWeeks = Math.max(1, Math.ceil(Number(dayNumMatch[1]) / 7));
        }
        validUntil = addWeeksToLabel(currentPeriod, graceWeeks);
      }

      const reason = this.extractCleanReason(text, matchedEntity?.name, matchedEntity?.id);

      return {
        intent: "add_memory",
        rule_type: isIntervention ? "intervention_watch" : "grace_period",
        target_id: matchedEntity?.id,
        target_name: matchedEntity?.name,
        reason,
        grace_weeks: graceWeeks,
        valid_until: validUntil,
      };
    }

    // 5. 触发巡检
    if (/(巡检|周报|健康度检查|跑一次)/.test(text) && !/(哪个|哪些|多少|谁|最严重|情况|怎么)/.test(text)) {
      return { intent: "trigger_inspection" };
    }

    // 6. 运营数据问答
    if (
      /(哪个|哪些|谁|多少|最严重|排名|排行|汇总|总消耗|潜力|健康|关停|空耗|预警|失败|下载|采纳|确认|导出|流失|badcase|case|查询|查一下|情况|数据|负责人|客户经理|CSM|csm|BD|bd|owner)/i.test(
        text
      ) ||
      Boolean(findEntityByAnyIdInText(text, knownEntities)) ||
      knownEntities.some((c) => text.includes(c.name))
    ) {
      return { intent: "query_analytics" };
    }

    return { intent: "unknown" };
  }

  /**
   * 本地/大模型数据问答引擎（在线优先走 Tool Calling 按需查库，离线自动降级本地统计引擎）
   */
  private async answerAnalyticsQuestion(
    question: string
  ): Promise<{ reply: string; toolTrace?: ToolCallTrace[] }> {
    const db = getDb();
    const usageRows = db
      .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
      .all() as unknown as UsageRow[];
    const memoryRules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as unknown as MemoryRuleRow[];

    const thresholds = getRuleThresholds();
    const domain = getDomainProfile();
    const { periodLabel, evaluations } = evaluateEntities(
      usageRows,
      memoryRules,
      undefined,
      thresholds,
      domain
    );

    const llmResult = await answerOpsQuestionWithLlm(question, periodLabel, evaluations, {
      thresholds,
      memoryRules,
      domain,
    });
    if (llmResult) {
      return { reply: llmResult.answer, toolTrace: llmResult.toolTrace };
    }

    return {
      reply: this.answerAnalyticsOffline(question, periodLabel, evaluations, thresholds, domain),
    };
  }

  private answerAnalyticsOffline(
    question: string,
    periodLabel: string,
    evaluations: EntityEvaluation[],
    thresholds: RuleThresholds,
    domain: DomainProfile
  ): string {
    const fmt = (n: number) => n.toLocaleString("zh-CN");

    // 1. 查询特定主体详情（支持任意格式 ID 与名称）
    const knownForMatch: KnownEntity[] = evaluations.map((e) => ({
      id: e.id,
      name: e.name,
      owner: e.owner,
    }));
    const idMatch = findEntityByAnyIdInText(question, knownForMatch);
    const specificEntity =
      (idMatch && evaluations.find((e) => e.id === idMatch.id)) ||
      [...evaluations]
        .sort((a, b) => b.name.length - a.name.length)
        .find((e) => question.includes(e.name));

    if (specificEntity) {
      const historyText = specificEntity.history
        .map((h) => {
          const fRate = h.submitted > 0 ? `${((h.failed / h.submitted) * 100).toFixed(1)}%` : "-";
          const aRate = h.succeeded > 0 ? `${((h.adopted / h.succeeded) * 100).toFixed(1)}%` : "-";
          return `${h.period}: ${domain.usageLabel} ${fmt(h.usage)} | 失败率 ${fRate} (${h.failed}/${h.submitted}) | ${domain.adoptionRateLabel} ${aRate} (${h.adopted}/${h.succeeded}) | ${domain.outcomeLabel} ${fmt(h.outcome)}`;
        })
        .join("\n   • ");
      const memNote =
        specificEntity.active_memory_rules.length > 0
          ? `\n🧠 命中跨周期记忆：${specificEntity.active_memory_rules
              .map((r) => `[${r.rule_type} 至 ${r.valid_until}] ${r.reason}`)
              .join("；")}`
          : "";
      const riskNote =
        specificEntity.risk_tags.length > 0
          ? `\n• 风险标签：${specificEntity.risk_tags.join(" / ")}`
          : "";
      return [
        `🔎 ${domain.entityLabel}「${specificEntity.name}」（${domain.idLabel}: ${specificEntity.id} | ${domain.ownerLabel}：${specificEntity.owner}）最新诊断：`,
        `• 当前有效分级：【${specificEntity.effective_tier}】（流失信号：${specificEntity.churn_risk_signal}）${riskNote}`,
        `• 本期漏斗（${periodLabel}）：${domain.submittedLabel} ${specificEntity.latest_submitted} 次 → ${domain.failedLabel} ${specificEntity.latest_failed} 次（**${specificEntity.failure_rate}%**）→ ${domain.succeededLabel} ${specificEntity.latest_succeeded} 次 → ${domain.adoptedLabel} ${specificEntity.latest_adopted} 次（**${specificEntity.adoption_rate}%**）`,
        `• 资源与产出：${domain.usageLabel} ${fmt(specificEntity.latest_usage)} ${domain.usageUnit} | ${domain.outcomeLabel} ${fmt(specificEntity.latest_outcome)} ${domain.outcomeUnit}`,
        `• 建议动作：${specificEntity.recommended_action}${memNote}`,
        `• 近 4 期漏斗走势：\n   • ${historyText}`,
      ].join("\n");
    }

    // 1.5 查询失败率高 / 低采纳(未下载 Badcase) / 流失排查
    if (/(失败|未下载|没下载|下载率|未采纳|没采纳|采纳率|确认率|导出|badcase|case|流失)/i.test(question)) {
      const highFail = evaluations.filter(
        (e) =>
          e.raw_tier === "高失败预警" ||
          e.risk_tags.includes("硬失败预警") ||
          (e.latest_submitted >= thresholds.minSubmittedForFailureRate &&
            e.failure_rate >= thresholds.highFailureRatePct)
      );
      const lowAdopt = evaluations.filter(
        (e) =>
          e.raw_tier === "低采纳预警" ||
          e.risk_tags.includes("低采纳Badcase") ||
          (e.latest_succeeded >= thresholds.minSucceededForAdoptionRate &&
            e.adoption_rate < thresholds.lowAdoptionRatePct)
      );
      const lines = [`🔍 **${periodLabel} 周期${domain.entityLabel}流失与 Badcase 漏斗排查**：`];
      lines.push(
        `\n💥 **硬失败流失高危（失败率 ≥${thresholds.highFailureRatePct}%，共 ${highFail.length} 个）**：`
      );
      if (highFail.length === 0) {
        lines.push(`• 暂无高失败预警${domain.entityLabel}`);
      } else {
        for (const c of highFail) {
          const delta = c.failure_rate_delta !== null ? `，周环比 ${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%` : "";
          lines.push(
            `• **${c.name}**（${c.id} | ${domain.ownerLabel}: ${c.owner} | ${c.effective_tier}）：失败率 **${c.failure_rate}%**（${c.latest_failed}/${c.latest_submitted}${delta}）`
          );
        }
      }
      lines.push(
        `\n🔍 **低${domain.adoptionRateLabel} / Badcase 排查池（${domain.adoptionRateLabel} <${thresholds.lowAdoptionRatePct}%，共 ${lowAdopt.length} 个）**：`
      );
      if (lowAdopt.length === 0) {
        lines.push(`• 暂无低${domain.adoptionRateLabel}预警${domain.entityLabel}`);
      } else {
        for (const c of lowAdopt) {
          const delta = c.adoption_rate_delta !== null ? `，周环比 ${c.adoption_rate_delta >= 0 ? "+" : ""}${c.adoption_rate_delta}%` : "";
          lines.push(
            `• **${c.name}**（${c.id} | ${domain.ownerLabel}: ${c.owner} | ${c.effective_tier}）：${domain.succeededLabel} ${c.latest_succeeded} 次仅${domain.adoptedLabel} ${c.latest_adopted} 次（${domain.adoptionRateLabel} **${c.adoption_rate}%**${delta}）`
          );
        }
      }
      lines.push(
        `\n💡 运营动作建议：对高失败主体优先拉日志区分「系统超时/限流 vs 入参不合规」；对低${domain.adoptionRateLabel}主体抽检未${domain.adoptedLabel}样本定位 Badcase，回访后可直接对我说「已对某${domain.entityLabel}排查Badcase并发送新版教程，观察2周」自动追踪下期恢复率。`
      );
      return lines.join("\n");
    }

    // 2. 询问哪个负责人/BD/CSM 空耗最严重
    if (/(BD|bd|负责人|CSM|csm|客户经理|owner)/.test(question) && /(空耗|异常|严重|排名|排行|关停|最多)/.test(question)) {
      const abnormal = evaluations.filter(
        (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
      );
      const ownerMap = new Map<
        string,
        { totalWasted: number; activeWasted: number; items: typeof abnormal }
      >();
      for (const item of abnormal) {
        const entry = ownerMap.get(item.owner) || {
          totalWasted: 0,
          activeWasted: 0,
          items: [],
        };
        entry.totalWasted += item.latest_usage;
        if (item.effective_tier !== "宽限期观察") {
          entry.activeWasted += item.latest_usage;
        }
        entry.items.push(item);
        ownerMap.set(item.owner, entry);
      }

      const ranked = Array.from(ownerMap.entries()).sort(
        (a, b) => b[1].totalWasted - a[1].totalWasted
      );

      if (ranked.length === 0) {
        return `✅ ${periodLabel} 周期暂无异常空耗${domain.entityLabel}，各位${domain.ownerLabel}名下资源均健康。`;
      }

      const [topOwner, topStat] = ranked[0];
      const detailLines = ranked.map(([owner, stat], idx) => {
        const names = stat.items
          .map(
            (i) =>
              `${i.name}[${i.effective_tier}，消耗 ${(i.latest_usage / 10_000).toFixed(0)}万]`
          )
          .join("、");
        return `${idx + 1}. **${owner}**：异常空耗合计 ${(stat.totalWasted / 10_000).toFixed(
          1
        )} 万 ${domain.usageUnit}（共 ${stat.items.length} 个：${names}）`;
      });

      return [
        `📊 **${periodLabel} 周期${domain.ownerLabel}空耗排行分析**：`,
        `本期空耗最严重的${domain.ownerLabel}是 **${topOwner}**，名下高耗低产${domain.entityLabel}合计消耗 **${fmt(
          topStat.totalWasted
        )}** ${domain.usageUnit}（其中未豁免空耗 ${fmt(topStat.activeWasted)} ${domain.usageUnit}）。`,
        "",
        `完整异常${domain.ownerLabel}排行：`,
        ...detailLines,
      ].join("\n");
    }

    // 3. 询问潜力观察主体
    if (/潜力/.test(question)) {
      const list = evaluations.filter((e) => e.effective_tier === "潜力观察");
      return [
        `🌟 ${periodLabel} 周期共有 **${list.length}** 个【潜力观察】高杠杆${domain.entityLabel}：`,
        ...list.map(
          (c) =>
            `• ${c.name}（${c.id} | ${domain.ownerLabel}: ${c.owner}）：消耗仅 ${fmt(
              c.latest_usage
            )} ${domain.usageUnit}，${domain.outcomeLabel}高达 ${fmt(c.latest_outcome)} ${domain.outcomeUnit}`
        ),
      ].join("\n");
    }

    // 4. 询问建议关停 / 空耗预警 / 宽限期 / 异常主体
    if (/(关停|空耗|预警|异常)/.test(question)) {
      const shutdown = evaluations.filter((e) => e.effective_tier === "建议关停");
      const highFail = evaluations.filter((e) => e.effective_tier === "高失败预警");
      const lowAdopt = evaluations.filter((e) => e.effective_tier === "低采纳预警");
      const warning = evaluations.filter((e) => e.effective_tier === "空耗预警");
      const grace = evaluations.filter((e) => e.effective_tier === "宽限期观察");
      const intervention = evaluations.filter((e) => e.effective_tier === "干预复测观察");
      return [
        `🚨 ${periodLabel} 周期异常${domain.entityLabel}治理概览：`,
        `• 💥 高失败预警（${highFail.length} 个）：${
          highFail.map((c) => `${c.name}(${c.id}, ${c.failure_rate}%)`).join("、") || "无"
        }`,
        `• 🔍 低${domain.adoptionRateLabel}/Badcase预警（${lowAdopt.length} 个）：${
          lowAdopt.map((c) => `${c.name}(${c.id}, ${domain.adoptionRateLabel}${c.adoption_rate}%)`).join("、") || "无"
        }`,
        `• 🔴 建议关停（${shutdown.length} 个）：${
          shutdown.map((c) => `${c.name}(${c.id})`).join("、") || "无"
        }`,
        `• 🟠 空耗预警（${warning.length} 个）：${
          warning.map((c) => `${c.name}(${c.id})`).join("、") || "无"
        }`,
        `• 🩺 干预复测观察（${intervention.length} 个）：${
          intervention
            .map(
              (c) =>
                `${c.name}(${c.id}，观察至 ${c.active_memory_rule?.valid_until})`
            )
            .join("、") || "无"
        }`,
        `• 🟣 宽限期观察（${grace.length} 个，已自动防误杀）：${
          grace
            .map(
              (c) =>
                `${c.name}(${c.id}，宽限至 ${c.active_memory_rule?.valid_until})`
            )
            .join("、") || "无"
        }`,
      ].join("\n");
    }

    // 5. 默认大盘概览回答
    const totalUsage = evaluations.reduce((s, e) => s + e.latest_usage, 0);
    const totalOutcome = evaluations.reduce((s, e) => s + e.latest_outcome, 0);
    const shutdownCnt = evaluations.filter((e) => e.effective_tier === "建议关停").length;
    const warningCnt = evaluations.filter((e) => e.effective_tier === "空耗预警").length;
    const graceCnt = evaluations.filter((e) => e.effective_tier === "宽限期观察").length;
    return [
      `📊 ${periodLabel} 周期大盘概览（共 ${evaluations.length} 个${domain.entityLabel}）：`,
      `• 本期总${domain.usageLabel}：${fmt(totalUsage)} ${domain.usageUnit} | 总${domain.outcomeLabel}：${fmt(totalOutcome)} ${domain.outcomeUnit}`,
      `• 风险状态：🔴 建议关停 ${shutdownCnt} 个、🟠 空耗预警 ${warningCnt} 个、🟣 宽限期观察 ${graceCnt} 个`,
      `💡 你可以继续问我：“本期哪个${domain.ownerLabel}名下空耗最严重？”或直接输入宽限规则（如给某${domain.entityLabel}或ID 2周宽限期）。`,
    ].join("\n");
  }

  private extractCleanReason(text: string, entityName?: string, entityId?: string): string {
    let cleaned = text.trim();
    if (entityName) {
      const safeName = escapeRegExp(entityName);
      cleaned = cleaned.replace(new RegExp(`(?:客户|租户)?${safeName}的?`, "g"), "").trim();
    }
    if (entityId) {
      const safeId = escapeRegExp(entityId);
      cleaned = cleaned
        .replace(new RegExp(`(?:客户|租户|ID|id)?\\s*${safeId}的?`, "gi"), "")
        .trim();
    }
    cleaned = cleaned.replace(/^[，,：:\s]+/, "").trim();
    return cleaned.length > 0 ? cleaned : text.trim();
  }

  private resolveEntity(
    targetId: string | undefined,
    targetName: string | undefined,
    knownEntities: KnownEntity[]
  ): KnownEntity | undefined {
    if (targetId) {
      const byId = knownEntities.find(
        (c) => c.id.toLowerCase() === targetId.toLowerCase()
      );
      if (byId) return byId;
    }
    if (targetName) {
      const byExact = knownEntities.find((c) => c.name === targetName);
      if (byExact) return byExact;
      const sortedByLen = [...knownEntities].sort((a, b) => b.name.length - a.name.length);
      const byFuzzy = sortedByLen.find(
        (c) => c.name.includes(targetName) || targetName.includes(c.name)
      );
      if (byFuzzy) return byFuzzy;
    }
    return undefined;
  }

  public getTask(taskId: string): TaskRow | null {
    const db = getDb();
    const row = db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as unknown as TaskRow | undefined;
    return row || null;
  }

  public listRecentTasks(limit = 10): TaskRow[] {
    const db = getDb();
    return db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?")
      .all(limit) as unknown as TaskRow[];
  }
}
