import fs from "node:fs";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { getDb } from "./db/index.js";
import { importUsageCsv } from "./db/csvImporter.js";
import { OpsRouter } from "./agent/router.js";
import { OpsWorker } from "./agent/worker.js";
import { TaskWatchdog } from "./agent/watchdog.js";
import { startWeeklyScheduler } from "./scheduler/cron.js";
import { startWebConsole } from "./web/server.js";
import type { InspectionResult } from "./types.js";

async function runManualInspection(targetWeek?: string): Promise<void> {
  console.log("============================================================");
  console.log("🚀 AI API 漏斗监测与算力成本治理助手 - 手动巡检演示");
  console.log("============================================================\n");

  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  const watchdog = new TaskWatchdog({ timeoutMs: 60_000, intervalMs: 5_000 });

  worker.start(2_000);
  watchdog.start();

  // 1. Router 立即受理并快速返回（不阻塞）
  const t0 = Date.now();
  const ack = router.dispatchWeeklyInspection("manual", targetWeek);
  const routerElapsed = Date.now() - t0;

  console.log(`📨 [Router] 快速响应（耗时 ${routerElapsed}ms）：`);
  console.log(`   工单号: ${ack.taskId}`);
  console.log(`   状态  : ${ack.status}`);
  console.log(`   说明  : ${ack.message}\n`);

  // 2. 等待后台 Worker 异步消费完成
  const finishedTask = await worker.waitForTask(ack.taskId, 65_000);

  worker.stop();
  watchdog.stop();

  if (finishedTask.status === "failed") {
    console.error(`\n❌ 巡检任务失败：${finishedTask.error_message}`);
    process.exitCode = 1;
    return;
  }

  const result = JSON.parse(finishedTask.result_summary || "{}") as InspectionResult;

  console.log("\n============================================================");
  console.log(`📄 产物一：《AI API 全链路健康度与漏斗巡检周报》  [引擎: ${result.model}]`);
  console.log("============================================================\n");
  console.log(result.healthReportMarkdown);

  console.log("\n============================================================");
  console.log("💬 产物二：《BD 异常客户确认、Badcase 排查与挽留话术》");
  console.log("============================================================\n");
  console.log(result.bdScriptsMarkdown);
  console.log("\n============================================================");
  console.log(`✅ 巡检完成！任务记录已持久化至 SQLite tasks 表（ID: ${result.taskId}）。`);
  console.log("============================================================");
}

async function runMemoryCommand(subCmd?: string, arg?: string): Promise<void> {
  const router = new OpsRouter();
  const action = (subCmd || "list").toLowerCase();

  if (action === "list" || action === "ls") {
    const currentWeek = router.memory.getLatestWeek();
    const rules = router.memory.listRules({ referenceWeek: currentWeek });
    if (rules.length === 0) {
      console.log("📭 当前暂无生效的跨周业务记忆。");
      return;
    }
    console.log(`🧠 当前跨周业务记忆清单（对照周次：${currentWeek}）：`);
    console.table(
      rules.map((r) => ({
        ID: r.id,
        状态: r.status_label,
        AK: r.ak_id,
        客户名: r.customer_name,
        类型: r.rule_type,
        宽限截止: r.valid_until,
        原因备注: r.reason,
      }))
    );
    return;
  }

  if (action === "delete" || action === "del" || action === "rm") {
    const id = Number(arg);
    if (!id || Number.isNaN(id)) {
      console.log("⚠️ 用法：npx tsx src/index.ts memory delete <记忆ID>");
      return;
    }
    const res = await router.handleUserMessage(`memory delete ${id}`);
    console.log(res.reply);
    return;
  }

  if (action === "clean" || action === "purge") {
    const res = await router.handleUserMessage("memory clean");
    console.log(res.reply);
    return;
  }

  console.log("memory 子命令用法：");
  console.log("  npm run memory:list                      # 查看当前所有生效记忆");
  console.log("  npx tsx src/index.ts memory delete <ID>  # 删除指定 ID 的记忆规则");
  console.log("  npx tsx src/index.ts memory clean        # 一键清理所有过期记忆规则");
}

async function runChatMode(oneShotMessage?: string): Promise<void> {
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  const watchdog = new TaskWatchdog({ timeoutMs: 60_000, intervalMs: 10_000 });

  worker.start(2_000);
  watchdog.start();

  if (oneShotMessage) {
    console.log(`🧑 [运营]: ${oneShotMessage}`);
    const res = await router.handleUserMessage(oneShotMessage);
    console.log(`\n🤖 [Router]:\n${res.reply}\n`);
    if (res.taskAck) {
      const done = await worker.waitForTask(res.taskAck.taskId, 65_000);
      if (done.status === "completed") {
        const result = JSON.parse(done.result_summary || "{}") as InspectionResult;
        console.log(result.healthReportMarkdown);
      }
    }
    worker.stop();
    watchdog.stop();
    return;
  }

  console.log("============================================================");
  console.log("💬 TTS Ops Agent 对话模式已启动（输入 exit 退出）");
  console.log("示例：");
  console.log("  • 灰犀牛批量搬运社的BD说他们下周统一发视频，先给2周宽限期，暂时别关停");
  console.log("  • memory list");
  console.log("  • memory delete 1");
  console.log("  • 帮我跑一次本周巡检");
  console.log("============================================================\n");

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const line = (await rl.question("你 > ")).trim();
      if (!line) continue;
      if (line.toLowerCase() === "exit" || line.toLowerCase() === "quit") {
        console.log("👋 已退出对话模式。");
        break;
      }

      const res = await router.handleUserMessage(line);
      console.log(`\n${res.reply}\n`);
    }
  } finally {
    rl.close();
    worker.stop();
    watchdog.stop();
  }
}

function runDaemon(): void {
  console.log("============================================================");
  console.log("🛰️  TTS Ops Agent 守护模式已启动（Router + Worker + Watchdog + Cron）");
  console.log("============================================================\n");

  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  const watchdog = new TaskWatchdog({ timeoutMs: 60_000, intervalMs: 10_000 });

  worker.start(3_000);
  watchdog.start();
  startWeeklyScheduler(router, "0 9 * * 1");

  console.log("\n💡 提示：服务正在后台等待定时触发；如需立即演示，请另开终端执行 `npm run inspect`。\n");
}

function runWatchdogSelfTest(): void {
  console.log("🧪 [Watchdog 自检] 正在模拟一条已卡死 75 秒的 running 任务...");
  const db = getDb();
  const staleTaskId = `task_stale_demo_${Date.now()}`;
  const staleTime = new Date(Date.now() - 75_000).toISOString();

  db.prepare(`
    INSERT INTO tasks (id, task_type, payload, status, created_at, updated_at)
    VALUES (?, 'weekly_health_audit', '{"triggerSource":"watchdog_test"}', 'running', ?, ?)
  `).run(staleTaskId, staleTime, staleTime);

  const watchdog = new TaskWatchdog({ timeoutMs: 60_000 });
  const flagged = watchdog.checkOnce();

  const updated = db
    .prepare("SELECT id, status, error_message, updated_at FROM tasks WHERE id = ?")
    .get(staleTaskId);

  console.log("🧪 [Watchdog 自检] 超时捕获结果：", { flagged, updated });
}

function runCsvImportCommand(csvFilePath?: string, modeArg?: string): void {
  if (!csvFilePath) {
    console.log("⚠️ 用法：npx tsx src/index.ts import <CSV文件路径> [upsert|replace]");
    return;
  }
  const csvText = fs.readFileSync(csvFilePath, "utf8");
  const mode = modeArg === "replace" ? "replace" : "upsert";
  const summary = importUsageCsv(csvText, mode);
  console.log(`📥 CSV 导入完成（模式: ${summary.mode}）：`);
  console.log(`   导入行数 : ${summary.importedRows}`);
  console.log(`   覆盖周次 : ${summary.weeks.join(", ") || "-"}`);
  console.log(`   覆盖客户 : ${summary.uniqueCustomers} 家`);
  if (summary.warnings.length > 0) {
    console.log("⚠️ 警告：");
    for (const w of summary.warnings) {
      console.log(`   - ${w}`);
    }
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || "inspect";
  const arg1 = process.argv[3];
  const arg2 = process.argv[4];

  switch (cmd) {
    case "web":
      await startWebConsole(arg1 ? Number(arg1) : undefined);
      break;
    case "inspect":
      await runManualInspection(arg1);
      break;
    case "import":
      runCsvImportCommand(arg1, arg2);
      break;
    case "memory":
      await runMemoryCommand(arg1, arg2);
      break;
    case "chat":
      await runChatMode(process.argv.slice(3).join(" ").trim() || undefined);
      break;
    case "daemon":
      runDaemon();
      break;
    case "watchdog-test":
      runWatchdogSelfTest();
      break;
    default:
      console.log("可用命令：");
      console.log("  npm run web                  # 启动本地 Web 交互控制台（支持 CSV 导入与漏斗看板）");
      console.log("  npm run inspect              # 手动立即触发一次周度巡检并输出报告与 BD 话术");
      console.log("  npx tsx src/index.ts import <csv> [upsert|replace]  # 本地导入脱敏 CSV 业务日志");
      console.log("  npm run chat                 # 进入自然语言对话模式（查漏斗/录宽限或干预记忆/触发巡检）");
      console.log("  npm run memory:list          # 查看当前所有生效的跨周业务记忆");
      console.log("  npm run test:memory          # 运行跨会话记忆与防误杀闭环自动化测试");
      console.log("  npm run test:funnel          # 运行漏斗监测(高失败/低下载Badcase)+CSV复测闭环测试");
      console.log("  npm run daemon               # 启动后台守护服务（含每周一 09:00 定时巡检 + 看门狗）");
      console.log("  npm run watchdog:test        # 验证 Watchdog 60s 超时熔断告警");
      break;
  }
}

main().catch((err) => {
  console.error("❌ 程序运行异常：", err);
  process.exit(1);
});
