import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * v0.3 核心可靠性与边界场景自动化测试（使用独立临时 SQLite，不污染本地数据）
 * 覆盖 T1–T8 共 8 项核心边界断言：
 *   T1: CSV 下载数大于成功数时正确钳制并输出告警
 *   T2: 缺周数据不误判为连续异常周，也不计算失真的跨期周环比
 *   T3: ISO-8601 53 周跨年精确偏移 & YYYY-MM-DD 有效期历史重跑幂等
 *   T4: 并发多风险标签 + 同客户双模式记忆（grace_period + intervention_watch）并存不覆盖
 *   T5: 干预后恢复为健康高产/潜力观察态仍输出复测恢复提示
 *   T6: Worker 与 Watchdog 并发竞态——已熔断任务不会被迟到的 Worker 覆写回 completed
 *   T7: Router 客户名含正则特殊字符时不抛 SyntaxError 且正确提取 reason
 *   T8: LLM 在线端点故障时，意图识别 / 数据问答 / 周报生成均自动降级本地引擎
 */
async function runReliabilityTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-ops-reliability-"));
  const tempDbPath = path.join(tempDir, "test_ops.db");
  const tempWatchdogLog = path.join(tempDir, "watchdog.log");
  process.env.DB_PATH = tempDbPath;

  const { config } = await import("../config.js");
  const { getDb } = await import("../db/index.js");
  const { importUsageCsv } = await import("../db/csvImporter.js");
  const { evaluateCustomers, isRuleValidForWeek } = await import("../rules/healthClassifier.js");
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
  console.log("🧪 v0.3 可靠性与核心边界场景自动化测试（T1–T8）");
  console.log("================================================================\n");

  const db = getDb();

  try {
    // ------------------------------------------------------------------
    // T1: CSV 脏数据钳制（downloaded > succeeded）
    // ------------------------------------------------------------------
    console.log("▶️  [T1] 验证 CSV 下载数超成功数钳制与告警...");
    const dirtyCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      "ak_t1,脏数据测试客户,林晓峰,2026-W10,120000,30000,100,10,90,120",
    ].join("\n");
    const t1Import = importUsageCsv(dirtyCsv, "replace");
    assert.equal(t1Import.importedRows, 1);
    assert.ok(
      t1Import.warnings.some((w) => w.includes("下载数(120)大于成功数(90)")),
      "应返回下载数被截断的 warning"
    );
    const t1Row = db
      .prepare("SELECT tasks_succeeded, tasks_downloaded FROM api_usage_weekly WHERE ak_id = 'ak_t1'")
      .get() as { tasks_succeeded: number; tasks_downloaded: number };
    assert.equal(t1Row.tasks_succeeded, 90);
    assert.equal(t1Row.tasks_downloaded, 90, "下载数应被钳制为成功数 90，而非保留 120");
    console.log("   ✅ T1 通过：downloaded=120 已钳制为 90，下载率不会超过 100%\n");

    // ------------------------------------------------------------------
    // T2: 缺周数据不误判连续异常周 & 不误算周环比
    // ------------------------------------------------------------------
    console.log("▶️  [T2] 验证缺周数据（W08 + W10，缺 W09）不误判为连续 2 周空耗...");
    const gapCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      "ak_t2,缺周波动客户,周明远,2026-W08,520000,100,100,5,95,60",
      "ak_t2,缺周波动客户,周明远,2026-W10,550000,200,100,20,80,50",
    ].join("\n");
    importUsageCsv(gapCsv, "replace");
    const t2Rows = db.prepare("SELECT * FROM api_usage_weekly").all() as any[];
    const t2Eval = evaluateCustomers(t2Rows, [], "2026-W10").evaluations[0];
    assert.equal(t2Eval.consecutive_anomaly_weeks, 1, "缺 W09 时连续异常周只能为 1");
    assert.equal(t2Eval.raw_tier, "空耗预警", "缺周不应误触发【建议关停】");
    assert.equal(t2Eval.failure_rate_delta, null, "缺周不应把 W08 当成上周计算环比");
    assert.equal(t2Eval.download_rate_delta, null, "缺周不应计算失真下载率环比");
    console.log("   ✅ T2 通过：缺周不误判连续异常，周环比安全置空\n");

    // ------------------------------------------------------------------
    // T3: ISO 53 周跨年 & YYYY-MM-DD 历史重跑幂等性
    // ------------------------------------------------------------------
    console.log("▶️  [T3] 验证 ISO-8601 53 周跨年偏移 & 日期型有效期历史幂等...");
    assert.equal(addIsoWeeks("2026-W52", 1), "2026-W53", "2026 年含 W53");
    assert.equal(addIsoWeeks("2026-W52", 2), "2027-W01", "2026-W52 + 2 周应跨年到 2027-W01");
    assert.equal(addIsoWeeks("2025-W52", 1), "2026-W01", "2025 年为 52 周，+1 周应为 2026-W01");
    assert.equal(isNextIsoWeek("2026-W53", "2027-W01"), true);
    assert.equal(isNextIsoWeek("2026-W08", "2026-W10"), false);
    // 2026-W10 为 2026-03-02 ~ 2026-03-08；即使当前系统时间远晚于 2026-03-08，回测 W10 仍应有效
    assert.equal(
      isRuleValidForWeek("2026-03-05", "2026-W10"),
      true,
      "2026-03-05 落在 2026-W10 内，历史回测必须判定为有效"
    );
    assert.equal(
      isRuleValidForWeek("2026-03-01", "2026-W10"),
      false,
      "2026-03-01 早于 2026-W10 周一，历史回测应判定为过期"
    );
    console.log("   ✅ T3 通过：52/53 周跨年精确，历史日期回测不随系统时钟漂移\n");

    // ------------------------------------------------------------------
    // T4: 多风险并发标签 + 同客户双记忆规则并存
    // ------------------------------------------------------------------
    console.log("▶️  [T4] 验证多风险标签透出 + 同客户同时持有 grace_period 与 intervention_watch...");
    const multiRiskCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      "ak_t4,复合风险客户,陈思瑶,2026-W09,500000,100,100,30,70,10",
      "ak_t4,复合风险客户,陈思瑶,2026-W10,600000,120,100,40,60,6",
    ].join("\n");
    importUsageCsv(multiRiskCsv, "replace");
    const router = new OpsRouter();
    router.memory.addRule({
      ak_id: "ak_t4",
      customer_name: "复合风险客户",
      rule_type: "grace_period",
      reason: "BD 报备延后发布，宽限 2 周",
      valid_until: "2026-W12",
    });
    router.memory.addRule({
      ak_id: "ak_t4",
      customer_name: "复合风险客户",
      rule_type: "intervention_watch",
      reason: "已介入排查接口超时与 Badcase",
      valid_until: "2026-W12",
    });

    const t4Usage = db.prepare("SELECT * FROM api_usage_weekly").all() as any[];
    const t4Rules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as any[];
    const t4Eval = evaluateCustomers(t4Usage, t4Rules, "2026-W10").evaluations[0];

    assert.equal(t4Eval.effective_tier, "宽限期观察");
    assert.equal(t4Eval.active_memory_rules.length, 2, "同客户两类记忆应同时生效而不互相覆盖");
    assert.ok(t4Eval.risk_tags.includes("算力空耗-连续异常"));
    assert.ok(t4Eval.risk_tags.includes("硬失败预警"));
    assert.ok(t4Eval.risk_tags.includes("低下载Badcase"));
    assert.ok(
      t4Eval.secondary_risk_notes.length >= 2,
      "处于宽限期时仍应显式透出并发的高失败与低下载风险"
    );
    console.log("   ✅ T4 通过：多风险标签与双模式记忆并存，无信号吞没\n");

    // ------------------------------------------------------------------
    // T5: 干预恢复至「健康高产」/「潜力观察」仍输出恢复提示
    // ------------------------------------------------------------------
    console.log("▶️  [T5] 验证干预后直接恢复为「健康高产」仍触发挽留复测恢复提示...");
    const recoveredCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      "ak_t4,复合风险客户,陈思瑶,2026-W11,320000,120000,100,4,96,85",
    ].join("\n");
    importUsageCsv(recoveredCsv, "upsert");
    const t5Usage = db.prepare("SELECT * FROM api_usage_weekly").all() as any[];
    const t5Eval = evaluateCustomers(t5Usage, t4Rules, "2026-W11").evaluations[0];
    assert.equal(t5Eval.effective_tier, "健康高产");
    assert.ok(
      t5Eval.recommended_action.includes("✅ 挽留复测已恢复"),
      `恢复为健康高产时应包含恢复提示，实际为：${t5Eval.recommended_action}`
    );
    console.log("   ✅ T5 通过：健康高产态正确展示挽留复测恢复提示\n");

    // ------------------------------------------------------------------
    // T6: Worker / Watchdog 并发竞态（已熔断任务不被迟到 Worker 覆写）
    // ------------------------------------------------------------------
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
          bdScriptsMarkdown: "# late scripts",
        };
      },
    });

    const ack = router.dispatchWeeklyInspection("manual", "2026-W11");
    const workerRunPromise = slowWorker.processNextPendingTask();
    await reportStartedPromise;

    // 人为把 updated_at 拨回 75 秒前并运行 Watchdog 熔断
    const staleIso = new Date(Date.now() - 75_000).toISOString();
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(staleIso, ack.taskId);
    const watchdog = new TaskWatchdog({
      timeoutMs: 60_000,
      logFilePath: tempWatchdogLog,
    });
    const flagged = watchdog.checkOnce();
    assert.deepEqual(flagged, [ack.taskId], "Watchdog 应成功熔断超时任务");

    // 放行迟到的 Worker 返回，验证其不会覆盖 failed 状态
    releaseSlowReport();
    await workerRunPromise;

    const finalTask = db
      .prepare("SELECT status, error_message, result_summary FROM tasks WHERE id = ?")
      .get(ack.taskId) as {
      status: string;
      error_message: string | null;
      result_summary: string | null;
    };
    assert.equal(finalTask.status, "failed", "已熔断任务不得被迟到 Worker 覆写回 completed");
    assert.ok(finalTask.error_message?.includes("Watchdog 超时告警"));
    assert.equal(finalTask.result_summary, null, "被丢弃的过期结果不应写入 result_summary");
    console.log("   ✅ T6 通过：乐观锁成功拦截迟到 Worker，Watchdog 熔断状态完好\n");

    // ------------------------------------------------------------------
    // T7: Router 客户名含正则元字符不崩溃
    // ------------------------------------------------------------------
    console.log("▶️  [T7] 验证含正则特殊字符的客户名录入记忆不抛出 SyntaxError...");
    const regexCustomerCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      'ak_t7,"星火科技(华东)+测试[VIP]",赵婉清,2026-W11,500000,100,50,2,48,40',
    ].join("\n");
    importUsageCsv(regexCustomerCsv, "upsert");
    const regexReply = await router.handleUserMessage(
      "客户星火科技(华东)+测试[VIP]的BD说正在预制素材，给2周宽限期别关停"
    );
    assert.equal(regexReply.intent, "add_memory");
    assert.equal(regexReply.savedRule?.ak_id, "ak_t7");
    assert.ok(regexReply.savedRule?.reason.includes("预制素材"));
    console.log("   ✅ T7 通过：特殊字符客户名安全转义并成功落库\n");

    // ------------------------------------------------------------------
    // T8: LLM 在线故障自动降级到本地引擎
    // ------------------------------------------------------------------
    console.log("▶️  [T8] 验证 LLM 在线接口不可达时全链路平滑降级本地引擎...");
    const origKey = config.apiKey;
    const origBase = config.apiBase;
    try {
      config.apiKey = "sk-test-unreachable-key";
      config.apiBase = "http://127.0.0.1:1/v1";

      const intentFallback = await extractRouterIntentWithLlm(
        "memory list",
        [{ ak_id: "ak_t7", customer_name: "星火科技(华东)+测试[VIP]", bd_name: "赵婉清" }],
        "2026-W11"
      );
      assert.equal(intentFallback, null, "意图提取异常时应返回 null 交由本地规则降级");

      const qaFallback = await answerOpsQuestionWithLlm("本周谁最异常？", "2026-W11", [t5Eval]);
      assert.equal(qaFallback, null, "数据问答异常时应返回 null 交由本地统计引擎降级");

      const reportFallback = await generateInspectionReports("2026-W11", [t5Eval]);
      assert.equal(reportFallback.llmMode, "mock");
      assert.ok(reportFallback.model.includes("fallback-offline"));
      assert.ok(reportFallback.healthReportMarkdown.includes("AI API 全链路漏斗与算力健康周报"));
    } finally {
      config.apiKey = origKey;
      config.apiBase = origBase;
    }
    console.log("   ✅ T8 通过：LLM 故障时意图提取、问答、周报均无损降级离线引擎\n");

    console.log("================================================================");
    console.log("🎉 v0.3 可靠性专项测试 T1–T8 全部 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runReliabilityTests().catch((err) => {
  console.error("❌ v0.3 可靠性专项测试失败：", err);
  process.exit(1);
});
