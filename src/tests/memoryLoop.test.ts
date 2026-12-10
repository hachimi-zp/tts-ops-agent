import assert from "node:assert/strict";
import { getDb } from "../db/index.js";
import { seedDatabase } from "../db/seed.js";
import { OpsRouter } from "../agent/router.js";
import { OpsWorker } from "../agent/worker.js";
import type { InspectionResult } from "../types.js";

/**
 * 自动化闭环测试：跨会话记忆与防误杀机制（通用 Schema 版）
 */
async function runMemoryLoopTest(): Promise<void> {
  console.log("================================================================");
  console.log("🧪 自动化测试：跨会话记忆与防误杀闭环验证");
  console.log("================================================================\n");

  seedDatabase(true);
  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(1_000);

  const targetId = "cust_009";
  const targetName = "灰犀牛批量搬运社";

  try {
    db.prepare("DELETE FROM memory_rules WHERE target_id = ?").run(targetId);

    console.log("▶️  [Step 1] 触发第一次巡检（主体尚未录入宽限记忆）...");
    const ack1 = router.dispatchWeeklyInspection("manual");
    const task1 = await worker.waitForTask(ack1.taskId, 65_000);
    assert.equal(task1.status, "completed", "第一次巡检任务应成功完成");

    const result1 = JSON.parse(task1.result_summary || "{}") as InspectionResult;
    const evalBefore = result1.evaluations.find((e) => e.id === targetId);
    assert.ok(evalBefore, `巡检结果中应包含 ${targetId}`);
    assert.equal(evalBefore.effective_tier, "建议关停", `首次巡检时 ${targetName} 应被判定为【建议关停】`);
    assert.equal(evalBefore.active_memory_rule, null, "首次巡检时不应命中记忆规则");

    console.log(
      `   ✅ 断言通过：${targetName}（${targetId}）当前分级 = 【${evalBefore.effective_tier}】（连续异常 ${evalBefore.consecutive_anomaly_periods} 期）\n`
    );

    const userUtterance =
      "客户灰犀牛批量搬运社的负责人说他们下周统一上线发布，先给2周宽限期，暂时别关停";
    console.log(`▶️  [Step 2] 模拟运营对话输入：\n   🧑 "${userUtterance}"`);

    const reply = await router.handleUserMessage(userUtterance);
    console.log(`\n   🤖 Router 回复：\n${reply.reply}\n`);

    assert.equal(reply.intent, "add_memory", "Router 应识别为 add_memory 意图");
    assert.ok(reply.savedRule, "Router 应成功持久化记忆规则");
    assert.equal(reply.savedRule.target_id, targetId, "应精准提取 ID 为 cust_009");
    assert.equal(reply.savedRule.target_name, targetName, "应精准提取主体名");
    assert.equal(reply.savedRule.valid_until, "2026-W12", "2026-W10 + 2周应计算为 2026-W12");
    assert.ok(reply.savedRule.reason.includes("下周统一上线发布"), "豁免原因应保留关键信息");
    console.log("   ✅ 断言通过：自然语言实体提取与 memory_rules 落库成功！\n");

    console.log("▶️  [Step 3] 执行 `memory list` 核对当前生效记忆...");
    const listReply = await router.handleUserMessage("memory list");
    console.log(`${listReply.reply}\n`);
    assert.equal(listReply.intent, "list_memory");
    assert.ok(
      listReply.rules?.some((r) => r.target_id === targetId && r.status_label === "生效中"),
      "memory list 应展示新写入且处于生效中的规则"
    );
    console.log("   ✅ 断言通过：memory list 成功展示生效记忆！\n");

    console.log("▶️  [Step 4] 触发第二次巡检（验证跨会话记忆防误杀生效）...");
    const ack2 = router.dispatchWeeklyInspection("manual");
    const task2 = await worker.waitForTask(ack2.taskId, 65_000);
    assert.equal(task2.status, "completed", "第二次巡检任务应成功完成");

    const result2 = JSON.parse(task2.result_summary || "{}") as InspectionResult;
    const evalAfter = result2.evaluations.find((e) => e.id === targetId);
    assert.ok(evalAfter, `二次巡检结果中应包含 ${targetId}`);
    assert.equal(evalAfter.raw_tier, "建议关停", "原始数据仍触发建议关停阈值");
    assert.equal(evalAfter.effective_tier, "宽限期观察", `二次巡检时 ${targetName} 必须移入【宽限期观察】`);
    assert.ok(
      result2.healthReportMarkdown.includes("### 🟣 宽限期观察") &&
        result2.healthReportMarkdown.includes(targetName) &&
        result2.healthReportMarkdown.includes("下周统一上线发布"),
      "周报的【宽限期观察】板块必须包含名称及备注原因"
    );
    assert.equal(result2.summaryCounts["建议关停"], result1.summaryCounts["建议关停"] - 1);
    assert.equal(result2.summaryCounts["宽限期观察"], result1.summaryCounts["宽限期观察"] + 1);
    console.log("   ✅ 断言通过：二次巡检防误杀生效！\n");

    console.log("▶️  [Step 5] 验证过期记忆清理与单条删除指令...");
    const expiredRule = router.memory.addRule({
      target_id: "cust_014",
      target_name: "青禾农业科技",
      rule_type: "grace_period",
      reason: "测试用已过期宽限规则",
      valid_until: "2026-W01",
      created_by: "test_suite",
    });
    const cleanReply = await router.handleUserMessage("memory clean");
    assert.equal(cleanReply.purgedCount, 1, "应精准清理 1 条已过期规则");

    const tempRule = router.memory.addRule({
      target_id: "cust_015",
      target_name: "悦动健身私教课",
      rule_type: "watch_note",
      reason: "测试用临时备注（随后删除）",
      valid_until: "2026-W15",
      created_by: "test_suite",
    });
    const delReply = await router.handleUserMessage(`memory delete ${tempRule.id}`);
    assert.equal(delReply.deletedId, tempRule.id);
    assert.equal(
      router.memory.listRules().some((r) => r.id === tempRule.id),
      false,
      "删除后该规则不应再出现在列表中"
    );
    assert.ok(expiredRule.id > 0);
    console.log("   ✅ 断言通过：过期清理与指定删除均正常工作！\n");

    console.log("================================================================");
    console.log("🎉 全部 5 项跨会话记忆闭环断言 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
  }
}

runMemoryLoopTest().catch((err) => {
  console.error("❌ 自动化闭环测试失败：", err);
  process.exit(1);
});
