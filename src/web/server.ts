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
import { pushToFeishuWebhook } from "../integrations/feishu.js";
import { hasValidApiKey } from "../llm/client.js";
import type {
  CustomerEvaluation,
  InspectionResult,
  MemoryRuleRow,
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
    (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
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
      `@${bdName} 辛苦同步一下 ${weekLabel} 周 TTS API 算力巡检情况，您名下有 ${items.length} 家客户触发了高耗低播规则，麻烦帮忙核实：`,
      "",
    ];
    let idx = 1;
    for (const c of items) {
      if (c.effective_tier === "建议关停") {
        lines.push(
          `${idx}. 【建议关停】${c.customer_name}（AK: ${c.ak_id}）：本周消耗 ${fmtNum(
            c.latest_chars_used
          )} 字符，视频分发仅 ${fmtNum(c.latest_video_views)}，已连续 ${
            c.consecutive_anomaly_weeks
          } 周出现大额空耗。按算力治理规范，若无特殊业务上线计划，计划 24 小时后执行限流/关停；如客户确有在研项目需申请宽限，请回复原因及预计上线周次，我这边录入豁免记忆。`
        );
      } else if (c.effective_tier === "空耗预警") {
        lines.push(
          `${idx}. 【空耗预警】${c.customer_name}（AK: ${c.ak_id}）：本周首次出现异常，消耗高达 ${fmtNum(
            c.latest_chars_used
          )} 字符但分发量为 ${fmtNum(
            c.latest_video_views
          )}（连续异常 ${c.consecutive_anomaly_weeks} 周）。麻烦 48 小时内联系客户确认是否为脚本重试异常或内容尚未发布，避免下周触发关停阈值。`
        );
      } else {
        const rule = c.active_memory_rule;
        lines.push(
          `${idx}. 【宽限期观察】${c.customer_name}（AK: ${c.ak_id}）：本周消耗 ${fmtNum(
            c.latest_chars_used
          )} 字符、分发 ${fmtNum(c.latest_video_views)}（连续异常 ${
            c.consecutive_anomaly_weeks
          } 周）。系统已命中跨周豁免规则（${rule?.reason || "BD 已报备宽限"}，宽限至 ${
            rule?.valid_until || "-"
          }），本周自动暂缓关停，烦请同步下上线进展~`
        );
      }
      idx++;
    }
    lines.push("", "感谢配合，有任何客户特殊背景随时告诉我，我会同步写入巡检记忆库！");

    cards.push({
      bd_name: bdName,
      items,
      scriptText: lines.join("\n"),
    });
  }
  return cards;
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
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

  const { weekLabel, evaluations } = evaluateCustomers(usageRows, activeMemoryRows);
  const totalCharsUsed = evaluations.reduce((s, e) => s + e.latest_chars_used, 0);
  const totalVideoViews = evaluations.reduce((s, e) => s + e.latest_video_views, 0);

  const shutdownList = evaluations.filter((e) => e.effective_tier === "建议关停");
  const warningList = evaluations.filter((e) => e.effective_tier === "空耗预警");
  const graceList = evaluations.filter((e) => e.effective_tier === "宽限期观察");
  const potentialList = evaluations.filter((e) => e.effective_tier === "潜力观察");
  const healthyList = evaluations.filter((e) => e.effective_tier === "健康高产");

  const abnormalRawList = evaluations.filter(
    (e) => e.raw_tier === "建议关停" || e.raw_tier === "空耗预警"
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
    kpi: {
      totalCustomers: evaluations.length,
      totalCharsUsed,
      totalVideoViews,
      abnormalCustomerCount: abnormalRawList.length,
      shutdownCount: shutdownList.length,
      warningCount: warningList.length,
      graceCount: graceList.length,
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

      // --- Static Frontend Assets ---
      const safePath = pathname === "/" ? "/index.html" : pathname;
      const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath)) {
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
