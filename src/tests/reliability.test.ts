import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * v0.3 核心可靠性与边界场景自动化测试（通用 Schema 版，独立临时 SQLite）
 */
async function runReliabilityTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-reliability-"));
  const tempDbPath = path.join(tempDir, "test_ops.db");
  const tempWatchdogLog = path.join(tempDir, "watchdog.log");
  process.env.DB_PATH = tempDbPath;

  const { config } = await import("../config.js");
  const { getDb } = await import("../db/index.js");
  const { importUsageCsv } = await import("../db/csvImporter.js");
  const { evaluateEntities, isRuleValidForWeek } = await import("../rules/healthClassifier.js");
  const { addIsoWeeks, isNextIsoWeek } = await import("../rules/weekUtils.js");
  const { OpsRouter } = await import("../agent/router.js");
  const { OpsWorker } = await import("../agent/worker.js");
  const { TaskWatchdog } = await import("../agent/watchdog.js");
  const {
    answerOpsQuestionWithLlm,
    extractRouterIntentWithLlm,
    generateInspectionReports,
  } = await import("../llm/client.js");

  console.log("================================================================");
  console.log("🧪 可靠性与核心边界场景自动化测试（T1–T8）");
  console.log("================================================================\n");

  const db = getDb();

  try {
    // T1: CSV 脏数据钳制（adopted > succeeded）
    console.log("▶️  [T1] 验证 CSV 采纳/下载数超成功数钳制与告警...");
    const dirtyCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "id_t1,脏数据测试主体,林晓峰,2026-W10,120000,30000,100,10,90,120",
    ].join("\n");
    const t1Import = importUsageCsv(dirtyCsv, "replace");
    assert.equal(t1Import.importedRows, 1);
    assert.ok(t1Import.warnings.some((w) => w.includes("采纳/下载数(120)大于成功数(90)")));
    const t1Row = db
      .prepare("SELECT succeeded, adopted FROM usage_metrics_weekly WHERE id = 'id_t1'")
      .get() as { succeeded: number; adopted: number };
    assert.equal(t1Row.succeeded, 90);
    assert.equal(t1Row.adopted, 90);
    console.log("   ✅ T1 通过\n");

    // T2: 缺周数据不误判连续异常周 & 不误算周环比
    console.log("▶️  [T2] 验证缺周数据（W08 + W10，缺 W09）不误判为连续 2 期空耗...");
    const gapCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "id_t2,缺周波动主体,周明远,2026-W08,520000,100,100,5,95,60",
      "id_t2,缺周波动主体,周明远,2026-W10,550000,200,100,20,80,50",
    ].join("\n");
    importUsageCsv(gapCsv, "replace");
    const t2Rows = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const t2Eval = evaluateEntities(t2Rows, [], "2026-W10").evaluations[0];
    assert.equal(t2Eval.consecutive_anomaly_periods, 1);
    assert.equal(t2Eval.raw_tier, "空耗预警");
    assert.equal(t2Eval.failure_rate_delta, null);
    assert.equal(t2Eval.adoption_rate_delta, null);
    console.log("   ✅ T2 通过\n");

    // T3: ISO 53 周跨年 & YYYY-MM-DD 历史重跑幂等性
    console.log("▶️  [T3] 验证 ISO-8601 53 周跨年偏移 & 日期型有效期历史幂等...");
    assert.equal(addIsoWeeks("2026-W52", 1), "2026-W53");
    assert.equal(addIsoWeeks("2026-W52", 2), "2027-W01");
    assert.equal(addIsoWeeks("2025-W52", 1), "2026-W01");
    assert.equal(isNextIsoWeek("2026-W53", "2027-W01"), true);
    assert.equal(isNextIsoWeek("2026-W08", "2026-W10"), false);
    assert.equal(isRuleValidForWeek("2026-03-05", "2026-W10"), true);
    assert.equal(isRuleValidForWeek("2026-03-01", "2026-W10"), false);
    console.log("   ✅ T3 通过\n");

    // T4: 多风险并发标签 + 同主体双记忆规则并存
    console.log("▶️  [T4] 验证多风险标签透出 + 同主体同时持有 grace_period 与 intervention_watch...");
    const multiRiskCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "id_t4,复合风险主体,陈思瑶,2026-W09,500000,100,100,30,70,10",
      "id_t4,复合风险主体,陈思瑶,2026-W10,600000,120,100,40,60,6",
    ].join("\n");
    importUsageCsv(multiRiskCsv, "replace");
    const router = new OpsRouter();
    router.memory.addRule({
      target_id: "id_t4",
      target_name: "复合风险主体",
      rule_type: "grace_period",
      reason: "负责人报备延后发布，宽限 2 周",
      valid_until: "2026-W12",
    });
    router.memory.addRule({
      target_id: "id_t4",
      target_name: "复合风险主体",
      rule_type: "intervention_watch",
      reason: "已介入排查接口超时与 Badcase",
      valid_until: "2026-W12",
    });

    const t4Usage = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const t4Rules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as any[];
    const t4Eval = evaluateEntities(t4Usage, t4Rules, "2026-W10").evaluations[0];

    assert.equal(t4Eval.effective_tier, "宽限期观察");
    assert.equal(t4Eval.active_memory_rules.length, 2);
    assert.ok(t4Eval.risk_tags.includes("资源空耗-连续异常"));
    assert.ok(t4Eval.risk_tags.includes("硬失败预警"));
    assert.ok(t4Eval.risk_tags.includes("低采纳Badcase"));
    assert.ok(t4Eval.secondary_risk_notes.length >= 2);
    console.log("   ✅ T4 通过\n");

    // T5: 干预恢复至「健康高产」仍输出恢复提示
    console.log("▶️  [T5] 验证干预后直接恢复为「健康高产」仍触发挽留复测恢复提示...");
    const recoveredCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "id_t4,复合风险主体,陈思瑶,2026-W11,320000,120000,100,4,96,85",
    ].join("\n");
    importUsageCsv(recoveredCsv, "upsert");
    const t5Usage = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const t5Eval = evaluateEntities(t5Usage, t4Rules, "2026-W11").evaluations[0];
    assert.equal(t5Eval.effective_tier, "健康高产");
    assert.ok(t5Eval.recommended_action.includes("✅ 挽留复测已恢复"));
    console.log("   ✅ T5 通过\n");

    // T6: Worker / Watchdog 并发竞态
    console.log("▶️  [T6] 验证 Worker 与 Watchdog 并发乐观锁（防覆写熔断状态）...");
    let releaseSlowReport!: () => void;
    const slowReportGate = new Promise<void>((resolve) => {
      releaseSlowReport = resolve;
    });
    let reportStarted!: () => void;
    const reportStartedPromise = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });

    const slowWorker = new OpsWorker(undefined, {
      taskTimeoutMs: 10_000,
      reportGenerator: async () => {
        reportStarted();
        await slowReportGate;
        return {
          llmMode: "mock",
          model: "slow-mock",
          healthReportMarkdown: "# late report",
          ownerScriptsMarkdown: "# late scripts",
        };
      },
    });

    const ack = router.dispatchWeeklyInspection("manual", "2026-W11");
    const workerRunPromise = slowWorker.processNextPendingTask();
    await reportStartedPromise;

    const staleIso = new Date(Date.now() - 75_000).toISOString();
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(staleIso, ack.taskId);
    const watchdog = new TaskWatchdog({
      timeoutMs: 60_000,
      logFilePath: tempWatchdogLog,
    });
    const flagged = watchdog.checkOnce();
    assert.deepEqual(flagged, [ack.taskId]);

    releaseSlowReport();
    await workerRunPromise;

    const finalTask = db
      .prepare("SELECT status, error_message, result_summary FROM tasks WHERE id = ?")
      .get(ack.taskId) as {
      status: string;
      error_message: string | null;
      result_summary: string | null;
    };
    assert.equal(finalTask.status, "failed");
    assert.ok(finalTask.error_message?.includes("Watchdog 超时告警"));
    assert.equal(finalTask.result_summary, null);
    console.log("   ✅ T6 通过\n");

    // T7: Router 名称含正则元字符不崩溃
    console.log("▶️  [T7] 验证含正则特殊字符的主体名录入记忆不抛出 SyntaxError...");
    const regexCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      'id_t7,"星火科技(华东)+测试[VIP]",赵婉清,2026-W11,500000,100,50,2,48,40',
    ].join("\n");
    importUsageCsv(regexCsv, "upsert");
    const regexReply = await router.handleUserMessage(
      "客户星火科技(华东)+测试[VIP]的负责人说正在预制素材，给2周宽限期别关停"
    );
    assert.equal(regexReply.intent, "add_memory");
    assert.equal(regexReply.savedRule?.target_id, "id_t7");
    assert.ok(regexReply.savedRule?.reason.includes("预制素材"));
    console.log("   ✅ T7 通过\n");

    // T8: LLM 在线故障自动降级到本地引擎
    console.log("▶️  [T8] 验证 LLM 在线接口不可达时全链路平滑降级本地引擎...");
    const origKey = config.apiKey;
    const origBase = config.apiBase;
    try {
      config.apiKey = "sk-test-unreachable-key";
      config.apiBase = "http://127.0.0.1:1/v1";

      const intentFallback = await extractRouterIntentWithLlm(
        "memory list",
        [{ id: "id_t7", name: "星火科技(华东)+测试[VIP]", owner: "赵婉清" }],
        "2026-W11"
      );
      assert.equal(intentFallback, null);

      const qaFallback = await answerOpsQuestionWithLlm("本期谁最异常？", "2026-W11", [t5Eval]);
      assert.equal(qaFallback, null);

      const reportFallback = await generateInspectionReports("2026-W11", [t5Eval]);
      assert.equal(reportFallback.llmMode, "mock");
      assert.ok(reportFallback.model.includes("fallback-offline"));
      assert.ok(reportFallback.healthReportMarkdown.includes("全链路漏斗与健康度巡检周报"));
    } finally {
      config.apiKey = origKey;
      config.apiBase = origBase;
    }
    console.log("   ✅ T8 通过\n");

    console.log("================================================================");
    console.log("🎉 可靠性专项测试 T1–T8 全部 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runReliabilityTests().catch((err) => {
  console.error("❌ 可靠性专项测试失败：", err);
  process.exit(1);
});
