import assert from "node:assert/strict";
import { getDb } from "../db/index.js";
import { OpsRouter } from "../agent/router.js";
import { OpsWorker } from "../agent/worker.js";
import type { InspectionResult } from "../types.js";

/**
 * 自动化闭环测试：跨会话记忆与防误杀机制
 * 流程：
 *   1. 首次巡检 -> 断言客户 A（ak_009 灰犀牛批量搬运社）被判为【建议关停】
 *   2. 自然语言告知 Agent 给客户 A 2 周宽限期 -> 断言自动提取实体并写入 memory_rules
 *   3. 执行 `memory list` -> 断言新规则已生效可查
 *   4. 二次巡检 -> 断言客户 A 已从【建议关停】移出，归入【宽限期观察】且周报注明 BD 备注原因
 *   5. 验证过期清理 (`memory clean`) 与按 ID 删除 (`memory delete`)
 */
async function runMemoryLoopTest(): Promise<void> {
  console.log("================================================================");
  console.log("🧪 第三阶段自动化测试：跨会话记忆与防误杀闭环验证");
  console.log("================================================================\n");

  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(1_000);

  const targetAk = "ak_009";
  const targetName = "灰犀牛批量搬运社";

  try {
    // 准备阶段：清除目标客户可能残留的历史规则，确保测试起点干净可复现
    db.prepare("DELETE FROM memory_rules WHERE ak_id = ?").run(targetAk);

    // ------------------------------------------------------------------
    // Step 1: 首次巡检（无宽限记忆）
    // ------------------------------------------------------------------
    console.log("▶️  [Step 1] 触发第一次巡检（客户 A 尚未录入宽限记忆）...");
    const ack1 = router.dispatchWeeklyInspection("manual");
    const task1 = await worker.waitForTask(ack1.taskId, 65_000);
    assert.equal(task1.status, "completed", "第一次巡检任务应成功完成");

    const result1 = JSON.parse(task1.result_summary || "{}") as InspectionResult;
    const evalBefore = result1.evaluations.find((e) => e.ak_id === targetAk);
    assert.ok(evalBefore, `巡检结果中应包含 ${targetAk}`);
    assert.equal(
      evalBefore.effective_tier,
      "建议关停",
      `首次巡检时 ${targetName} 应被判定为【建议关停】`
    );
    assert.equal(evalBefore.active_memory_rule, null, "首次巡检时不应命中记忆规则");

    console.log(
      `   ✅ 断言通过：${targetName}（${targetAk}）当前分级 = 【${evalBefore.effective_tier}】（连续异常 ${evalBefore.consecutive_anomaly_weeks} 周）\n`
    );

    // ------------------------------------------------------------------
    // Step 2: 模拟运营人员用自然语言对 Router 录入宽限期规则
    // ------------------------------------------------------------------
    const userUtterance =
      "客户灰犀牛批量搬运社的BD说他们下周统一发视频，先给2周宽限期，暂时别关停";
    console.log(`▶️  [Step 2] 模拟运营对话输入：\n   🧑 "${userUtterance}"`);

    const reply = await router.handleUserMessage(userUtterance);
    console.log(`\n   🤖 Router 回复：\n${reply.reply}\n`);

    assert.equal(reply.intent, "add_memory", "Router 应识别为 add_memory 意图");
    assert.ok(reply.savedRule, "Router 应成功持久化记忆规则");
    assert.equal(reply.savedRule.ak_id, targetAk, "应精准提取 AK 为 ak_009");
    assert.equal(reply.savedRule.customer_name, targetName, "应精准提取客户名");
    assert.equal(reply.savedRule.valid_until, "2026-W12", "2026-W10 + 2周应计算为 2026-W12");
    assert.ok(
      reply.savedRule.reason.includes("下周统一发视频"),
      "豁免原因应保留 BD 反馈的关键信息"
    );
    console.log("   ✅ 断言通过：自然语言实体提取与 memory_rules 落库成功！\n");

    // ------------------------------------------------------------------
    // Step 3: 验证 `memory list` 查看所有生效记忆
    // ------------------------------------------------------------------
    console.log("▶️  [Step 3] 执行 `memory list` 核对当前生效记忆...");
    const listReply = await router.handleUserMessage("memory list");
    console.log(`${listReply.reply}\n`);
    assert.equal(listReply.intent, "list_memory");
    assert.ok(
      listReply.rules?.some(
        (r) => r.ak_id === targetAk && r.status_label === "生效中"
      ),
      "memory list 应展示新写入且处于生效中的规则"
    );
    console.log("   ✅ 断言通过：memory list 成功展示生效记忆！\n");

    // ------------------------------------------------------------------
    // Step 4: 再次触发巡检，验证客户 A 已移出【建议关停】进入【宽限期观察】
    // ------------------------------------------------------------------
    console.log("▶️  [Step 4] 触发第二次巡检（验证跨会话记忆防误杀生效）...");
    const ack2 = router.dispatchWeeklyInspection("manual");
    const task2 = await worker.waitForTask(ack2.taskId, 65_000);
    assert.equal(task2.status, "completed", "第二次巡检任务应成功完成");

    const result2 = JSON.parse(task2.result_summary || "{}") as InspectionResult;
    const evalAfter = result2.evaluations.find((e) => e.ak_id === targetAk);
    assert.ok(evalAfter, `二次巡检结果中应包含 ${targetAk}`);
    assert.equal(
      evalAfter.raw_tier,
      "建议关停",
      "原始数据仍触发建议关停阈值"
    );
    assert.equal(
      evalAfter.effective_tier,
      "宽限期观察",
      `二次巡检时 ${targetName} 必须移出【建议关停】，归入【宽限期观察】`
    );
    assert.ok(
      result2.healthReportMarkdown.includes("### 🟣 宽限期观察") &&
        result2.healthReportMarkdown.includes(targetName) &&
        result2.healthReportMarkdown.includes("下周统一发视频"),
      "周报的【宽限期观察】板块必须包含客户名及 BD 备注原因"
    );

    // 确认周报中【建议关停】数量减少 1，【宽限期观察】数量增加 1
    assert.equal(
      result2.summaryCounts["建议关停"],
      result1.summaryCounts["建议关停"] - 1,
      "建议关停客户数应减少 1 家"
    );
    assert.equal(
      result2.summaryCounts["宽限期观察"],
      result1.summaryCounts["宽限期观察"] + 1,
      "宽限期观察客户数应增加 1 家"
    );

    console.log("   ✅ 断言通过：二次巡检防误杀生效！前后对比：");
    console.log(
      `      • 建议关停人数：${result1.summaryCounts["建议关停"]} 家  -->  ${result2.summaryCounts["建议关停"]} 家`
    );
    console.log(
      `      • 宽限期观察人数：${result1.summaryCounts["宽限期观察"]} 家  -->  ${result2.summaryCounts["宽限期观察"]} 家`
    );
    console.log(
      `      • ${targetName}（${targetAk}）：【${evalBefore.effective_tier}】 --> 【${evalAfter.effective_tier}】\n`
    );

    // 截取第二次巡检报告中的【建议关停】与【宽限期观察】片段展示
    console.log("📄 第二次巡检周报关键片段预览（防误杀对比）：");
    const reportLines = result2.healthReportMarkdown.split("\n");
    const startIdx = reportLines.findIndex((l) => l.startsWith("### 🔴 建议关停"));
    const endIdx = reportLines.findIndex((l) => l.startsWith("### 🌟 潜力观察"));
    if (startIdx >= 0 && endIdx > startIdx) {
      console.log(reportLines.slice(startIdx, endIdx).join("\n"));
    }

    // ------------------------------------------------------------------
    // Step 5: 验证过期规则清理 (`memory clean`) 与按 ID 删除 (`memory delete`)
    // ------------------------------------------------------------------
    console.log("\n▶️  [Step 5] 验证过期记忆清理与单条删除指令...");
    const expiredRule = router.memory.addRule({
      ak_id: "ak_014",
      customer_name: "青禾农业短视频",
      rule_type: "grace_period",
      reason: "测试用已过期宽限规则",
      valid_until: "2026-W01",
      created_by: "test_suite",
    });
    const cleanReply = await router.handleUserMessage("memory clean");
    assert.equal(cleanReply.purgedCount, 1, "应精准清理 1 条已过期规则");
    console.log(`   ${cleanReply.reply}`);

    const tempRule = router.memory.addRule({
      ak_id: "ak_015",
      customer_name: "悦动健身私教课",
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
    console.log(`   ${delReply.reply}`);
    assert.ok(expiredRule.id > 0);
    console.log("   ✅ 断言通过：过期清理与指定删除均正常工作！\n");

    console.log("================================================================");
    console.log("🎉 全部 5 项自动化闭环断言 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
  }
}

runMemoryLoopTest().catch((err) => {
  console.error("❌ 自动化闭环测试失败：", err);
  process.exit(1);
});
