import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import type { EntityEvaluation, InspectionResult } from "../types.js";

/**
 * v0.4 升级专项自动化测试（通用 Schema 版）：
 *   1. 动态业务分级阈值持久化、生效与重置（rule_settings）
 *   2. Agent 7 大只读按需查库工具 + 多轮 Tool Calling 循环 + 大规模精简上下文裁剪
 *   3. 飞书双向交互卡片闭环（快捷按钮、URL Verification、Token 校验、v1/v2 回调写入记忆并重算）
 */
async function runV04UpgradeTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-v04-"));
  process.env.DB_PATH = path.join(tempDir, "test_v04.db");

  const { getDb } = await import("../db/index.js");
  const { seedDatabase } = await import("../db/seed.js");
  const { evaluateEntities } = await import("../rules/healthClassifier.js");
  const {
    DEFAULT_RULE_THRESHOLDS,
    getRuleThresholds,
    resetRuleThresholds,
    updateRuleThresholds,
  } = await import("../rules/ruleConfigService.js");
  const { buildLeanInspectionPromptPayload, executeOpsTool } = await import("../agent/tools.js");
  const { answerOpsQuestionWithLlm } = await import("../llm/client.js");
  const { OpsRouter } = await import("../agent/router.js");
  const { OpsWorker } = await import("../agent/worker.js");
  const { buildFeishuAlertCard, handleFeishuCardCallback } = await import(
    "../integrations/feishu.js"
  );

  console.log("================================================================");
  console.log("🧪 v0.4 架构升级专项测试：可配阈值 + Tool Calling + 飞书双向闭环");
  console.log("================================================================\n");

  const db = getDb();
  seedDatabase(true);

  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(300);

  try {
    // Part 1: 规则阈值配置化与 SQLite 持久化
    console.log("▶️  [Part 1] 验证业务分级阈值持久化、动态生效与重置...");
    assert.deepEqual(getRuleThresholds(), DEFAULT_RULE_THRESHOLDS);

    const updated = updateRuleThresholds({
      highFailureRatePct: 5,
      shutdownConsecutivePeriods: 1,
    });
    assert.equal(updated.highFailureRatePct, 5);
    assert.equal(updated.shutdownConsecutivePeriods, 1);
    assert.equal(getRuleThresholds().highFailureRatePct, 5);

    const usageRows = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const memoryRules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as any[];

    const customEval = evaluateEntities(usageRows, memoryRules, "2026-W10", updated);
    const e006 = customEval.evaluations.find((e) => e.id === "cust_006");
    assert.equal(e006?.effective_tier, "建议关停");

    const reset = resetRuleThresholds();
    assert.deepEqual(reset, DEFAULT_RULE_THRESHOLDS);
    console.log("   ✅ Part 1 通过！\n");

    // Part 2: Agent Tool Calling 多轮按需查库 & 精简上下文载荷
    console.log("▶️  [Part 2] 验证 Agent 7 大工具、多轮 Tool Calling 与 200 主体上下文裁剪...");
    const { periodLabel, evaluations } = evaluateEntities(
      usageRows,
      memoryRules,
      "2026-W10",
      DEFAULT_RULE_THRESHOLDS
    );

    const kpiToolRes = executeOpsTool("get_overview_kpi", {}, {
      periodLabel,
      evaluations,
      thresholds: DEFAULT_RULE_THRESHOLDS,
      memoryRules,
    });
    assert.equal(kpiToolRes.totalEntities, 19);

    const detailToolRes = executeOpsTool(
      "get_entity_detail",
      { query: "麦田知识科普馆" },
      { periodLabel, evaluations, thresholds: DEFAULT_RULE_THRESHOLDS, memoryRules }
    ) as { found: boolean; entity?: { id: string } };
    assert.equal(detailToolRes.found, true);
    assert.equal(detailToolRes.entity?.id, "cust_018");

    const ownerRankToolRes = executeOpsTool("get_owner_waste_ranking", {}, {
      periodLabel,
      evaluations,
      thresholds: DEFAULT_RULE_THRESHOLDS,
      memoryRules,
    }) as { ranking: Array<{ owner: string; total_wasted_usage: number }> };
    assert.ok(ownerRankToolRes.ranking.length > 0);

    let callRound = 0;
    const mockChatCreator = async (
      params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
    ): Promise<OpenAI.Chat.Completions.ChatCompletion> => {
      callRound++;
      assert.ok(Array.isArray(params.tools) && params.tools.length === 7, "应声明 7 个通用查库工具");

      if (callRound === 1) {
        const userMsg = params.messages.find((m) => m.role === "user");
        assert.ok(typeof userMsg?.content === "string" && userMsg.content.length < 200);
        return {
          id: "chatcmpl_mock_1",
          object: "chat.completion",
          created: Date.now(),
          model: "mock-tool-model",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              logprobs: null,
              message: {
                role: "assistant",
                content: null,
                refusal: null,
                tool_calls: [
                  {
                    id: "call_kpi_1",
                    type: "function",
                    function: { name: "get_overview_kpi", arguments: "{}" },
                  },
                  {
                    id: "call_owner_2",
                    type: "function",
                    function: { name: "get_owner_waste_ranking", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        };
      }

      const toolMsgs = params.messages.filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 2);
      const firstPayload = JSON.parse(String(toolMsgs[0].content));
      assert.equal(firstPayload.totalEntities, 19);

      return {
        id: "chatcmpl_mock_2",
        object: "chat.completion",
        created: Date.now(),
        model: "mock-tool-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            logprobs: null,
            message: {
              role: "assistant",
              content: `本期（${periodLabel}）共巡检 19 个主体，已通过工具查得空耗排行首位负责人。`,
              refusal: null,
            },
          },
        ],
      };
    };

    const agentRes = await answerOpsQuestionWithLlm(
      "本期大盘和哪个负责人空耗最严重？",
      periodLabel,
      evaluations,
      {
        thresholds: DEFAULT_RULE_THRESHOLDS,
        memoryRules,
        chatCreator: mockChatCreator,
      }
    );
    assert.ok(agentRes);
    assert.deepEqual(
      agentRes.toolTrace.map((t) => t.name),
      ["get_overview_kpi", "get_owner_waste_ranking"]
    );
    assert.ok(agentRes.answer.includes("19 个主体"));

    const synthetic200: EntityEvaluation[] = Array.from({ length: 200 }, (_, idx) => ({
      ...evaluations[evaluations.length - 1],
      id: `syn_${idx}`,
      name: `常规主体_${idx}`,
      raw_tier: idx < 80 ? "空耗预警" : "常规平稳",
      effective_tier: idx < 80 ? "空耗预警" : "常规平稳",
    }));
    const leanPayload = buildLeanInspectionPromptPayload(
      "2026-W10",
      synthetic200,
      DEFAULT_RULE_THRESHOLDS
    );
    assert.equal(leanPayload.abnormal_and_watch_entities.length, 60);
    assert.equal(leanPayload.abnormal_truncated_count, 20);
    assert.equal(leanPayload.normal_entities_aggregate.total_count, 120);
    console.log("   ✅ Part 2 通过！\n");

    // Part 3: 飞书交互卡片快捷按钮 & 双向回调闭环
    console.log("▶️  [Part 3] 验证飞书交互卡片快捷按钮、URL 握手、Token 校验与双向记忆落库...");
    const initAck = router.dispatchWeeklyInspection("manual", "2026-W10");
    const initTask = await worker.waitForTask(initAck.taskId, 20_000);
    assert.equal(initTask.status, "completed");
    const initInspection = JSON.parse(initTask.result_summary || "{}") as InspectionResult;

    const cardPayload = buildFeishuAlertCard(initInspection) as {
      card: { elements: Array<{ tag: string; actions?: Array<{ value: Record<string, unknown> }> }> };
    };
    const actionBlock = cardPayload.card.elements.find((el) => el.tag === "action");
    assert.ok(actionBlock && (actionBlock.actions?.length || 0) >= 2);

    const badTokenRes = handleFeishuCardCallback(
      { type: "url_verification", challenge: "chal_123", token: "wrong_token" },
      router,
      "secret_token_xyz"
    );
    assert.equal(badTokenRes.statusCode, 401);

    const okChallengeRes = handleFeishuCardCallback(
      { type: "url_verification", challenge: "chal_123", token: "secret_token_xyz" },
      router,
      "secret_token_xyz"
    );
    assert.equal(okChallengeRes.statusCode, 200);
    assert.equal(okChallengeRes.body.challenge, "chal_123");

    const graceCallback = handleFeishuCardCallback(
      {
        schema: "2.0",
        header: { token: "secret_token_xyz", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_owner_zhao" },
          action: {
            value: {
              action_type: "grant_grace",
              id: "cust_009",
              name: "灰犀牛批量搬运社",
              weeks: 2,
              reason: "飞书卡片一键宽限：负责人报备延后发布",
            },
          },
        },
      },
      router,
      "secret_token_xyz"
    );
    assert.equal(graceCallback.statusCode, 200);
    assert.equal(graceCallback.savedRule?.target_id, "cust_009");
    assert.equal(graceCallback.savedRule?.rule_type, "grace_period");
    assert.equal(graceCallback.savedRule?.created_by, "feishu:ou_owner_zhao");
    assert.ok(graceCallback.taskId);

    const graceTask = await worker.waitForTask(graceCallback.taskId!, 20_000);
    assert.equal(graceTask.status, "completed");
    const afterGraceResult = JSON.parse(graceTask.result_summary || "{}") as InspectionResult;
    assert.equal(
      afterGraceResult.evaluations.find((e) => e.id === "cust_009")?.effective_tier,
      "宽限期观察"
    );

    const interventionCallback = handleFeishuCardCallback(
      {
        token: "secret_token_xyz",
        open_id: "ou_ops_chen",
        action: {
          value: {
            action_type: "start_intervention",
            id: "cust_018",
            name: "麦田知识科普馆",
            weeks: 2,
            reason: "飞书卡片一键标记：已抽检 Badcase 并回访",
          },
        },
      },
      router,
      "secret_token_xyz"
    );
    assert.equal(interventionCallback.statusCode, 200);
    assert.equal(interventionCallback.savedRule?.rule_type, "intervention_watch");

    const intervTask = await worker.waitForTask(interventionCallback.taskId!, 20_000);
    assert.equal(intervTask.status, "completed");
    const afterIntervResult = JSON.parse(intervTask.result_summary || "{}") as InspectionResult;
    assert.equal(
      afterIntervResult.evaluations.find((e) => e.id === "cust_018")?.effective_tier,
      "干预复测观察"
    );
    console.log("   ✅ Part 3 通过！\n");

    console.log("================================================================");
    console.log("🎉 v0.4 全部架构升级专项断言 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runV04UpgradeTests().catch((err) => {
  console.error("❌ v0.4 架构升级专项测试失败：", err);
  process.exit(1);
});
