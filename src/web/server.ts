import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { OpsRouter } from "../agent/router.js";
import { OpsWorker } from "../agent/worker.js";
import { TaskWatchdog } from "../agent/watchdog.js";
import { startWeeklyScheduler } from "../scheduler/cron.js";
import { evaluateCustomers } from "../rules/healthClassifier.js";
import {
  getRuleThresholds,
  resetRuleThresholds,
  updateRuleThresholds,
} from "../rules/ruleConfigService.js";
import { importUsageCsv, SAMPLE_CSV_TEMPLATE } from "../db/csvImporter.js";
import { seedDatabase } from "../db/seed.js";
import {
  handleFeishuCardCallback,
  pushToFeishuWebhook,
} from "../integrations/feishu.js";
import { hasValidApiKey } from "../llm/client.js";
import type {
  CustomerEvaluation,
  InspectionResult,
  MemoryRuleRow,
  RuleThresholds,
  TaskRow,
  UsageRow,
} from "../types.js";

const PUBLIC_DIR = path.resolve(process.cwd(), "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

interface BdScriptCard {
  bd_name: string;
  items: CustomerEvaluation[];
  scriptText: string;
}

function fmtNum(n: number): string {
  return n.toLocaleString("zh-CN");
}

function buildBdScriptCards(
  weekLabel: string,
  evaluations: CustomerEvaluation[]
): BdScriptCard[] {
  const abnormal = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低下载预警"
  );
  const byBd = new Map<string, CustomerEvaluation[]>();
  for (const item of abnormal) {
    const list = byBd.get(item.bd_name) || [];
    list.push(item);
    byBd.set(item.bd_name, list);
  }

  const cards: BdScriptCard[] = [];
  for (const [bdName, items] of byBd.entries()) {
    const lines: string[] = [
      `@${bdName} 辛苦同步一下 ${weekLabel} 周 AI API 漏斗与算力巡检情况，您名下有 ${items.length} 家客户触发异常预警，麻烦协同排查跟进：`,
      "",
    ];
    let idx = 1;
    for (const c of items) {
      if (c.effective_tier === "高失败预警") {
        lines.push(
          `${idx}. 【高失败排查】${c.customer_name}（AK: ${c.ak_id}）：本周发起生成 ${c.latest_tasks_submitted} 次，失败 ${c.latest_tasks_failed} 次（失败率 ${c.failure_rate}%），硬失败流失风险高。建议先联动研发查超时/限流或素材报错日志，再向客户同步避坑规范。`
        );
      } else if (c.effective_tier === "低下载预警") {
        lines.push(
          `${idx}. 【生成未下载 / Badcase 挽留】${c.customer_name}（AK: ${c.ak_id}）：本周生成成功 ${c.latest_tasks_succeeded} 次但仅下载 ${c.latest_tasks_downloaded} 次（下载率 ${c.download_rate}%），疑似效果不满意。建议抽检未导出样本定位 Badcase，并主动回访提供教程或积分补偿防流失。`
        );
      } else if (c.effective_tier === "建议关停") {
        lines.push(
          `${idx}. 【建议关停】${c.customer_name}（AK: ${c.ak_id}）：本周消耗 ${fmtNum(
            c.latest_chars_used
          )}，分发仅 ${fmtNum(c.latest_video_views)}，已连续 ${
            c.consecutive_anomaly_weeks
          } 周空耗。若无特殊上线计划拟 24 小时后限流/关停；如需申请宽限请回复原因及截止周次。`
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
          `${idx}. 【${c.effective_tier}】${c.customer_name}（AK: ${c.ak_id}）：已命中跨周期记忆（${rule?.reason || "已介入跟进"}，有效期至 ${
            rule?.valid_until || "-"
          }），本周失败率 ${c.failure_rate}%、下载率 ${c.download_rate}%，烦请同步下最新进展~`
        );
      }
      idx++;
    }
    lines.push("", "如有客户特殊背景或挽留动作，直接发给巡检助手写入记忆库，下周自动追踪恢复效果！");

    cards.push({
      bd_name: bdName,
      items,
      scriptText: lines.join("\n"),
    });
  }
  return cards;
}

const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 5MB 请求体上限

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`请求体超过最大限制（${Math.round(maxBytes / 1024 / 1024)}MB）`);
    this.name = "PayloadTooLargeError";
  }
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function getLatestCompletedInspection(): InspectionResult | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT result_summary FROM tasks WHERE status = 'completed' AND result_summary IS NOT NULL ORDER BY updated_at DESC LIMIT 1"
    )
    .get() as { result_summary?: string } | undefined;
  if (!row?.result_summary) return null;
  try {
    return JSON.parse(row.result_summary) as InspectionResult;
  } catch {
    return null;
  }
}

function buildDashboardSnapshot(router: OpsRouter) {
  const db = getDb();
  const usageRows = db
    .prepare("SELECT * FROM api_usage_weekly ORDER BY ak_id ASC, week_label ASC")
    .all() as unknown as UsageRow[];
  const activeMemoryRows = db
    .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
    .all() as unknown as MemoryRuleRow[];

  const ruleThresholds = getRuleThresholds();
  const { weekLabel, evaluations } = evaluateCustomers(
    usageRows,
    activeMemoryRows,
    undefined,
    ruleThresholds
  );
  const totalCharsUsed = evaluations.reduce((s, e) => s + e.latest_chars_used, 0);
  const totalVideoViews = evaluations.reduce((s, e) => s + e.latest_video_views, 0);
  const totalTasksSubmitted = evaluations.reduce((s, e) => s + e.latest_tasks_submitted, 0);
  const totalTasksFailed = evaluations.reduce((s, e) => s + e.latest_tasks_failed, 0);
  const totalTasksSucceeded = evaluations.reduce((s, e) => s + e.latest_tasks_succeeded, 0);
  const totalTasksDownloaded = evaluations.reduce((s, e) => s + e.latest_tasks_downloaded, 0);
  const overallFailureRate =
    totalTasksSubmitted > 0
      ? Number(((totalTasksFailed / totalTasksSubmitted) * 100).toFixed(1))
      : 0;
  const overallDownloadRate =
    totalTasksSucceeded > 0
      ? Number(((totalTasksDownloaded / totalTasksSucceeded) * 100).toFixed(1))
      : 0;

  const shutdownList = evaluations.filter((e) => e.effective_tier === "建议关停");
  const warningList = evaluations.filter((e) => e.effective_tier === "空耗预警");
  const highFailList = evaluations.filter((e) => e.effective_tier === "高失败预警");
  const lowDlList = evaluations.filter((e) => e.effective_tier === "低下载预警");
  const graceList = evaluations.filter((e) => e.effective_tier === "宽限期观察");
  const interventionList = evaluations.filter((e) => e.effective_tier === "干预复测观察");
  const potentialList = evaluations.filter((e) => e.effective_tier === "潜力观察");
  const healthyList = evaluations.filter((e) => e.effective_tier === "健康高产");

  const abnormalRawList = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低下载预警"
  );
  const highRiskChars = [...shutdownList, ...warningList].reduce(
    (s, e) => s + e.latest_chars_used,
    0
  );
  const wasteRatio =
    totalCharsUsed > 0 ? Number(((highRiskChars / totalCharsUsed) * 100).toFixed(1)) : 0;

  const recentTasks = db
    .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 12")
    .all() as unknown as TaskRow[];

  const memories = router.memory.listRules({ referenceWeek: weekLabel });
  const latestInspection = getLatestCompletedInspection();
  const bdScriptCards = buildBdScriptCards(weekLabel, evaluations);

  return {
    weekLabel,
    ruleThresholds,
    kpi: {
      totalCustomers: evaluations.length,
      totalCharsUsed,
      totalVideoViews,
      totalTasksSubmitted,
      totalTasksFailed,
      totalTasksSucceeded,
      totalTasksDownloaded,
      overallFailureRate,
      overallDownloadRate,
      abnormalCustomerCount: abnormalRawList.length,
      shutdownCount: shutdownList.length,
      warningCount: warningList.length,
      highFailCount: highFailList.length,
      lowDownloadCount: lowDlList.length,
      graceCount: graceList.length,
      interventionCount: interventionList.length,
      potentialCount: potentialList.length,
      healthyCount: healthyList.length,
      highRiskChars,
      wasteRatio,
    },
    evaluations,
    bdScriptCards,
    latestInspection: latestInspection
      ? {
          taskId: latestInspection.taskId,
          weekLabel: latestInspection.weekLabel,
          generatedAt: latestInspection.generatedAt,
          llmMode: latestInspection.llmMode,
          model: latestInspection.model,
          healthReportMarkdown: latestInspection.healthReportMarkdown,
          bdScriptsMarkdown: latestInspection.bdScriptsMarkdown,
        }
      : null,
    tasks: recentTasks.map((t) => {
      let triggerSource = "manual";
      try {
        const parsed = t.payload ? JSON.parse(t.payload) : {};
        triggerSource = parsed.triggerSource || "manual";
      } catch {
        // ignore
      }
      return {
        id: t.id,
        task_type: t.task_type,
        triggerSource,
        status: t.status,
        error_message: t.error_message,
        created_at: t.created_at,
        updated_at: t.updated_at,
      };
    }),
    memories,
    system: {
      workerStatus: "online",
      watchdogActive: true,
      watchdogTimeoutSec: 60,
      cronSchedule: "0 9 * * 1 (每周一 09:00)",
      llmMode: hasValidApiKey() ? "live" : "offline-demo",
      model: config.model,
      feishuWebhookConfigured: Boolean(config.feishuWebhookUrl.trim()),
    },
  };
}

export async function startWebConsole(customPort?: number): Promise<http.Server> {
  const port = customPort || config.port || 3789;
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  const watchdog = new TaskWatchdog({ timeoutMs: 60_000, intervalMs: 10_000 });

  worker.start(2_000);
  watchdog.start();
  startWeeklyScheduler(router, "0 9 * * 1");

  // 如果数据库还没有任何已完成的巡检周报，启动时自动触发一次初始化巡检，打开页面即有完整报告
  if (!getLatestCompletedInspection()) {
    router.dispatchWeeklyInspection("manual");
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = urlObj.pathname;
      const method = req.method || "GET";

      // --- REST API Routes ---
      if (method === "GET" && pathname === "/api/dashboard") {
        const snapshot = buildDashboardSnapshot(router);
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === "GET" && pathname === "/api/rules") {
        sendJson(res, 200, { ok: true, ruleThresholds: getRuleThresholds() });
        return;
      }

      if (method === "PUT" && pathname === "/api/rules") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Partial<RuleThresholds>) : {};
        const updated = updateRuleThresholds(body);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ruleThresholds: updated,
          ack,
          message: `业务分级阈值已更新并持久化，已派发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/rules/reset") {
        const reset = resetRuleThresholds();
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ruleThresholds: reset,
          ack,
          message: `已恢复默认分级阈值，并派发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/import-template") {
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="ai_ops_funnel_template.csv"',
          "Cache-Control": "no-store",
        });
        res.end("\uFEFF" + SAMPLE_CSV_TEMPLATE + "\n");
        return;
      }

      if (method === "POST" && pathname === "/api/import-csv") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as { csvText?: string; mode?: "upsert" | "replace" })
          : {};
        const csvText = (body.csvText || "").trim();
        if (!csvText) {
          sendJson(res, 400, { ok: false, error: "CSV 内容不能为空" });
          return;
        }
        const mode = body.mode === "replace" ? "replace" : "upsert";
        const result = importUsageCsv(csvText, mode);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ...result,
          ack,
          message: `成功导入 ${result.importedRows} 行记录（${result.uniqueCustomers} 家客户，周次：${result.weeks.join("、")}），已自动派发巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/reset-seed") {
        const stats = seedDatabase(true);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ...stats,
          ack,
          message: `已重置为内置演示数据集（${stats.customers} 家客户，${stats.rows} 条记录），并触发重新巡检`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/inspect") {
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 202, { ok: true, ack });
        return;
      }

      if (method === "POST" && pathname === "/api/chat") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as { message?: string }) : {};
        const message = (body.message || "").trim();
        if (!message) {
          sendJson(res, 400, { ok: false, error: "消息内容不能为空" });
          return;
        }
        const reply = await router.handleUserMessage(message);
        sendJson(res, 200, { ok: true, ...reply });
        return;
      }

      if (method === "GET" && pathname === "/api/memory") {
        const currentWeek = router.memory.getLatestWeek();
        sendJson(res, 200, {
          ok: true,
          weekLabel: currentWeek,
          memories: router.memory.listRules({ referenceWeek: currentWeek }),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/memory/clean") {
        const count = router.memory.purgeExpiredRules();
        sendJson(res, 200, {
          ok: true,
          purgedCount: count,
          message: count > 0 ? `已清理 ${count} 条过期记忆` : "当前没有过期记忆需要清理",
        });
        return;
      }

      const memDeleteMatch = pathname.match(/^\/api\/memory\/(\d+)$/);
      if (method === "DELETE" && memDeleteMatch) {
        const id = Number(memDeleteMatch[1]);
        const deleted = router.memory.deleteRule(id);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: `未找到记忆规则 #${id}` });
          return;
        }
        sendJson(res, 200, { ok: true, deletedId: id, message: `已删除记忆规则 #${id}` });
        return;
      }

      if (method === "POST" && pathname === "/api/watchdog/test") {
        const db = getDb();
        const staleTaskId = `task_watchdog_demo_${Date.now()}`;
        const staleTime = new Date(Date.now() - 75_000).toISOString();
        db.prepare(`
          INSERT INTO tasks (id, task_type, payload, status, created_at, updated_at)
          VALUES (?, 'weekly_health_audit', '{"triggerSource":"watchdog_demo"}', 'running', ?, ?)
        `).run(staleTaskId, staleTime, staleTime);

        const flagged = watchdog.checkOnce();
        sendJson(res, 200, {
          ok: true,
          taskId: staleTaskId,
          flagged,
          message: `Watchdog 已成功拦截超时任务 ${staleTaskId}（模拟 running 75s > 60s）并自动标记为 failed`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/feishu/push") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as { webhookUrl?: string }) : {};
        const webhookUrl = (body.webhookUrl ?? config.feishuWebhookUrl ?? "").trim();

        let latest = getLatestCompletedInspection();
        if (!latest) {
          const ack = router.dispatchWeeklyInspection("manual");
          const done = await worker.waitForTask(ack.taskId, 30_000);
          if (done.status === "completed" && done.result_summary) {
            latest = JSON.parse(done.result_summary) as InspectionResult;
          }
        }
        if (!latest) {
          sendJson(res, 400, { ok: false, error: "暂无可推送的巡检报告，请先执行一次巡检" });
          return;
        }

        const outcome = await pushToFeishuWebhook(webhookUrl, latest);
        sendJson(res, 200, { ok: true, ...outcome });
        return;
      }

      if (method === "POST" && pathname === "/api/feishu/callback") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const result = handleFeishuCardCallback(body, router);
        sendJson(res, result.statusCode, result.body);
        return;
      }

      // --- Static Frontend Assets ---
      const safePath = pathname === "/" ? "/index.html" : pathname;
      const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
      const relPath = path.relative(PUBLIC_DIR, fullPath);
      if (
        relPath.startsWith("..") ||
        path.isAbsolute(relPath) ||
        !fs.existsSync(fullPath) ||
        !fs.statSync(fullPath).isFile()
      ) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 Not Found");
        return;
      }

      const ext = path.extname(fullPath);
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      const content = fs.readFileSync(fullPath);
      res.writeHead(200, { "Content-Type": mime });
      res.end(content);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { ok: false, error: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("❌ [Web API Error]", msg);
      sendJson(res, 500, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      console.log("============================================================");
      console.log(`🌐 TTS Ops Agent 本地可视化控制台已启动！`);
      console.log(`👉 访问地址：http://localhost:${port}`);
      console.log("============================================================");
      resolve();
    });
  });

  return server;
}
