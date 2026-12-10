import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import type { CustomerEvaluation, InspectionResult } from "../types.js";

/**
 * v0.4 升级专项自动化测试（独立临时 SQLite，不污染本地数据）：
 *   1. 动态业务分级阈值持久化、生效与重置（rule_settings）
 *   2. Agent 6 大只读按需查库工具 + 多轮 Tool Calling 循环 + 大规模精简上下文裁剪
 *   3. 飞书双向交互卡片闭环（快捷按钮生成、URL Verification、Token 校验、v1/v2 回调写入记忆并触发重算）
 */
async function runV04UpgradeTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-ops-v04-"));
  process.env.DB_PATH = path.join(tempDir, "test_v04.db");

  const { getDb } = await import("../db/index.js");
  const { seedDatabase } = await import("../db/seed.js");
  const { evaluateCustomers } = await import("../rules/healthClassifier.js");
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
    // ------------------------------------------------------------------
    // Part 1: 规则阈值配置化与 SQLite 持久化
    // ------------------------------------------------------------------
    console.log("▶️  [Part 1] 验证业务分级阈值持久化、动态生效与重置...");
    assert.deepEqual(getRuleThresholds(), DEFAULT_RULE_THRESHOLDS);

    const updated = updateRuleThresholds({
      highFailureRatePct: 5,
      shutdownConsecutiveWeeks: 1,
    });
    assert.equal(updated.highFailureRatePct, 5);
    assert.equal(updated.shutdownConsecutiveWeeks, 1);
    assert.equal(getRuleThresholds().highFailureRatePct, 5, "阈值应持久化至 SQLite rule_settings");

    const usageRows = db.prepare("SELECT * FROM api_usage_weekly").all() as any[];
    const memoryRules = db
      .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
      .all() as any[];

    const customEval = evaluateCustomers(usageRows, memoryRules, "2026-W10", updated);
    const ak006 = customEval.evaluations.find((e) => e.ak_id === "ak_006");
    assert.equal(
      ak006?.effective_tier,
      "建议关停",
      "连续关停周数下调为 1 后，原本的空耗预警客户 ak_006 应立即升级为【建议关停】"
    );

    const reset = resetRuleThresholds();
    assert.deepEqual(reset, DEFAULT_RULE_THRESHOLDS);
    console.log("   ✅ Part 1 通过：规则阈值动态生效、持久化与重置均正常！\n");

    // ------------------------------------------------------------------
    // Part 2: Agent Tool Calling 多轮按需查库 & 精简上下文载荷
    // ------------------------------------------------------------------
    console.log("▶️  [Part 2] 验证 Agent 6 大工具、多轮 Tool Calling 与 200 客户上下文裁剪...");
    const { weekLabel, evaluations } = evaluateCustomers(
      usageRows,
      memoryRules,
      "2026-W10",
      DEFAULT_RULE_THRESHOLDS
    );

    const kpiToolRes = executeOpsTool("get_overview_kpi", {}, {
      weekLabel,
      evaluations,
      thresholds: DEFAULT_RULE_THRESHOLDS,
      memoryRules,
    });
    assert.equal(kpiToolRes.totalCustomers, 19);

    const detailToolRes = executeOpsTool(
      "get_customer_detail",
      { query: "麦田知识科普馆" },
      { weekLabel, evaluations, thresholds: DEFAULT_RULE_THRESHOLDS, memoryRules }
    ) as { found: boolean; customer?: { ak_id: string } };
    assert.equal(detailToolRes.found, true);
    assert.equal(detailToolRes.customer?.ak_id, "ak_018");

    const bdRankToolRes = executeOpsTool("get_bd_waste_ranking", {}, {
      weekLabel,
      evaluations,
      thresholds: DEFAULT_RULE_THRESHOLDS,
      memoryRules,
    }) as { ranking: Array<{ bd_name: string; total_wasted_chars: number }> };
    assert.ok(bdRankToolRes.ranking.length > 0);

    // 模拟 2 轮 OpenAI Tool Calling 循环
    let callRound = 0;
    const mockChatCreator = async (
      params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming
    ): Promise<OpenAI.Chat.Completions.ChatCompletion> => {
      callRound++;
      assert.ok(Array.isArray(params.tools) && params.tools.length === 6, "应声明 6 个业务查询工具");

      if (callRound === 1) {
        // 验证第 1 轮用户消息未塞入全量客户 JSON
        const userMsg = params.messages.find((m) => m.role === "user");
        assert.ok(
          typeof userMsg?.content === "string" && userMsg.content.length < 200,
          "首轮 Prompt 不应灌入全量客户 JSON"
        );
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
                    id: "call_bd_2",
                    type: "function",
                    function: { name: "get_bd_waste_ranking", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        };
      }

      // 第 2 轮应收到两条 role='tool' 的精确结果
      const toolMsgs = params.messages.filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 2, "第 2 轮应回填 2 条工具执行结果");
      const firstPayload = JSON.parse(String(toolMsgs[0].content));
      assert.equal(firstPayload.totalCustomers, 19);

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
              content: `本周（${weekLabel}）共巡检 19 家客户，已通过工具查得空耗排行首位 BD。`,
              refusal: null,
            },
          },
        ],
      };
    };

    const agentRes = await answerOpsQuestionWithLlm(
      "本周大盘和哪个 BD 空耗最严重？",
      weekLabel,
      evaluations,
      {
        thresholds: DEFAULT_RULE_THRESHOLDS,
        memoryRules,
        chatCreator: mockChatCreator,
      }
    );
    assert.ok(agentRes, "Tool Calling Agent 应返回最终回答");
    assert.deepEqual(
      agentRes.toolTrace.map((t) => t.name),
      ["get_overview_kpi", "get_bd_waste_ranking"]
    );
    assert.ok(agentRes.answer.includes("19 家客户"));

    // 校验 200 客户规模下周报精简载荷不会全量爆炸
    const synthetic200: CustomerEvaluation[] = Array.from({ length: 200 }, (_, idx) => ({
      ...evaluations[evaluations.length - 1],
      ak_id: `ak_syn_${idx}`,
      customer_name: `常规客户_${idx}`,
      raw_tier: idx < 80 ? "空耗预警" : "常规平稳",
      effective_tier: idx < 80 ? "空耗预警" : "常规平稳",
    }));
    const leanPayload = buildLeanInspectionPromptPayload(
      "2026-W10",
      synthetic200,
      DEFAULT_RULE_THRESHOLDS
    );
    assert.equal(leanPayload.abnormal_and_watch_customers.length, 60, "异常明细应截断在 60 家以内");
    assert.equal(leanPayload.abnormal_truncated_count, 20, "应明确标注截断数量 20");
    assert.equal(leanPayload.normal_customers_aggregate.total_count, 120, "120 家常规客户以聚合摘要表达");
    console.log("   ✅ Part 2 通过：Tool Calling 2 轮按需查库与大规模精简上下文均验证通过！\n");

    // ------------------------------------------------------------------
    // Part 3: 飞书交互卡片快捷按钮 & 双向回调闭环
    // ------------------------------------------------------------------
    console.log("▶️  [Part 3] 验证飞书交互卡片快捷按钮、URL 握手、Token 校验与双向记忆落库...");
    const initAck = router.dispatchWeeklyInspection("manual", "2026-W10");
    const initTask = await worker.waitForTask(initAck.taskId, 20_000);
    assert.equal(initTask.status, "completed");
    const initInspection = JSON.parse(initTask.result_summary || "{}") as InspectionResult;

    const cardPayload = buildFeishuAlertCard(initInspection) as {
      card: { elements: Array<{ tag: string; actions?: Array<{ value: Record<string, unknown> }> }> };
    };
    const actionBlock = cardPayload.card.elements.find((el) => el.tag === "action");
    assert.ok(actionBlock && (actionBlock.actions?.length || 0) >= 2, "飞书告警卡片应包含快捷治理按钮");

    // 3.1 URL Verification 握手与 Token 强校验
    const badTokenRes = handleFeishuCardCallback(
      { type: "url_verification", challenge: "chal_123", token: "wrong_token" },
      router,
      "secret_token_xyz"
    );
    assert.equal(badTokenRes.statusCode, 401, "错误 Token 必须被 401 拦截");

    const okChallengeRes = handleFeishuCardCallback(
      { type: "url_verification", challenge: "chal_123", token: "secret_token_xyz" },
      router,
      "secret_token_xyz"
    );
    assert.equal(okChallengeRes.statusCode, 200);
    assert.equal(okChallengeRes.body.challenge, "chal_123");

    // 3.2 Schema v2.0 回调：一键给 ak_009 授予 2 周宽限
    const graceCallback = handleFeishuCardCallback(
      {
        schema: "2.0",
        header: { token: "secret_token_xyz", event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_bd_zhao" },
          action: {
            value: {
              action_type: "grant_grace",
              ak_id: "ak_009",
              customer_name: "灰犀牛批量搬运社",
              weeks: 2,
              reason: "飞书卡片一键宽限：BD 报备延后发布",
            },
          },
        },
      },
      router,
      "secret_token_xyz"
    );
    assert.equal(graceCallback.statusCode, 200);
    assert.equal(graceCallback.savedRule?.ak_id, "ak_009");
    assert.equal(graceCallback.savedRule?.rule_type, "grace_period");
    assert.equal(graceCallback.savedRule?.created_by, "feishu:ou_bd_zhao");
    assert.ok(graceCallback.taskId);

    const graceTask = await worker.waitForTask(graceCallback.taskId!, 20_000);
    assert.equal(graceTask.status, "completed");
    const afterGraceResult = JSON.parse(graceTask.result_summary || "{}") as InspectionResult;
    const ak009After = afterGraceResult.evaluations.find((e) => e.ak_id === "ak_009");
    assert.equal(
      ak009After?.effective_tier,
      "宽限期观察",
      "飞书回调写入宽限记忆并重算后，ak_009 应进入【宽限期观察】"
    );

    // 3.3 Schema v1.0 回调：一键给 ak_018 标记 Badcase 干预复测观察
    const interventionCallback = handleFeishuCardCallback(
      {
        token: "secret_token_xyz",
        open_id: "ou_ops_chen",
        action: {
          value: {
            action_type: "start_intervention",
            ak_id: "ak_018",
            customer_name: "麦田知识科普馆",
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
    const ak018After = afterIntervResult.evaluations.find((e) => e.ak_id === "ak_018");
    assert.equal(
      ak018After?.effective_tier,
      "干预复测观察",
      "飞书回调标记排查并重算后，ak_018 应进入【干预复测观察】"
    );
    console.log("   ✅ Part 3 通过：飞书双向回调握手、鉴权、写入双记忆与自动重算闭环 100% 通过！\n");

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
