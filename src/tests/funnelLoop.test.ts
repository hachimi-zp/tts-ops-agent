import assert from "node:assert/strict";
import { getDb } from "../db/index.js";
import { seedDatabase } from "../db/seed.js";
import { importUsageCsv } from "../db/csvImporter.js";
import { OpsRouter } from "../agent/router.js";
import { OpsWorker } from "../agent/worker.js";
import type { InspectionResult } from "../types.js";

/**
 * v0.2 自动化闭环测试：全链路漏斗监测（高失败/生成未下载 Badcase）+ 干预复测记忆 + 本地 CSV 导入验证
 * 流程：
 *   1. 初始化 19 家仿真客户数据，触发首次巡检（2026-W10）
 *      -> 断言高失败客户(ak_016/ak_017)归类【高失败预警】，生成未下载客户(ak_018/ak_019)归类【低下载预警】
 *   2. 自然语言提问「哪些客户生成了没下载或失败率高？」
 *      -> 断言 Router 精准定位高失败与未下载 Badcase 客户名单
 *   3. 自然语言录入干预复测记忆「已对麦田知识科普馆排查Badcase并发送新版教程，观察2周」
 *      -> 断言写入 rule_type='intervention_watch'，二次巡检后 ak_018 转入【干预复测观察】
 *   4. 使用中文表头 CSV 导入下一周（2026-W11）复测数据（麦田下载率反弹至 70%，锐思失败率降至 8%）
 *      -> 断言三次巡检后 ak_018 自动识别为【挽留复测已恢复平稳】且 download_rate_delta = +59%
 */
async function runFunnelLoopTest(): Promise<void> {
  console.log("================================================================");
  console.log("🧪 v0.2 自动化测试：全链路漏斗监测 + Badcase 干预复测 + CSV 导入闭环");
  console.log("================================================================\n");

  seedDatabase(true);
  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(500);

  try {
    db.prepare("DELETE FROM memory_rules WHERE ak_id IN ('ak_016', 'ak_018')").run();

    // ------------------------------------------------------------------
    // Step 1: 首次全链路巡检，识别高失败与低下载 Badcase 客户
    // ------------------------------------------------------------------
    console.log("▶️  [Step 1] 触发 2026-W10 全链路漏斗巡检...");
    const ack1 = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task1 = await worker.waitForTask(ack1.taskId, 30_000);
    assert.equal(task1.status, "completed", "首次漏斗巡检应成功完成");

    const result1 = JSON.parse(task1.result_summary || "{}") as InspectionResult;
    assert.ok(result1.totalTasksSubmitted > 0, "总发起生成数应大于 0");
    assert.ok(result1.overallFailureRate > 0, "全局生成失败率应大于 0");
    assert.ok(result1.overallDownloadRate > 0, "全局生成->下载转化率应大于 0");

    const ak16 = result1.evaluations.find((e) => e.ak_id === "ak_016");
    const ak17 = result1.evaluations.find((e) => e.ak_id === "ak_017");
    const ak18 = result1.evaluations.find((e) => e.ak_id === "ak_018");
    const ak19 = result1.evaluations.find((e) => e.ak_id === "ak_019");

    assert.equal(ak16?.effective_tier, "高失败预警", "ak_016 锐思英语口语社应命中【高失败预警】");
    assert.equal(ak16?.churn_risk_signal, "硬失败流失风险");
    assert.equal(ak17?.effective_tier, "高失败预警", "ak_017 晨星电商直播间应命中【高失败预警】");
    assert.equal(ak18?.effective_tier, "低下载预警", "ak_018 麦田知识科普馆应命中【低下载预警】");
    assert.equal(ak18?.churn_risk_signal, "效果不满/Badcase流失风险");
    assert.equal(ak19?.effective_tier, "低下载预警", "ak_019 灵动演绎工作室应命中【低下载预警】");

    assert.ok(result1.healthReportMarkdown.includes("高失败预警"), "周报应包含高失败预警板块");
    assert.ok(result1.healthReportMarkdown.includes("低下载预警"), "周报应包含低下载预警板块");
    console.log(
      `   ✅ 断言通过：高失败预警 ${result1.summaryCounts["高失败预警"]} 家，低下载预警 ${result1.summaryCounts["低下载预警"]} 家`
    );
    console.log(
      `      • ak_016 失败率 = ${ak16?.failure_rate}% (${ak16?.latest_tasks_failed}/${ak16?.latest_tasks_submitted})`
    );
    console.log(
      `      • ak_018 下载率 = ${ak18?.download_rate}% (${ak18?.latest_tasks_downloaded}/${ak18?.latest_tasks_succeeded})，周环比 ${ak18?.download_rate_delta}%\n`
    );

    // ------------------------------------------------------------------
    // Step 2: 自然语言问答排查高失败 / 生成未下载客户
    // ------------------------------------------------------------------
    console.log("▶️  [Step 2] 测试自然语言问答「哪些客户生成了没下载或失败率高？」...");
    const qaReply = await router.handleUserMessage("哪些客户生成了没下载或失败率高？");
    assert.equal(qaReply.intent, "query_analytics", "应识别为数据问答意图");
    assert.ok(qaReply.reply.includes("锐思英语口语社"), "问答回复应点名高失败客户锐思英语口语社");
    assert.ok(qaReply.reply.includes("麦田知识科普馆"), "问答回复应点名低下载 Badcase 客户麦田知识科普馆");
    console.log("   ✅ 断言通过：Router 精准返回高失败与生成未下载客户清单！\n");

    // ------------------------------------------------------------------
    // Step 3: 自然语言录入 Badcase 干预复测记忆 (intervention_watch)
    // ------------------------------------------------------------------
    const interventionMsg = "已对麦田知识科普馆排查Badcase并发送新版教程，观察2周";
    console.log(`▶️  [Step 3] 录入干预复测记忆：\n   🧑 "${interventionMsg}"`);
    const memReply = await router.handleUserMessage(interventionMsg);
    assert.equal(memReply.intent, "add_memory");
    assert.ok(memReply.savedRule, "应成功保存干预复测记忆");
    assert.equal(memReply.savedRule.ak_id, "ak_018");
    assert.equal(
      memReply.savedRule.rule_type,
      "intervention_watch",
      "Badcase 排查/教程挽留动作应写入 intervention_watch 规则类型"
    );
    assert.equal(memReply.savedRule.valid_until, "2026-W12");

    const ack2 = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task2 = await worker.waitForTask(ack2.taskId, 30_000);
    assert.equal(task2.status, "completed");
    const result2 = JSON.parse(task2.result_summary || "{}") as InspectionResult;
    const ak18Watch = result2.evaluations.find((e) => e.ak_id === "ak_018");
    assert.equal(
      ak18Watch?.effective_tier,
      "干预复测观察",
      "命中 intervention_watch 后，ak_018 应从【低下载预警】转入【干预复测观察】"
    );
    assert.ok(
      result2.healthReportMarkdown.includes("干预复测观察"),
      "周报应单列【干预复测观察】板块"
    );
    console.log(
      `   ✅ 断言通过：ak_018 已进入【${ak18Watch?.effective_tier}】（截止 ${memReply.savedRule.valid_until}）\n`
    );

    // ------------------------------------------------------------------
    // Step 4: 通过中文表头 CSV 导入下一周 (2026-W11) 复测恢复数据
    // ------------------------------------------------------------------
    console.log("▶️  [Step 4] 使用中文表头 CSV 导入 2026-W11 复测恢复数据...");
    const nextWeekCsv = [
      "客户ID,客户名称,负责人,周次,消耗字符,播放量,发起生成数,失败数,下载数",
      "ak_018,麦田知识科普馆,陈思瑶,2026-W11,195000,38000,104,4,70",
      "ak_016,锐思英语口语社,林晓峰,2026-W11,175000,29000,150,12,110",
    ].join("\n");

    const importSummary = importUsageCsv(nextWeekCsv, "upsert");
    assert.equal(importSummary.importedRows, 2, "应成功导入 2 行 CSV 数据");
    assert.deepEqual(importSummary.weeks, ["2026-W11"]);

    const ack3 = router.dispatchWeeklyInspection("manual", "2026-W11");
    const task3 = await worker.waitForTask(ack3.taskId, 30_000);
    assert.equal(task3.status, "completed");
    const result3 = JSON.parse(task3.result_summary || "{}") as InspectionResult;

    const ak18Recovered = result3.evaluations.find((e) => e.ak_id === "ak_018");
    const ak16Recovered = result3.evaluations.find((e) => e.ak_id === "ak_016");

    assert.ok(ak18Recovered, "2026-W11 巡检应包含 ak_018");
    assert.equal(ak18Recovered.latest_tasks_succeeded, 100, "CSV 未传成功数时应自动补齐为 104 - 4 = 100");
    assert.equal(ak18Recovered.download_rate, 70, "ak_018 复测下载率应回升至 70%");
    assert.equal(ak18Recovered.download_rate_delta, 59, "ak_018 下载率周环比应为 +59%（70% - 11%）");
    assert.equal(ak18Recovered.effective_tier, "常规平稳", "ak_018 干预后应恢复为【常规平稳】");
    assert.ok(
      ak18Recovered.recommended_action.includes("挽留复测已恢复平稳"),
      "干预恢复后的建议文案应明确标记复测已恢复平稳"
    );

    assert.ok(ak16Recovered, "2026-W11 巡检应包含 ak_016");
    assert.equal(ak16Recovered.failure_rate, 8, "ak_016 失败率应从 42.5% 降至 8%");
    assert.equal(ak16Recovered.failure_rate_delta, -34.5, "ak_016 失败率周环比应为 -34.5%");
    assert.equal(ak16Recovered.effective_tier, "常规平稳", "ak_016 修复后应恢复为【常规平稳】");

    console.log("   ✅ 断言通过：CSV 自动补全漏斗字段 + 干预复测周环比恢复验证成功！");
    console.log(
      `      • ak_018 下载率：11.0% --> 70.0%（周环比 +${ak18Recovered.download_rate_delta}%）| ${ak18Recovered.recommended_action}`
    );
    console.log(
      `      • ak_016 失败率：42.5% --> 8.0%（周环比 ${ak16Recovered.failure_rate_delta}%）\n`
    );

    console.log("================================================================");
    console.log("🎉 v0.2 全链路漏斗监测、Badcase 干预复测与 CSV 导入闭环断言 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
    // 恢复干净的 19 家仿真演示数据，避免测试数据污染本地控制台
    seedDatabase(true);
  }
}

runFunnelLoopTest().catch((err) => {
  console.error("❌ v0.2 漏斗闭环测试失败：", err);
  process.exit(1);
});
