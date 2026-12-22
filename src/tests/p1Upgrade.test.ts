import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";

/**
 * v0.8 P1 全链路专项测试：
 *   P1-1: 零依赖多 Sheet .xlsx 直接解析 + 多表主键关联导入（含客群分层 segment 与旧 .xls 友好报错）
 *   P1-2: 周环比突变预警（"环比突变预警" 提前捕捉未破绝对红线的恶化）+ 客群分层差异化阈值（KA vs Trial）
 *   P1-3: 多轮会话持久化与中文指代消歧（"第一个 / 刚才那个"）+ 读写统一 10-Tool Calling 写前确认/取消流
 *   P1-4: 内置标准 MCP Server（真实 Stdio 子进程 JSON-RPC 2.0 握手、tools/list、tools/call 读+写）
 */
async function runP1UpgradeTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-p1-"));
  const dbPath = path.join(tempDir, "test_p1.db");
  process.env.DB_PATH = dbPath;

  const { buildMinimalXlsxBuffer, parseXlsxBuffer } = await import("../db/xlsxReader.js");
  const { importMultiTables } = await import("../db/multiTableImporter.js");
  const { getDb } = await import("../db/index.js");
  const { seedDatabase } = await import("../db/seed.js");
  const { evaluateEntities } = await import("../rules/healthClassifier.js");
  const {
    getRuleThresholds,
    upsertSegmentPolicy,
    listSegmentPolicies,
    deleteSegmentPolicy,
  } = await import("../rules/ruleConfigService.js");
  const { getDomainProfile } = await import("../rules/domainProfileService.js");
  const { OpsRouter } = await import("../agent/router.js");
  const { runUnifiedAgentTurnWithLlm } = await import("../llm/client.js");
  const { OPS_UNIFIED_TOOLS } = await import("../agent/tools.js");

  console.log("================================================================");
  console.log("🧪 v0.8 P1 专项测试：XLSX多Sheet / 环比&分层 / 多轮确认 / MCP Stdio");
  console.log("================================================================\n");

  try {
    // =========================================================================
    // P1-1: 零依赖多 Sheet .xlsx 直接解析与多表关联导入
    // =========================================================================
    console.log("▶️  [P1-1] 验证零依赖多 Sheet .xlsx 生成、解析、跨表关联与旧 .xls 报错...");
    const xlsxBuf = buildMinimalXlsxBuffer([
      {
        name: "客户与分层",
        rows: [
          ["客户编号", "客户名称", "负责人", "客群分层"],
          ["KA_001", "顶流战略集团", "林晓峰", "KA"],
          ["TR_001", "免费试用小队", "周明远", "Trial"],
          ["ST_001", "突变观察企业", "陈思瑶", "Standard"],
        ],
      },
      {
        name: "制作与消耗",
        rows: [
          ["uid", "统计周期", "消耗量", "有效产出", "发起数", "失败数", "成功数", "采纳数"],
          // KA_001：消耗 50 万、产出 200（按全局 30 万算空耗，但按 KA 分层 100 万不算空耗）
          ["KA_001", "2026-W09", 420000, 300, 100, 3, 97, 82],
          ["KA_001", "2026-W10", 500000, 200, 110, 4, 106, 90],
          // TR_001：消耗 8 万、产出 100（按全局 30 万不算空耗，但按 Trial 分层 5 万应触发连续建议关停）
          ["TR_001", "2026-W09", 75000, 120, 40, 2, 38, 30],
          ["TR_001", "2026-W10", 80000, 100, 42, 2, 40, 31],
          // ST_001：W09 失败率 2% (2/100) -> W10 失败率 20% (20/100)，未达 25% 绝对红线，但周环比 +18pp >= +15pp
          ["ST_001", "2026-W09", 150000, 30000, 100, 2, 98, 82],
          ["ST_001", "2026-W10", 160000, 28000, 100, 20, 80, 68],
        ],
      },
    ]);

    const parsedSheets = parseXlsxBuffer(xlsxBuf);
    assert.equal(parsedSheets.length, 2, "应解析出 2 个 Sheet");
    assert.equal(parsedSheets[0].name, "客户与分层");
    assert.equal(parsedSheets[1].name, "制作与消耗");

    // 校验非 .xlsx 旧版 .xls 二进制头应给出友好转换提示
    assert.throws(
      () => parseXlsxBuffer(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
      /另存为 \.xlsx/,
      "旧版 .xls 文件应返回明确转换指引"
    );

    const importRes = importMultiTables({
      mode: "replace",
      joinStrategy: "fact_left",
      tables: parsedSheets.map((s) => ({
        tableName: `workbook.xlsx#${s.name}`,
        csvText: s.csvText,
      })),
    });
    assert.equal(importRes.importedRows, 6, "3 个客户 × 2 周应合并写入 6 条记录");
    assert.equal(importRes.uniqueEntities, 3);

    // 额外回归：Excel 空白逗号尾行过滤、高比例 ak="0" 伪主键保护、文件名周期推断与 (空白) 清洗
    const { inspectCsvTableSchema } = await import("../db/multiTableImporter.js");
    const noisyCsv = [
      "机构名称,BD,日均分发量,ak,,",
      "机构甲,刘黎黎,450000,0,,",
      "机构乙,(空白),320000,0,,",
      "机构丙,杨倩,180000,org_c,,",
      ",,,,,",
      ",,,,,",
    ].join("\n");
    const noisyInspected = inspectCsvTableSchema(noisyCsv, "机构明细_20261124-1003.xlsx");
    assert.equal(noisyInspected.rowCount, 3, "空白逗号尾行必须被过滤");
    assert.equal(noisyInspected.headers.length, 4, "末尾空列头必须被裁掉");
    assert.equal(noisyInspected.suggestedJoinKey, "机构名称", "高比例 0 占位 ak 列应回退推荐 机构名称");
    assert.equal(noisyInspected.suggestedDefaultPeriod, "2026-W48", "应从文件名 20261124 推断周期 2026-W48");
    console.log("   ✅ P1-1 通过：多 Sheet .xlsx 解析、异名主键合并与真实大表清洗规则 100% 准确！\n");

    // =========================================================================
    // P1-2: 客群分层差异化阈值 + 周环比突变预警
    // =========================================================================
    console.log("▶️  [P1-2] 验证客群分层差异化阈值 (KA vs Trial) 与周环比突变预警...");
    upsertSegmentPolicy("KA", { highBurnUsageThreshold: 1_000_000 });
    upsertSegmentPolicy("Trial", { highBurnUsageThreshold: 50_000 });
    const policies = listSegmentPolicies();
    assert.equal(policies.length, 2);

    const db = getDb();
    const usageRows = db
      .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
      .all() as any[];
    const thresholds = getRuleThresholds();
    const { evaluations } = evaluateEntities(
      usageRows,
      [],
      "2026-W10",
      thresholds,
      getDomainProfile(),
      policies
    );

    const kaEval = evaluations.find((e) => e.id === "KA_001")!;
    const trialEval = evaluations.find((e) => e.id === "TR_001")!;
    const spikeEval = evaluations.find((e) => e.id === "ST_001")!;

    assert.equal(kaEval.segment, "KA");
    assert.equal(
      kaEval.effective_tier,
      "常规平稳",
      "KA 客群 50 万消耗未超过 KA 分层 100 万阈值，不应被误判为空耗/建议关停"
    );

    assert.equal(trialEval.segment, "Trial");
    assert.equal(
      trialEval.effective_tier,
      "建议关停",
      "Trial 客群连续 2 周消耗 >= 7.5 万超过 Trial 分层 5 万阈值且产出低，应触发建议关停"
    );

    assert.equal(spikeEval.failure_rate, 20);
    assert.equal(spikeEval.failure_rate_delta, 18);
    assert.ok(
      spikeEval.risk_tags.includes("环比突变预警"),
      "ST_001 失败率 2% -> 20% (+18pp >= +15pp) 虽未破 25% 绝对红线，但必须打上「环比突变预警」标签"
    );
    assert.ok(
      spikeEval.secondary_risk_notes.some((n) => n.includes("周环比") && n.includes("+18pp")),
      "ST_001 应在 secondary_risk_notes 中透出周环比暴涨 +18pp 提醒"
    );

    assert.equal(deleteSegmentPolicy("KA"), true);
    assert.equal(deleteSegmentPolicy("Trial"), true);
    console.log("   ✅ P1-2 通过：分层阈值与环比突变预警判定精准无误！\n");

    // =========================================================================
    // P1-3: 多轮会话持久化、中文指代消歧 & 读写统一 Tool Calling 写前确认流
    // =========================================================================
    console.log("▶️  [P1-3] 验证多轮中文指代消歧与读写统一 Tool Calling (Human-in-the-loop 确认/取消)...");
    seedDatabase(true);
    const router = new OpsRouter();
    const sessionId = "sess_p1_multiturn";

    // Turn 1（离线）：查询高失败客户 -> 第 1 个应为 锐思英语口语社 (cust_016)
    const turn1 = await router.handleUserMessage("哪些客户失败率高？", { sessionId });
    assert.equal(turn1.intent, "query_analytics");
    assert.ok(turn1.reply.includes("锐思英语口语社"), "第一轮应提及锐思英语口语社");

    // Turn 2（离线）：用“给第一个客户加2周干预观察”指代上一轮第一个提及实体
    const turn2 = await router.handleUserMessage(
      "给第一个客户加2周干预观察，已联系研发排查接口超时",
      { sessionId }
    );
    assert.equal(turn2.intent, "add_memory");
    assert.equal(turn2.savedRule?.target_id, "cust_016", "「第一个客户」应精准消歧为 cust_016");
    assert.equal(turn2.savedRule?.rule_type, "intervention_watch");

    // Turn 3：验证在线模式 runUnifiedAgentTurnWithLlm 传入 10 个读写工具，并生成 pendingAction
    const seededRows = db
      .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
      .all() as any[];
    const seededEval = evaluateEntities(seededRows, [], undefined, getRuleThresholds(), getDomainProfile());
    let round = 0;
    let observedToolCount = 0;

    const mockCreator = async (params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming) => {
      round++;
      observedToolCount = params.tools?.length || 0;
      if (round === 1) {
        return {
          id: "chatcmpl-p1-1",
          object: "chat.completion",
          created: Date.now(),
          model: "mock-unified-model",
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
                    id: "call_prop_1",
                    type: "function",
                    function: {
                      name: "propose_memory_rule",
                      arguments: JSON.stringify({
                        target_id: "cust_009",
                        rule_type: "grace_period",
                        weeks: 3,
                        reason: "大促活动预热期暂缓关停",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        } as unknown as OpenAI.Chat.Completions.ChatCompletion;
      }

      return {
        id: "chatcmpl-p1-2",
        object: "chat.completion",
        created: Date.now(),
        model: "mock-unified-model",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            logprobs: null,
            message: {
              role: "assistant",
              content: "已生成待确认方案：为灰犀牛批量搬运社 (cust_009) 写入 3 周宽限期，请确认执行。",
              refusal: null,
            },
          },
        ],
      } as unknown as OpenAI.Chat.Completions.ChatCompletion;
    };

    const unifiedRes = await runUnifiedAgentTurnWithLlm(
      "给灰犀牛批量搬运社宽限3周，大促活动预热期暂缓关停",
      seededEval.periodLabel,
      seededEval.evaluations,
      {
        thresholds: getRuleThresholds(),
        domain: getDomainProfile(),
        chatCreator: mockCreator,
      }
    );

    assert.equal(observedToolCount, OPS_UNIFIED_TOOLS.length, "统一模式应向 LLM 注册全部 10 个读写工具");
    assert.ok(unifiedRes?.pendingAction, "propose_memory_rule 应返回待确认 pendingAction");
    assert.equal(unifiedRes!.pendingAction!.actionType, "add_memory");

    // 模拟待确认动作取消流程 -> 不落库
    const sessCancel = "sess_p1_cancel";
    const sCancel = router.sessions.load(sessCancel);
    sCancel.pendingAction = unifiedRes!.pendingAction!;
    router.sessions.save(sCancel);

    const cancelReply = await router.handleUserMessage("取消", {
      sessionId: sessCancel,
      cancelPending: true,
    });
    assert.equal(cancelReply.intent, "cancel_action");
    assert.equal(
      router.memory.listRules().some((r) => r.target_id === "cust_009"),
      false,
      "取消后不应写入 cust_009 记忆"
    );

    // 模拟待确认动作确认流程 -> 真正落库
    const sessConfirm = "sess_p1_confirm";
    const sConfirm = router.sessions.load(sessConfirm);
    sConfirm.pendingAction = unifiedRes!.pendingAction!;
    router.sessions.save(sConfirm);

    const confirmReply = await router.handleUserMessage("确认执行", {
      sessionId: sessConfirm,
      confirmPending: true,
    });
    assert.equal(confirmReply.intent, "confirm_action");
    assert.equal(confirmReply.savedRule?.target_id, "cust_009");
    assert.equal(confirmReply.savedRule?.valid_until, "2026-W13");
    console.log("   ✅ P1-3 通过：多轮指代消歧、10 工具统一调用与写前确认/取消流 100% 通过！\n");

    // =========================================================================
    // P1-4: 真实 Stdio 子进程验证内置标准 MCP Server (JSON-RPC 2.0)
    // =========================================================================
    console.log("▶️  [P1-4] 启动真实 MCP Stdio 子进程，验证 JSON-RPC 2.0 协议与 9 大读写工具...");
    const tsxCliPath = path.resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const mcpEntryPath = path.resolve(process.cwd(), "src/mcp/server.ts");

    const child = spawn(process.execPath, [tsxCliPath, mcpEntryPath], {
      env: { ...process.env, DB_PATH: dbPath },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = new Map<number, any>();
    let stdoutBuf = "";
    let stderrBuf = "";
    let waitResolvers = new Map<number, (val: any) => void>();

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.id === "number") {
          responses.set(parsed.id, parsed);
          const resolver = waitResolvers.get(parsed.id);
          if (resolver) {
            waitResolvers.delete(parsed.id);
            resolver(parsed);
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    const sendRpc = (payload: Record<string, unknown>, expectId?: number): Promise<any> => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      if (expectId === undefined) return Promise.resolve(null);
      if (responses.has(expectId)) return Promise.resolve(responses.get(expectId));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`等待 MCP 响应 id=${expectId} 超时，stderr=${stderrBuf}`));
        }, 12_000);
        waitResolvers.set(expectId, (val) => {
          clearTimeout(timer);
          resolve(val);
        });
      });
    };

    try {
      // 1. initialize
      const initResp = await sendRpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "p1-test-client", version: "1.0.0" },
          },
        },
        1
      );
      assert.equal(initResp.result.protocolVersion, "2024-11-05");
      assert.equal(initResp.result.serverInfo.name, "ai-ops-agent");

      // 2. notifications/initialized (无响应)
      await sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      // 3. tools/list
      const listResp = await sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, 2);
      const tools = listResp.result.tools as Array<{ name: string }>;
      assert.equal(tools.length, 9, "MCP Server 应暴露 9 个工具（7 只读 + 2 写）");
      assert.ok(tools.some((t) => t.name === "get_overview_kpi"));
      assert.ok(tools.some((t) => t.name === "add_memory_rule"));
      assert.ok(tools.some((t) => t.name === "trigger_inspection"));

      // 4. tools/call -> get_overview_kpi
      const kpiResp = await sendRpc(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_overview_kpi", arguments: {} },
        },
        3
      );
      const kpiPayload = JSON.parse(kpiResp.result.content[0].text);
      assert.equal(kpiPayload.totalEntities, 19, "MCP get_overview_kpi 应返回 19 个在册实体");

      // 5. tools/call -> add_memory_rule (真实写库)
      const addMemResp = await sendRpc(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "add_memory_rule",
            arguments: {
              target_id: "cust_010",
              rule_type: "grace_period",
              weeks: 2,
              reason: "MCP 外部客户端写入宽限测试",
            },
          },
        },
        4
      );
      const addMemPayload = JSON.parse(addMemResp.result.content[0].text);
      assert.equal(addMemPayload.ok, true);
      assert.equal(addMemPayload.savedRule.target_id, "cust_010");
      assert.equal(addMemPayload.savedRule.created_by, "mcp_client");

      // 6. tools/call -> trigger_inspection
      const inspectResp = await sendRpc(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "trigger_inspection", arguments: {} },
        },
        5
      );
      const inspectPayload = JSON.parse(inspectResp.result.content[0].text);
      assert.equal(inspectPayload.ok, true);
      assert.ok(String(inspectPayload.taskId).startsWith("task_mcp_"));
      assert.ok(String(inspectPayload.healthReportMarkdown).includes("全链路漏斗与健康度巡检周报"));

      console.log("   ✅ P1-4 通过：MCP Stdio 子进程 JSON-RPC 握手与 9 工具读写调用全部精准！\n");
    } finally {
      child.stdin.end();
      child.kill();
    }

    console.log("================================================================");
    console.log("🎉 v0.8 P1 全部 4 项专项测试（P1-1 ~ P1-4）100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runP1UpgradeTests().catch((err) => {
  console.error("❌ v0.8 P1 专项测试失败：", err);
  process.exit(1);
});
