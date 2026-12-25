import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function runSafetyBackupTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-safety-"));
  const tempDbPath = path.join(tempDir, "safety_test.db");
  process.env.DB_PATH = tempDbPath;

  console.log("================================================================");
  console.log("🛡️ 开始运行 v0.9.1 隐私脱敏防泄密 & 一键备份恢复自动化测试");
  console.log("================================================================\n");

  try {
    const { getDb } = await import("../db/index.js");
    const { seedDatabase } = await import("../db/seed.js");
    const { evaluateEntities } = await import("../rules/healthClassifier.js");
    const {
      getPrivacySettings,
      PrivacyMasker,
      updatePrivacySettings,
    } = await import("../llm/privacyMasker.js");
    const {
      answerOpsQuestionWithLlm,
      extractRouterIntentWithLlm,
      generateInspectionReports,
      runUnifiedAgentTurnWithLlm,
    } = await import("../llm/client.js");
    const {
      createLocalAutoBackup,
      exportBackupSnapshot,
      listLocalAutoBackups,
      restoreBackupSnapshot,
      restoreLocalAutoBackup,
    } = await import("../db/backupService.js");
    const { saveCustomMetricDefinitions, createCustomAlertRule, getCustomMetricDefinitions, listCustomAlertRules } =
      await import("../rules/customMetricsService.js");
    const { saveImportTemplate, listImportTemplates } = await import("../db/importTemplateService.js");
    const { upsertSegmentPolicy, listSegmentPolicies } = await import("../rules/ruleConfigService.js");

    seedDatabase(true);
    const db = getDb();

    // ------------------------------------------------------------------
    // Test 1: PrivacyMasker 可逆脱敏 + 长串优先防子串误伤 + 邮箱/手机号脱敏
    // ------------------------------------------------------------------
    console.log("▶️  [Test 1] 验证 PrivacyMasker 可逆脱敏与邮箱/手机号拦截...");
    const defaultPriv = getPrivacySettings();
    assert.equal(defaultPriv.maskLlmEnabled, true, "默认应开启大模型隐私脱敏");
    assert.equal(defaultPriv.maskEmailsAndPhones, true, "默认应开启邮箱/手机号脱敏");
    assert.equal(defaultPriv.autoBackupBeforeReset, true, "默认应开启重置前自动备份");

    const masker = new PrivacyMasker([
      { id: "c1", name: "星火内容工场", owner: "林晓峰" },
      { id: "c2", name: "星火内容工场旗舰店", owner: "林晓峰" },
    ]);
    const rawSentence =
      "客户星火内容工场旗舰店和星火内容工场由林晓峰负责，联系邮箱 alice@secret-corp.com，电话 13812345678。";
    const maskedSentence = masker.maskText(rawSentence);
    assert.ok(!maskedSentence.includes("星火内容工场"), "脱敏后不得包含真实客户名");
    assert.ok(!maskedSentence.includes("林晓峰"), "脱敏后不得包含真实负责人名");
    assert.ok(!maskedSentence.includes("alice@secret-corp.com"), "脱敏后不得包含真实邮箱");
    assert.ok(!maskedSentence.includes("13812345678"), "脱敏后不得包含真实手机号");
    assert.ok(maskedSentence.includes("实体#"), "应替换为实体代号");
    assert.ok(maskedSentence.includes("负责人#"), "应替换为负责人代号");
    assert.ok(maskedSentence.includes("邮箱#"), "应替换为邮箱代号");
    assert.ok(maskedSentence.includes("手机#"), "应替换为手机代号");

    const restoredSentence = masker.unmaskText(maskedSentence);
    assert.equal(restoredSentence, rawSentence, "本机还原后应与原句完全一致");
    console.log("   ✅ Test 1 通过！\n");

    // ------------------------------------------------------------------
    // Test 2: generateInspectionReports 发给外部大模型零隐私泄露 + 本机无损还原
    // ------------------------------------------------------------------
    console.log("▶️  [Test 2] 验证周报与话术生成发给外部 LLM 零真实客户名/负责人/PII 泄露...");
    // 往异常客户记忆里写入带真实手机号和邮箱的备注
    const preRows = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const preEval = evaluateEntities(preRows, []);
    const targetAbnormal =
      preEval.evaluations.find((e) => e.raw_tier === "建议关停" || e.raw_tier === "高失败预警") ||
      preEval.evaluations[0];
    assert.ok(targetAbnormal, "演示集应包含异常客户");

    db.prepare(`
      INSERT INTO memory_rules (target_id, target_name, rule_type, reason, valid_until, created_by, is_active, created_at)
      VALUES (?, ?, 'grace_period', '联系人 boss@xinghuo.cn 手机 13987654321 确认下周上线', '2026-W20', 'test', 1, ?)
    `).run(targetAbnormal.id, targetAbnormal.name, new Date().toISOString());

    const usageRows = db.prepare("SELECT * FROM usage_metrics_weekly").all() as any[];
    const memRows = db.prepare("SELECT * FROM memory_rules WHERE is_active = 1").all() as any[];
    const { periodLabel, evaluations } = evaluateEntities(usageRows, memRows);

    const sampleEntity = evaluations.find((e) => e.id === targetAbnormal.id)!;
    assert.ok(sampleEntity, "评估列表应包含目标异常客户");

    const outboundPayloads: string[] = [];
    const reports = await generateInspectionReports(periodLabel, evaluations, {
      privacySettings: {
        maskLlmEnabled: true,
        maskEmailsAndPhones: true,
        autoBackupBeforeReset: true,
      },
      chatCreator: async (params) => {
        const serialized = JSON.stringify(params.messages);
        outboundPayloads.push(serialized);

        // 从发出的 prompt JSON 中精准提取目标 ID 对应的脱敏实体代号和负责人代号
        const userMsg = String(params.messages[1]?.content || "");
        const idIdx = userMsg.indexOf(sampleEntity.id);
        const nearby = idIdx >= 0 ? userMsg.slice(idIdx, idIdx + 260) : userMsg;
        const eAlias = nearby.match(/实体#\d{3}/)?.[0] || "实体#001";
        const oAlias = nearby.match(/负责人#\d{2}/)?.[0] || "负责人#01";

        return {
          id: "mock-rpt",
          object: "chat.completion",
          created: Date.now(),
          model: "mock-llm",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              logprobs: null,
              message: {
                role: "assistant",
                refusal: null,
                content: `模拟周报：重点关注 ${eAlias}（负责人：${oAlias}），联系信息已记录。`,
              },
            },
          ],
        } as any;
      },
    });

    assert.equal(outboundPayloads.length, 2, "应发起周报+话术两次 LLM 调用");
    for (const sent of outboundPayloads) {
      for (const ev of evaluations) {
        if (ev.name.length >= 2) {
          assert.ok(!sent.includes(ev.name), `发给 LLM 的内容不得泄露真实客户名：${ev.name}`);
        }
        if (ev.owner.length >= 2 && ev.owner !== "未分配") {
          assert.ok(!sent.includes(ev.owner), `发给 LLM 的内容不得泄露真实负责人：${ev.owner}`);
        }
      }
      assert.ok(!sent.includes("boss@xinghuo.cn"), "发给 LLM 的内容不得泄露邮箱");
      assert.ok(!sent.includes("13987654321"), "发给 LLM 的内容不得泄露手机号");
    }
    assert.equal(reports.llmMode, "live");
    assert.ok(reports.healthReportMarkdown.includes(sampleEntity.name), "返回周报应已本机还原真实客户名");
    assert.ok(reports.ownerScriptsMarkdown.includes(sampleEntity.owner), "返回话术应已本机还原真实负责人");
    console.log("   ✅ Test 2 通过！\n");

    // ------------------------------------------------------------------
    // Test 3: Tool Calling 问答 & 统一多轮写提案 & 意图提取全链路脱敏与还原
    // ------------------------------------------------------------------
    console.log("▶️  [Test 3] 验证 Tool Calling 问答与写提案全链路脱敏还原...");
    let qaRound = 0;
    const qaOutbound: string[] = [];
    const qaRes = await answerOpsQuestionWithLlm(
      `请查一下 ${sampleEntity.name} 的情况，联系人是 test@corp.com 13700001111`,
      periodLabel,
      evaluations,
      {
        memoryRules: memRows,
        privacySettings: {
          maskLlmEnabled: true,
          maskEmailsAndPhones: true,
          autoBackupBeforeReset: true,
        },
        chatCreator: async (params) => {
          const sent = JSON.stringify(params.messages);
          qaOutbound.push(sent);
          qaRound++;
          const aliasMatch = sent.match(/实体#\d{3}/);
          const alias = aliasMatch ? aliasMatch[0] : "实体#001";
          if (qaRound === 1) {
            return {
              id: "qa-1",
              object: "chat.completion",
              created: Date.now(),
              model: "mock-llm",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  logprobs: null,
                  message: {
                    role: "assistant",
                    refusal: null,
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_mask_1",
                        type: "function",
                        function: {
                          name: "get_entity_detail",
                          arguments: JSON.stringify({ query: alias }),
                        },
                      },
                    ],
                  },
                },
              ],
            } as any;
          }
          return {
            id: "qa-2",
            object: "chat.completion",
            created: Date.now(),
            model: "mock-llm",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                logprobs: null,
                message: {
                  role: "assistant",
                  refusal: null,
                  content: `已查明 ${alias} 属于 负责人#01，详细记录已核对。`,
                },
              },
            ],
          } as any;
        },
      }
    );

    assert.ok(qaRes, "Tool Calling 问答应返回结果");
    for (const sent of qaOutbound) {
      assert.ok(!sent.includes(sampleEntity.name), "问答发给 LLM 不得泄露真实客户名");
      assert.ok(!sent.includes(sampleEntity.owner), "问答发给 LLM 不得泄露真实负责人");
      assert.ok(!sent.includes("test@corp.com"), "问答发给 LLM 不得泄露邮箱");
      assert.ok(!sent.includes("13700001111"), "问答发给 LLM 不得泄露手机号");
    }
    assert.equal(qaRes.toolTrace[0]?.args.query, sampleEntity.name, "toolTrace 应记录还原后的真实入参");
    assert.ok(qaRes.answer.includes(sampleEntity.name), "最终回答应已还原真实客户名");

    // 统一多轮写提案：LLM 基于匿名别名调用 propose_memory_rule，本地 pendingAction 必须是真实名称！
    let unifiedRound = 0;
    const unifiedRes = await runUnifiedAgentTurnWithLlm(
      `给 ${sampleEntity.name} 2周宽限期`,
      periodLabel,
      evaluations,
      {
        memoryRules: memRows,
        privacySettings: {
          maskLlmEnabled: true,
          maskEmailsAndPhones: true,
          autoBackupBeforeReset: true,
        },
        chatCreator: async (params) => {
          const sent = JSON.stringify(params.messages);
          assert.ok(!sent.includes(sampleEntity.name), "多轮 Agent 发给 LLM 不得泄露真实客户名");
          unifiedRound++;
          const alias = sent.match(/实体#\d{3}/)?.[0] || "实体#001";
          if (unifiedRound === 1) {
            return {
              id: "u-1",
              object: "chat.completion",
              created: Date.now(),
              model: "mock-llm",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  logprobs: null,
                  message: {
                    role: "assistant",
                    refusal: null,
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_u_1",
                        type: "function",
                        function: {
                          name: "propose_memory_rule",
                          arguments: JSON.stringify({
                            target_id: alias,
                            rule_type: "grace_period",
                            reason: `${alias} 正在灰度测试`,
                            weeks: 2,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            } as any;
          }
          return {
            id: "u-2",
            object: "chat.completion",
            created: Date.now(),
            model: "mock-llm",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                logprobs: null,
                message: {
                  role: "assistant",
                  refusal: null,
                  content: `已准备为 ${alias} 新增宽限期，请确认。`,
                },
              },
            ],
          } as any;
        },
      }
    );

    assert.ok(unifiedRes?.pendingAction, "应生成待确认写提案");
    assert.equal(unifiedRes.pendingAction.actionType, "add_memory");
    assert.equal(unifiedRes.pendingAction.target_name, sampleEntity.name, "待确认提案应持有真实客户名");
    assert.ok(
      String(unifiedRes.pendingAction.reason).includes(sampleEntity.name),
      "待确认提案备注应还原真实客户名"
    );
    assert.ok(unifiedRes.answer.includes(sampleEntity.name), "多轮回复应还原真实客户名");

    // 意图提取同样零泄露且还原
    const intentRes = await extractRouterIntentWithLlm(
      `给 ${sampleEntity.name} 宽限两周`,
      [{ id: sampleEntity.id, name: sampleEntity.name, owner: sampleEntity.owner }],
      periodLabel,
      undefined,
      {
        privacySettings: {
          maskLlmEnabled: true,
          maskEmailsAndPhones: true,
          autoBackupBeforeReset: true,
        },
        chatCreator: async (params) => {
          const sent = JSON.stringify(params.messages);
          assert.ok(!sent.includes(sampleEntity.name), "意图提取发给 LLM 不得泄露客户名");
          assert.ok(!sent.includes(sampleEntity.owner), "意图提取发给 LLM 不得泄露负责人名");
          const alias = sent.match(/实体#\d{3}/)?.[0] || "实体#001";
          return {
            id: "int-1",
            object: "chat.completion",
            created: Date.now(),
            model: "mock-llm",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                logprobs: null,
                message: {
                  role: "assistant",
                  refusal: null,
                  content: JSON.stringify({
                    intent: "add_memory",
                    target_id: sampleEntity.id,
                    target_name: alias,
                    reason: `${alias} 宽限`,
                    grace_weeks: 2,
                  }),
                },
              },
            ],
          } as any;
        },
      }
    );
    assert.equal(intentRes?.target_name, sampleEntity.name);
    assert.equal(intentRes?.reason, `${sampleEntity.name} 宽限`);
    console.log("   ✅ Test 3 通过！\n");

    // ------------------------------------------------------------------
    // Test 4: 原子备份导出 -> 覆写清库 -> 原子恢复全部 9 张表 + 自动快照上限 5 份
    // ------------------------------------------------------------------
    console.log("▶️  [Test 4] 验证全库原子备份导出、误删后完整恢复与本地自动快照...");
    saveCustomMetricDefinitions([{ key: "客单价", label: "客单价", unit: "元", aggregation: "avg" }]);
    createCustomAlertRule({
      name: "备份测试预警",
      conditions: [{ metricKey: "usage", operator: ">", value: 50000 }],
      actionNote: "核查测试",
    });
    saveImportTemplate({
      name: "备份测试模板",
      joinStrategy: "fact_left",
      tables: [{ tableName: "a.csv", role: "fact", joinKeyColumn: "id" }],
    });
    upsertSegmentPolicy("KA_TEST", { highBurnUsageThreshold: 999999 });
    updatePrivacySettings({ maskLlmEnabled: false, maskEmailsAndPhones: true, autoBackupBeforeReset: true });

    const snapshot = exportBackupSnapshot("unit_test");
    assert.equal(snapshot.format, "ai-ops-agent-backup");
    assert.ok(snapshot.stats.usageRows > 0);
    assert.equal(snapshot.stats.importTemplates, 1);
    assert.equal(snapshot.stats.customAlertRules, 1);
    assert.equal(snapshot.stats.segmentPolicies, 1);

    // 模拟手滑清空配置并重置数据
    db.exec("DELETE FROM import_templates;");
    db.exec("DELETE FROM custom_alert_rules;");
    db.exec("DELETE FROM custom_metric_settings;");
    db.exec("DELETE FROM segment_rule_settings;");
    updatePrivacySettings({ maskLlmEnabled: true });
    seedDatabase(true);

    assert.equal(listImportTemplates().length, 0, "清空后模板应为空");
    assert.equal(listCustomAlertRules().length, 0, "清空后自定义预警应为空");
    assert.equal(getPrivacySettings().maskLlmEnabled, true);

    // 一键恢复
    const restoredStats = restoreBackupSnapshot(snapshot);
    assert.equal(restoredStats.importTemplates, 1);
    assert.equal(restoredStats.customAlertRules, 1);
    assert.equal(restoredStats.segmentPolicies, 1);
    assert.equal(listImportTemplates()[0]?.name, "备份测试模板");
    assert.equal(listCustomAlertRules()[0]?.name, "备份测试预警");
    assert.equal(getCustomMetricDefinitions()[0]?.key, "客单价");
    assert.equal(listSegmentPolicies()[0]?.segment, "KA_TEST");
    assert.equal(getPrivacySettings().maskLlmEnabled, false, "隐私设置也应准确还原");

    // 校验损坏备份不会破坏现有库
    assert.throws(() => restoreBackupSnapshot({ format: "wrong" }), /格式不匹配/);
    assert.equal(listImportTemplates().length, 1, "错误备份被拒后现有库应毫发无损");

    // 连续创建 7 份自动快照，验证仅保留最新 5 份且可正常一键恢复
    let lastFile = "";
    for (let i = 0; i < 7; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const info = createLocalAutoBackup(`auto_${i}`);
      lastFile = info.fileName;
    }
    const localList = listLocalAutoBackups();
    assert.equal(localList.length, 5, "本地自动快照应自动裁剪为最多保留 5 份");

    db.exec("DELETE FROM import_templates;");
    assert.equal(listImportTemplates().length, 0);
    restoreLocalAutoBackup(lastFile);
    assert.equal(listImportTemplates().length, 1, "从本地自动快照恢复后模板应完整找回");
    console.log("   ✅ Test 4 通过！\n");

    console.log("================================================================");
    console.log("🎉 v0.9.1 隐私脱敏与一键备份恢复测试全部 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runSafetyBackupTests().catch((err) => {
  console.error("❌ v0.9.1 安全与备份测试失败：", err);
  process.exit(1);
});
