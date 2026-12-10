import assert from "node:assert/strict";
import { getDb } from "../db/index.js";
import { seedDatabase } from "../db/seed.js";
import { importUsageCsv } from "../db/csvImporter.js";
import { OpsRouter } from "../agent/router.js";
import { OpsWorker } from "../agent/worker.js";
import type { InspectionResult } from "../types.js";

/**
 * 自动化闭环测试：全链路漏斗监测（高失败/低采纳 Badcase）+ 干预复测记忆 + 本地 CSV 导入验证
 */
async function runFunnelLoopTest(): Promise<void> {
  console.log("================================================================");
  console.log("🧪 自动化测试：全链路漏斗监测 + Badcase 干预复测 + CSV 导入闭环");
  console.log("================================================================\n");

  seedDatabase(true);
  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(500);

  try {
    db.prepare("DELETE FROM memory_rules WHERE target_id IN ('cust_016', 'cust_018')").run();

    console.log("▶️  [Step 1] 触发 2026-W10 全链路漏斗巡检...");
    const ack1 = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task1 = await worker.waitForTask(ack1.taskId, 30_000);
    assert.equal(task1.status, "completed", "首次漏斗巡检应成功完成");

    const result1 = JSON.parse(task1.result_summary || "{}") as InspectionResult;
    assert.ok(result1.totalSubmitted > 0, "总发起数应大于 0");
    assert.ok(result1.overallFailureRate > 0, "全局失败率应大于 0");
    assert.ok(result1.overallAdoptionRate > 0, "全局采纳率应大于 0");

    const e16 = result1.evaluations.find((e) => e.id === "cust_016");
    const e17 = result1.evaluations.find((e) => e.id === "cust_017");
    const e18 = result1.evaluations.find((e) => e.id === "cust_018");
    const e19 = result1.evaluations.find((e) => e.id === "cust_019");

    assert.equal(e16?.effective_tier, "高失败预警", "cust_016 锐思英语口语社应命中【高失败预警】");
    assert.equal(e16?.churn_risk_signal, "硬失败流失风险");
    assert.equal(e17?.effective_tier, "高失败预警", "cust_017 晨星电商直播间应命中【高失败预警】");
    assert.equal(e18?.effective_tier, "低采纳预警", "cust_018 麦田知识科普馆应命中【低采纳预警】");
    assert.equal(e18?.churn_risk_signal, "效果不满/Badcase流失风险");
    assert.equal(e19?.effective_tier, "低采纳预警", "cust_019 灵动演绎工作室应命中【低采纳预警】");

    assert.ok(result1.healthReportMarkdown.includes("高失败预警"));
    assert.ok(result1.healthReportMarkdown.includes("低采纳预警"));
    console.log(
      `   ✅ 断言通过：高失败预警 ${result1.summaryCounts["高失败预警"]} 个，低采纳预警 ${result1.summaryCounts["低采纳预警"]} 个\n`
    );

    console.log("▶️  [Step 2] 测试自然语言问答「哪些客户采纳率低或失败率高？」...");
    const qaReply = await router.handleUserMessage("哪些客户采纳率低或失败率高？");
    assert.equal(qaReply.intent, "query_analytics");
    assert.ok(qaReply.reply.includes("锐思英语口语社"));
    assert.ok(qaReply.reply.includes("麦田知识科普馆"));
    console.log("   ✅ 断言通过：Router 精准返回高失败与低采纳 Badcase 清单！\n");

    const interventionMsg = "已对麦田知识科普馆排查Badcase并发送新版教程，观察2周";
    console.log(`▶️  [Step 3] 录入干预复测记忆：\n   🧑 "${interventionMsg}"`);
    const memReply = await router.handleUserMessage(interventionMsg);
    assert.equal(memReply.intent, "add_memory");
    assert.ok(memReply.savedRule);
    assert.equal(memReply.savedRule.target_id, "cust_018");
    assert.equal(memReply.savedRule.rule_type, "intervention_watch");
    assert.equal(memReply.savedRule.valid_until, "2026-W12");

    const ack2 = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task2 = await worker.waitForTask(ack2.taskId, 30_000);
    assert.equal(task2.status, "completed");
    const result2 = JSON.parse(task2.result_summary || "{}") as InspectionResult;
    const e18Watch = result2.evaluations.find((e) => e.id === "cust_018");
    assert.equal(e18Watch?.effective_tier, "干预复测观察");
    assert.ok(result2.healthReportMarkdown.includes("干预复测观察"));
    console.log(`   ✅ 断言通过：cust_018 已进入【${e18Watch?.effective_tier}】\n`);

    console.log("▶️  [Step 4] 使用中文通用表头 CSV 导入 2026-W11 复测恢复数据...");
    const nextWeekCsv = [
      "客户ID,客户名称,负责人,周期,消耗量,有效产出,发起数,失败数,采纳数",
      "cust_018,麦田知识科普馆,陈思瑶,2026-W11,195000,38000,104,4,70",
      "cust_016,锐思英语口语社,林晓峰,2026-W11,175000,29000,150,12,110",
    ].join("\n");

    const importSummary = importUsageCsv(nextWeekCsv, "upsert");
    assert.equal(importSummary.importedRows, 2);
    assert.deepEqual(importSummary.periods, ["2026-W11"]);

    const ack3 = router.dispatchWeeklyInspection("manual", "2026-W11");
    const task3 = await worker.waitForTask(ack3.taskId, 30_000);
    assert.equal(task3.status, "completed");
    const result3 = JSON.parse(task3.result_summary || "{}") as InspectionResult;

    const e18Recovered = result3.evaluations.find((e) => e.id === "cust_018");
    const e16Recovered = result3.evaluations.find((e) => e.id === "cust_016");

    assert.ok(e18Recovered);
    assert.equal(e18Recovered.latest_succeeded, 100);
    assert.equal(e18Recovered.adoption_rate, 70);
    assert.equal(e18Recovered.adoption_rate_delta, 59);
    assert.equal(e18Recovered.effective_tier, "常规平稳");
    assert.ok(e18Recovered.recommended_action.includes("挽留复测已恢复平稳"));

    assert.ok(e16Recovered);
    assert.equal(e16Recovered.failure_rate, 8);
    assert.equal(e16Recovered.failure_rate_delta, -34.5);
    assert.equal(e16Recovered.effective_tier, "常规平稳");

    console.log("   ✅ 断言通过：CSV 自动补全漏斗字段 + 干预复测周环比恢复验证成功！\n");
    console.log("================================================================");
    console.log("🎉 全链路漏斗监测、Badcase 干预复测与 CSV 导入闭环断言 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
    seedDatabase(true);
  }
}

runFunnelLoopTest().catch((err) => {
  console.error("❌ 漏斗闭环测试失败：", err);
  process.exit(1);
});
