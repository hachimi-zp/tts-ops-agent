import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { getDb } from "../db/index.js";
import {
  answerOpsQuestionWithLlm,
  extractRouterIntentWithLlm,
  type ExtractedMemoryIntent,
} from "../llm/client.js";
import type { ToolCallTrace } from "./tools.js";
import { evaluateCustomers } from "../rules/healthClassifier.js";
import { getRuleThresholds } from "../rules/ruleConfigService.js";
import {
  MemoryService,
  addWeeksToLabel,
  type MemoryRuleWithStatus,
} from "./memoryService.js";
import type { MemoryRuleRow, TaskRow, UsageRow } from "../types.js";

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
 * 职责严格解耦：
 * 1. 快速受理巡检请求，写入 SQLite `tasks` 表并异步派发 Worker，绝不阻塞主对话；
 * 2. 理解运营人员的自然语言指令，自动提取客户宽限期/豁免规则并写入 `memory_rules` 表；
 * 3. 支持查看、删除、清理跨周记忆规则（如 `memory list`、`memory delete <id>`）。
 */
export class OpsRouter extends EventEmitter {
  public readonly memory = new MemoryService();

  /**
   * 创建周度巡检工单并异步派发给 Worker
   */
  public dispatchWeeklyInspection(
    triggerSource: "manual" | "cron" | "chat" | "feishu_callback",
    targetWeek?: string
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
      targetWeek: targetWeek || null,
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
      message: `已受理周度巡检请求（来源: ${triggerSource}），工单 ${taskId} 已写入队列并派发至后台 Worker 异步执行。`,
    };
  }

  /**
   * 统一自然语言对话入口：支持宽限记忆录入、记忆查询/删除、触发巡检
   */
  public async handleUserMessage(userMessage: string): Promise<RouterReply> {
    const text = userMessage.trim();
    const knownCustomers = this.memory.listKnownCustomers();
    const currentWeek = this.memory.getLatestWeek();

    // 优先尝试快捷指令直达，避免无谓的 LLM 延迟
    const fastCommand = this.parseFastCommand(text);
    let parsed: ExtractedMemoryIntent | null = fastCommand;

    if (!parsed) {
      // 优先使用大模型结构化提取；未配置 API_KEY 时无缝降级至本地中文规则解析器
      parsed =
        (await extractRouterIntentWithLlm(text, knownCustomers, currentWeek)) ||
        this.parseNaturalLanguageFallback(text, knownCustomers, currentWeek);
    }

    switch (parsed.intent) {
      case "add_memory": {
        const matched = this.resolveCustomer(
          parsed.ak_id,
          parsed.customer_name,
          knownCustomers
        );
        if (!matched) {
          return {
            intent: "unknown",
            reply:
              "⚠️ 我理解你想记录一条客户宽限规则，但没能匹配到具体客户名或 AK。请带上准确的客户名（如「灰犀牛批量搬运社」）或 AK（如 `ak_009`）再试一次。",
          };
        }

        const validUntil =
          parsed.valid_until ||
          addWeeksToLabel(currentWeek, parsed.grace_weeks ?? 2);
        const reason = parsed.reason?.trim() || text;
        const ruleType = parsed.rule_type || "grace_period";

        const saved = this.memory.addRule({
          ak_id: matched.ak_id,
          customer_name: matched.customer_name,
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
              ? `🩺 已记录该客户的挽留/排查干预记忆（记忆 ID: #${saved.id}），后续巡检将自动追踪恢复效果：`
              : `🧠 已记住该跨周业务规则（记忆 ID: #${saved.id}），后续巡检将自动生效防误杀：`,
            `   • 客户信息：${saved.customer_name}（AK: ${saved.ak_id}，对接 BD: ${matched.bd_name}）`,
            `   • 规则类型：${isIntervention ? "干预复测观察 (intervention_watch)" : "宽限期防误杀 (grace_period)"}`,
            `   • 业务备注：${saved.reason}`,
            `   • 观察截止：${saved.valid_until}（含该周次）`,
            isIntervention
              ? `   • 生效效果：有效期内若仍命中高失败/低下载预警，将归入【干预复测观察】并持续对比周环比下载率/失败率变化。`
              : `   • 生效效果：有效期内若触发【建议关停】，将自动移入【宽限期观察】板块，暂缓关停。`,
          ].join("\n"),
        };
      }

      case "list_memory": {
        const rules = this.memory.listRules({ referenceWeek: currentWeek });
        if (rules.length === 0) {
          return {
            intent: "list_memory",
            rules,
            reply: "📭 当前 `memory_rules` 中暂无生效的跨周业务记忆。",
          };
        }

        const summaryLines = [
          `🧠 当前共有 ${rules.length} 条记忆规则（对照周次：${currentWeek}）：`,
          ...rules.map(
            (r) =>
              `   #${r.id} [${r.status_label}] ${r.customer_name} (${r.ak_id}) | 截止: ${r.valid_until} | 原因: ${r.reason}`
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
        const count = this.memory.purgeExpiredRules(currentWeek);
        return {
          intent: "purge_expired_memory",
          purgedCount: count,
          reply:
            count > 0
              ? `🧹 已清理 ${count} 条已过期的跨周记忆规则。`
              : `✨ 当前没有已过期的记忆规则需要清理（对照周次：${currentWeek}）。`,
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
            "🤖 我是 AI API 漏斗监测与算力治理助手，你可以这样对我说：",
            "  1. 漏斗与 Badcase 排查：「哪些客户生成了没下载或失败率高？」/「查一下麦田知识科普馆的漏斗数据」",
            "  2. 算力与 BD 统计：「本周哪个BD名下空耗最严重？」/「哪些客户建议关停？」/「有哪些潜力客户？」",
            "  3. 录入宽限/干预复测记忆：「灰犀牛批量搬运社给2周宽限期」或「已对麦田知识科普馆排查Badcase并发送新版教程，观察2周」",
            "  4. 查看/管理记忆：`memory list`、`memory delete <ID>`、`memory clean`",
            "  5. 立即触发巡检：`inspect` 或「帮我跑一次本周巡检」",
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
   * 本地中文自然语言解析器（离线或无 API_KEY 时精准提取意图与实体）
   */
  private parseNaturalLanguageFallback(
    text: string,
    knownCustomers: Array<{ ak_id: string; customer_name: string; bd_name: string }>,
    currentWeek: string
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
        /(排查|回访|补偿|教程|修复|干预|复测|badcase|下载率|失败率)/i.test(text) &&
        !/(别关停|不要关停|宽限)/.test(text);
      // 匹配 AK 或客户名
      const akMatch = text.match(/\bak_\d+\b/i);
      let matchedCustomer = akMatch
        ? knownCustomers.find((c) => c.ak_id.toLowerCase() === akMatch[0].toLowerCase())
        : undefined;

      if (!matchedCustomer) {
        const sortedByLen = [...knownCustomers].sort(
          (a, b) => b.customer_name.length - a.customer_name.length
        );
        matchedCustomer =
          sortedByLen.find((c) => text.includes(c.customer_name)) ||
          sortedByLen.find((c) => {
            const prefix = c.customer_name.slice(0, 3);
            return prefix.length >= 3 && text.includes(prefix);
          });
      }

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
        validUntil = addWeeksToLabel(currentWeek, graceWeeks);
      }

      const reason = this.extractCleanReason(text, matchedCustomer?.customer_name);

      return {
        intent: "add_memory",
        rule_type: isIntervention ? "intervention_watch" : "grace_period",
        ak_id: matchedCustomer?.ak_id,
        customer_name: matchedCustomer?.customer_name,
        reason,
        grace_weeks: graceWeeks,
        valid_until: validUntil,
      };
    }

    // 5. 触发巡检
    if (/(巡检|周报|健康度检查|跑一次)/.test(text) && !/(哪个|哪些|多少|谁|最严重|情况|怎么)/.test(text)) {
      return { intent: "trigger_inspection" };
    }

    // 6. 运营数据问答（BD 空耗排行、失败率、生成未下载/Badcase、流失风险、指定客户查询、总览）
    if (
      /(哪个|哪些|谁|多少|最严重|排名|排行|汇总|总消耗|潜力|健康|关停|空耗|预警|失败|下载|导出|流失|badcase|case|查询|查一下|情况|数据|BD|bd)/i.test(
        text
      ) ||
      knownCustomers.some((c) => text.includes(c.customer_name) || text.toLowerCase().includes(c.ak_id))
    ) {
      return { intent: "query_analytics" };
    }

    return { intent: "unknown" };
  }

  /**
   * 本地/大模型数据问答引擎：回答运营日常关于 BD 空耗排行、客户分级、单客户详情等问题
   */
  private async answerAnalyticsQuestion(
    question: string
  ): Promise<{ reply: string; toolTrace?: ToolCallTrace[] }> {
    const db = getDb();
    const usageRows = db
      .prepare("SELECT * FROM api_usage_weekly ORDER BY ak_id ASC, week_label ASC")
      .all() as unknown as UsageRow[];
    const memoryRules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as unknown as MemoryRuleRow[];

    const thresholds = getRuleThresholds();
    const { weekLabel, evaluations } = evaluateCustomers(
      usageRows,
      memoryRules,
      undefined,
      thresholds
    );

    const llmResult = await answerOpsQuestionWithLlm(question, weekLabel, evaluations, {
      thresholds,
      memoryRules,
    });
    if (llmResult) {
      return { reply: llmResult.answer, toolTrace: llmResult.toolTrace };
    }

    return { reply: this.answerAnalyticsOffline(question, weekLabel, evaluations, thresholds) };
  }

  private answerAnalyticsOffline(
    question: string,
    weekLabel: string,
    evaluations: ReturnType<typeof evaluateCustomers>["evaluations"],
    thresholds: ReturnType<typeof getRuleThresholds>
  ): string {

    const fmt = (n: number) => n.toLocaleString("zh-CN");

    // 1. 查询特定客户详情
    const specificCustomer = evaluations.find(
      (e) =>
        question.includes(e.customer_name) ||
        question.toLowerCase().includes(e.ak_id.toLowerCase())
    );
    if (specificCustomer) {
      const historyText = specificCustomer.history
        .map((h) => {
          const fRate = h.tasks_submitted > 0 ? `${((h.tasks_failed / h.tasks_submitted) * 100).toFixed(1)}%` : "-";
          const dRate = h.tasks_succeeded > 0 ? `${((h.tasks_downloaded / h.tasks_succeeded) * 100).toFixed(1)}%` : "-";
          return `${h.week_label}: 消耗 ${fmt(h.chars_used)} | 失败率 ${fRate} (${h.tasks_failed}/${h.tasks_submitted}) | 下载率 ${dRate} (${h.tasks_downloaded}/${h.tasks_succeeded}) | 分发 ${fmt(h.video_views)}`;
        })
        .join("\n   • ");
      const memNote =
        specificCustomer.active_memory_rules.length > 0
          ? `\n🧠 命中跨周记忆：${specificCustomer.active_memory_rules
              .map((r) => `[${r.rule_type} 至 ${r.valid_until}] ${r.reason}`)
              .join("；")}`
          : "";
      const riskNote =
        specificCustomer.risk_tags.length > 0
          ? `\n• 风险标签：${specificCustomer.risk_tags.join(" / ")}`
          : "";
      return [
        `🔎 客户「${specificCustomer.customer_name}」（${specificCustomer.ak_id} | BD：${specificCustomer.bd_name}）最新诊断：`,
        `• 当前有效分级：【${specificCustomer.effective_tier}】（流失信号：${specificCustomer.churn_risk_signal}）${riskNote}`,
        `• 本周漏斗（${weekLabel}）：发起 ${specificCustomer.latest_tasks_submitted} 次 → 失败 ${specificCustomer.latest_tasks_failed} 次（**${specificCustomer.failure_rate}%**）→ 成功 ${specificCustomer.latest_tasks_succeeded} 次 → 下载 ${specificCustomer.latest_tasks_downloaded} 次（**${specificCustomer.download_rate}%**）`,
        `• 算力与分发：消耗 ${fmt(specificCustomer.latest_chars_used)} | 分发 ${fmt(specificCustomer.latest_video_views)} 次`,
        `• 建议动作：${specificCustomer.recommended_action}${memNote}`,
        `• 近 4 周漏斗走势：\n   • ${historyText}`,
      ].join("\n");
    }

    // 1.5 查询生成失败率高 / 生成未下载(Badcase) / 客户流失排查
    if (/(失败|未下载|没下载|下载率|导出|badcase|case|流失)/i.test(question)) {
      const highFail = evaluations.filter(
        (e) =>
          e.raw_tier === "高失败预警" ||
          e.risk_tags.includes("硬失败预警") ||
          (e.latest_tasks_submitted >= thresholds.minSubmittedForFailureRate &&
            e.failure_rate >= thresholds.highFailureRatePct)
      );
      const lowDl = evaluations.filter(
        (e) =>
          e.raw_tier === "低下载预警" ||
          e.risk_tags.includes("低下载Badcase") ||
          (e.latest_tasks_succeeded >= thresholds.minSucceededForDownloadRate &&
            e.download_rate < thresholds.lowDownloadRatePct)
      );
      const lines = [`🔍 **${weekLabel} 周客户流失与 Badcase 漏斗排查**：`];
      lines.push(
        `\n💥 **硬失败流失高危（失败率 ≥${thresholds.highFailureRatePct}%，共 ${highFail.length} 家）**：`
      );
      if (highFail.length === 0) {
        lines.push("• 暂无高失败预警客户");
      } else {
        for (const c of highFail) {
          const delta = c.failure_rate_delta !== null ? `，周环比 ${c.failure_rate_delta >= 0 ? "+" : ""}${c.failure_rate_delta}%` : "";
          lines.push(
            `• **${c.customer_name}**（${c.ak_id} | BD: ${c.bd_name} | ${c.effective_tier}）：失败率 **${c.failure_rate}%**（${c.latest_tasks_failed}/${c.latest_tasks_submitted}${delta}）`
          );
        }
      }
      lines.push(`\n🔍 **生成未下载 / Badcase 排查池（下载率 <25%，共 ${lowDl.length} 家）**：`);
      if (lowDl.length === 0) {
        lines.push("• 暂无生成未下载预警客户");
      } else {
        for (const c of lowDl) {
          const delta = c.download_rate_delta !== null ? `，周环比 ${c.download_rate_delta >= 0 ? "+" : ""}${c.download_rate_delta}%` : "";
          lines.push(
            `• **${c.customer_name}**（${c.ak_id} | BD: ${c.bd_name} | ${c.effective_tier}）：成功 ${c.latest_tasks_succeeded} 次仅下载 ${c.latest_tasks_downloaded} 次（下载率 **${c.download_rate}%**${delta}）`
          );
        }
      }
      lines.push(
        `\n💡 运营动作建议：对高失败客户优先拉日志区分「系统超时/限流 vs 素材不合规」；对低下载客户抽检未下载成片定位 Badcase，回访后可对我说「已对麦田知识科普馆排查Badcase并发送新版教程，观察2周」自动追踪下周恢复率。`
      );
      return lines.join("\n");
    }

    // 2. 询问哪个 BD 空耗最严重
    if (/(BD|bd)/.test(question) && /(空耗|异常|严重|排名|排行|关停|最多)/.test(question)) {
      const abnormal = evaluations.filter(
        (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
      );
      const bdMap = new Map<
        string,
        { totalWasted: number; activeWasted: number; items: typeof abnormal }
      >();
      for (const item of abnormal) {
        const entry = bdMap.get(item.bd_name) || {
          totalWasted: 0,
          activeWasted: 0,
          items: [],
        };
        entry.totalWasted += item.latest_chars_used;
        if (item.effective_tier !== "宽限期观察") {
          entry.activeWasted += item.latest_chars_used;
        }
        entry.items.push(item);
        bdMap.set(item.bd_name, entry);
      }

      const ranked = Array.from(bdMap.entries()).sort(
        (a, b) => b[1].totalWasted - a[1].totalWasted
      );

      if (ranked.length === 0) {
        return `✅ ${weekLabel} 周暂无异常空耗客户，各位 BD 名下算力均健康。`;
      }

      const [topBd, topStat] = ranked[0];
      const detailLines = ranked.map(([bd, stat], idx) => {
        const names = stat.items
          .map(
            (i) =>
              `${i.customer_name}[${i.effective_tier}，消耗 ${(
                i.latest_chars_used / 10_000
              ).toFixed(0)}万]`
          )
          .join("、");
        return `${idx + 1}. **${bd}**：异常空耗合计 ${(stat.totalWasted / 10_000).toFixed(
          1
        )} 万字符（共 ${stat.items.length} 家：${names}）`;
      });

      return [
        `📊 **${weekLabel} 周 BD 空耗排行分析**：`,
        `本周空耗最严重的 BD 是 **${topBd}**，名下高耗低播客户合计消耗 **${fmt(
          topStat.totalWasted
        )}** 字符（其中未豁免空耗 ${fmt(topStat.activeWasted)} 字符）。`,
        "",
        "完整异常 BD 排行：",
        ...detailLines,
      ].join("\n");
    }

    // 3. 询问潜力观察客户
    if (/潜力/.test(question)) {
      const list = evaluations.filter((e) => e.effective_tier === "潜力观察");
      return [
        `🌟 ${weekLabel} 周共有 **${list.length}** 家【潜力观察】高杠杆客户：`,
        ...list.map(
          (c) =>
            `• ${c.customer_name}（${c.ak_id} | BD: ${c.bd_name}）：消耗仅 ${fmt(
              c.latest_chars_used
            )} 字符，播放高达 ${fmt(c.latest_video_views)} 次`
        ),
      ].join("\n");
    }

    // 4. 询问建议关停 / 空耗预警 / 宽限期 / 异常客户
    if (/(关停|空耗|预警|异常)/.test(question)) {
      const shutdown = evaluations.filter((e) => e.effective_tier === "建议关停");
      const highFail = evaluations.filter((e) => e.effective_tier === "高失败预警");
      const lowDl = evaluations.filter((e) => e.effective_tier === "低下载预警");
      const warning = evaluations.filter((e) => e.effective_tier === "空耗预警");
      const grace = evaluations.filter((e) => e.effective_tier === "宽限期观察");
      const intervention = evaluations.filter((e) => e.effective_tier === "干预复测观察");
      return [
        `🚨 ${weekLabel} 周异常客户治理概览：`,
        `• 💥 高失败预警（${highFail.length} 家）：${
          highFail.map((c) => `${c.customer_name}(${c.ak_id}, ${c.failure_rate}%)`).join("、") || "无"
        }`,
        `• 🔍 低下载/Badcase预警（${lowDl.length} 家）：${
          lowDl.map((c) => `${c.customer_name}(${c.ak_id}, 下载率${c.download_rate}%)`).join("、") || "无"
        }`,
        `• 🔴 建议关停（${shutdown.length} 家）：${
          shutdown.map((c) => `${c.customer_name}(${c.ak_id})`).join("、") || "无"
        }`,
        `• 🟠 空耗预警（${warning.length} 家）：${
          warning.map((c) => `${c.customer_name}(${c.ak_id})`).join("、") || "无"
        }`,
        `• 🩺 干预复测观察（${intervention.length} 家）：${
          intervention
            .map(
              (c) =>
                `${c.customer_name}(${c.ak_id}，观察至 ${c.active_memory_rule?.valid_until})`
            )
            .join("、") || "无"
        }`,
        `• 🟣 宽限期观察（${grace.length} 家，已自动防误杀）：${
          grace
            .map(
              (c) =>
                `${c.customer_name}(${c.ak_id}，宽限至 ${c.active_memory_rule?.valid_until})`
            )
            .join("、") || "无"
        }`,
      ].join("\n");
    }

    // 5. 默认大盘概览回答
    const totalChars = evaluations.reduce((s, e) => s + e.latest_chars_used, 0);
    const totalViews = evaluations.reduce((s, e) => s + e.latest_video_views, 0);
    const shutdownCnt = evaluations.filter((e) => e.effective_tier === "建议关停").length;
    const warningCnt = evaluations.filter((e) => e.effective_tier === "空耗预警").length;
    const graceCnt = evaluations.filter((e) => e.effective_tier === "宽限期观察").length;
    return [
      `📊 ${weekLabel} 周大盘概览（共 ${evaluations.length} 家客户）：`,
      `• 本周总消耗：${fmt(totalChars)} 字符 | 总分发量：${fmt(totalViews)} 次`,
      `• 风险状态：🔴 建议关停 ${shutdownCnt} 家、🟠 空耗预警 ${warningCnt} 家、🟣 宽限期观察 ${graceCnt} 家`,
      `💡 你可以继续问我：“本周哪个BD名下空耗最严重？”或直接输入宽限规则（如给某客户2周宽限期）。`,
    ].join("\n");
  }

  private extractCleanReason(text: string, customerName?: string): string {
    let cleaned = text.trim();
    if (customerName) {
      const safeName = escapeRegExp(customerName);
      cleaned = cleaned.replace(new RegExp(`(?:客户)?${safeName}的?`, "g"), "").trim();
    }
    cleaned = cleaned.replace(/^[，,：:\s]+/, "").trim();
    return cleaned.length > 0 ? cleaned : text.trim();
  }

  private resolveCustomer(
    akId: string | undefined,
    customerName: string | undefined,
    knownCustomers: Array<{ ak_id: string; customer_name: string; bd_name: string }>
  ): { ak_id: string; customer_name: string; bd_name: string } | undefined {
    if (akId) {
      const byAk = knownCustomers.find(
        (c) => c.ak_id.toLowerCase() === akId.toLowerCase()
      );
      if (byAk) return byAk;
    }
    if (customerName) {
      const byExact = knownCustomers.find((c) => c.customer_name === customerName);
      if (byExact) return byExact;
      const sortedByLen = [...knownCustomers].sort(
        (a, b) => b.customer_name.length - a.customer_name.length
      );
      const byFuzzy = sortedByLen.find(
        (c) =>
          c.customer_name.includes(customerName) ||
          customerName.includes(c.customer_name)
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
