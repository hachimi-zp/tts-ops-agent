import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * v0.9 通用化专项测试（U1–U4，独立临时 SQLite）：
 *   U1: 任意行业自定义核心指标（电商 GMV/退款额/复购率，SUM/AVG 聚合、周环比与自然语言问答）
 *   U2: 自定义单/双条件预警规则（> / < / == / 周环比下跌 %）+ 周报与沟通话术联动
 *   U3: 原始流水表自动识别与自动算账（获取(+) / 消耗(-) / 回滚(+) -> 净消耗 + 回滚失败率 + 羊毛号自定义预警）
 *   U4: 映射模板持久化保存并还原 customMetricColumns 与 eventPivot 配置
 */
async function runUniversalMetricsTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-v09-"));
  process.env.DB_PATH = path.join(tempDir, "test_v09.db");

  const { getDb } = await import("../db/index.js");
  const { inspectCsvTableSchema, importMultiTables } = await import("../db/multiTableImporter.js");
  const { saveImportTemplate, listImportTemplates } = await import("../db/importTemplateService.js");
  const {
    getCustomMetricDefinitions,
    createCustomAlertRule,
    listCustomAlertRules,
    deleteCustomAlertRule,
  } = await import("../rules/customMetricsService.js");
  const { evaluateEntities } = await import("../rules/healthClassifier.js");
  const { getRuleThresholds } = await import("../rules/ruleConfigService.js");
  const { getDomainProfile } = await import("../rules/domainProfileService.js");
  const { buildOfflineHealthReport, buildOfflineOwnerScripts } = await import("../llm/client.js");
  const { OpsRouter } = await import("../agent/router.js");

  console.log("================================================================");
  console.log("🧪 v0.9 通用化专项测试：自定义指标 / 自定义预警 / 流水自动算账");
  console.log("================================================================\n");

  try {
    // =========================================================================
    // U1: 任意业务自定义指标（纯电商表：无 usage/outcome/funnel 固定列）
    // =========================================================================
    console.log("▶️  [U1] 验证任意行业自定义核心指标（成交额 SUM / 退款额 SUM / 复购率 AVG）...");
    const ecomCsv = [
      "shop_id,shop_name,owner,period,成交额,退款额,复购率",
      // 店铺A：W10 成交 40000 -> W11 成交 20000（周环比下跌 -50%），且 W11 退款 6500
      "S001,星辰服饰旗舰店,张敏,2026-W10,40000,1200,32",
      "S001,星辰服饰旗舰店,张敏,2026-W11,12000,3500,20",
      "S001,星辰服饰旗舰店,张敏,2026-W11,8000,3000,30",
      // 店铺B：稳健增长
      "S002,极简家居馆,李明,2026-W10,60000,500,45",
      "S002,极简家居馆,李明,2026-W11,84000,400,52",
    ].join("\n");

    const inspectedEcom = inspectCsvTableSchema(ecomCsv, "ecom_weekly.csv");
    assert.ok(
      inspectedEcom.candidateNumericColumns.some((c) => c.columnName === "成交额"),
      "应自动识别出数值候选列「成交额」"
    );
    assert.ok(
      inspectedEcom.candidateNumericColumns.some((c) => c.columnName === "退款额"),
      "应自动识别出数值候选列「退款额」"
    );

    const impEcom = importMultiTables({
      mode: "replace",
      tables: [
        {
          tableName: "ecom_weekly.csv",
          csvText: ecomCsv,
          role: "fact",
          joinKeyColumn: "shop_id",
          periodColumn: "period",
          columnMapping: { name: "shop_name" },
          customMetricColumns: [
            { columnName: "成交额", key: "成交额", label: "成交额", unit: "元", aggregation: "sum" },
            { columnName: "退款额", key: "退款额", label: "退款额", unit: "元", aggregation: "sum" },
            { columnName: "复购率", key: "复购率", label: "复购率", unit: "%", aggregation: "avg" },
          ],
        },
      ],
    });
    assert.equal(impEcom.importedRows, 4);

    const savedDefs = getCustomMetricDefinitions();
    assert.equal(savedDefs.length, 3, "3 项自定义指标定义应持久化到 custom_metric_settings");

    // =========================================================================
    // U2: 自定义单/双条件预警规则（含周环比下跌 %）+ 周报/话术/问答联动
    // =========================================================================
    console.log("▶️  [U2] 验证自定义单/双条件预警规则（含周环比下跌%）与周报/话术/问答联动...");
    const ruleHighRefund = createCustomAlertRule({
      name: "高退货风险店铺",
      severity: "critical",
      conditions: [
        { metricKey: "退款额", operator: ">", value: 5000 },
        { metricKey: "成交额", operator: "<", value: 50000 },
      ],
      actionNote: "立即排查商品品控与尺码描述问题",
    });
    const ruleDrop = createCustomAlertRule({
      name: "成交额骤降预警",
      severity: "warning",
      conditions: [{ metricKey: "成交额", operator: "delta_down_pct", value: 30 }],
      actionNote: "核查主推品流量下滑原因",
    });
    assert.equal(listCustomAlertRules(true).length, 2);

    const db = getDb();
    const ecomRows = db
      .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
      .all() as any[];
    const ecomEval = evaluateEntities(
      ecomRows,
      [],
      "2026-W11",
      getRuleThresholds(),
      getDomainProfile(),
      [],
      listCustomAlertRules(true)
    );

    const s001 = ecomEval.evaluations.find((e) => e.id === "S001")!;
    const s002 = ecomEval.evaluations.find((e) => e.id === "S002")!;
    assert.equal(s001.custom_metrics["成交额"], 20000, "S001 W11 两条明细成交额应求和为 20000");
    assert.equal(s001.custom_metrics["退款额"], 6500, "S001 W11 两条明细退款额应求和为 6500");
    assert.equal(s001.custom_metrics["复购率"], 25, "S001 W11 两条明细复购率(20,30)应求均值为 25");
    assert.equal(s001.custom_metric_delta_pct["成交额"], -50, "40000 -> 20000 周环比应为 -50%");
    assert.equal(s001.custom_alert_hits.length, 2, "S001 应同时命中「高退货风险店铺」与「成交额骤降预警」");
    assert.ok(s001.risk_tags.includes("自定义规则预警"));
    assert.equal(s002.custom_alert_hits.length, 0, "S002 正常增长不应触发自定义预警");

    const reportMd = buildOfflineHealthReport(ecomEval.periodLabel, ecomEval.evaluations);
    const scriptsMd = buildOfflineOwnerScripts(ecomEval.periodLabel, ecomEval.evaluations);
    assert.ok(reportMd.includes("高退货风险店铺"), "巡检周报应包含自定义预警命中清单");
    assert.ok(scriptsMd.includes("张敏") && scriptsMd.includes("星辰服饰旗舰店"), "沟通话术应自动覆盖自定义预警负责人");

    const router = new OpsRouter();
    const qaRes = await router.handleUserMessage("谁的退款额最高？", { sessionId: "v09_qa" });
    assert.ok(qaRes.reply.includes("星辰服饰旗舰店") && qaRes.reply.includes("6,500"), "对话问答应精准排行自定义指标");

    assert.equal(deleteCustomAlertRule(ruleHighRefund.id), true);
    assert.equal(deleteCustomAlertRule(ruleDrop.id), true);
    console.log("   ✅ U1–U2 通过：任意自定义指标、周环比、双条件预警、周报话术与对话全链路畅通！\n");

    // =========================================================================
    // U3: 原始流水表自动识别与自动算账（获取(+) / 消耗(-) / 回滚(+)）
    // =========================================================================
    console.log("▶️  [U3] 验证原始流水表自动识别（变动类型）与按事件算账（净消耗 + 回滚失败率 + 羊毛号）...");
    const ledgerCsv = [
      "用户ID,会员类型,变动类型,实际扣除/获取（积分）,时间",
      // U_FAIL: 发起 10 次消耗（每次 100 积分 = 1000），其中 4 次回滚（400 积分） -> 净消耗 600，失败率 40%！
      ...Array.from({ length: 10 }, (_, i) => `U_FAIL,非会员,消耗(-),100,2026-05-26 10:0${i}:00`),
      ...Array.from({ length: 4 }, (_, i) => `U_FAIL,非会员,回滚(+),100,2026-05-26 11:0${i}:00`),
      "U_FAIL,非会员,获取(+),1600,2026-05-25 09:00:00",
      // U_HOARD: 领了 1600 免费积分，但 0 消耗（典型领券未用/囤积羊毛号）
      "U_HOARD,非会员,获取(+),1600,2026-05-25 08:00:00",
      // U_GOOD: 正常消耗 5 次，0 回滚
      ...Array.from({ length: 5 }, (_, i) => `U_GOOD,标准会员,消耗(-),200,2026-05-27 12:0${i}:00`),
    ].join("\n");

    const ledgerInspect = inspectCsvTableSchema(ledgerCsv, "原始积分流水.csv");
    assert.ok(ledgerInspect.suggestedEventPivot, "应自动识别出原始流水表事件列");
    assert.equal(ledgerInspect.suggestedEventPivot!.eventTypeColumn, "变动类型");
    assert.equal(ledgerInspect.suggestedEventPivot!.amountColumn, "实际扣除/获取（积分）");

    const valueMappings = ledgerInspect.suggestedEventPivot!.distinctValues.map((v) => ({
      value: v.value,
      action: v.suggestedAction,
      customMetricKey: v.suggestedCustomMetricKey,
      customMetricUnit: v.suggestedCustomMetricUnit,
    }));

    const pivotEventCfg = {
      enabled: true,
      eventTypeColumn: ledgerInspect.suggestedEventPivot!.eventTypeColumn,
      amountColumn: ledgerInspect.suggestedEventPivot!.amountColumn,
      valueMappings,
    };

    const pivotImport = importMultiTables({
      mode: "replace",
      tables: [
        {
          tableName: "原始积分流水.csv",
          csvText: ledgerCsv,
          eventPivot: pivotEventCfg,
        },
      ],
    });
    assert.equal(pivotImport.uniqueEntities, 3);

    // 新建「领券未用羊毛号」自定义规则：赠送/获取额度 >= 1000 且 usage == 0
    const hoardRule = createCustomAlertRule({
      name: "领券未用羊毛号",
      severity: "warning",
      conditions: [
        { metricKey: "赠送/获取额度", operator: ">=", value: 1000 },
        { metricKey: "usage", operator: "==", value: 0 },
      ],
    });

    const ledgerRows = db
      .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
      .all() as any[];
    const ledgerEval = evaluateEntities(
      ledgerRows,
      [],
      undefined,
      getRuleThresholds(),
      getDomainProfile(),
      [],
      listCustomAlertRules(true)
    );

    const uFail = ledgerEval.evaluations.find((e) => e.id === "U_FAIL")!;
    const uHoard = ledgerEval.evaluations.find((e) => e.id === "U_HOARD")!;
    const uGood = ledgerEval.evaluations.find((e) => e.id === "U_GOOD")!;

    assert.equal(uFail.latest_usage, 600, "U_FAIL 净消耗应为 1000 - 400 = 600");
    assert.equal(uFail.latest_submitted, 10, "U_FAIL 发起次数应为 10");
    assert.equal(uFail.latest_failed, 4, "U_FAIL 回滚失败次数应为 4");
    assert.equal(uFail.latest_succeeded, 6, "U_FAIL 成功次数应自动补全为 6");
    assert.equal(uFail.failure_rate, 40, "U_FAIL 回滚失败率应自动算出 40%");
    assert.equal(uFail.effective_tier, "高失败预警", "40% 回滚失败率应自动触发【高失败预警】");
    assert.equal(uFail.custom_metrics["赠送/获取额度"], 1600);

    assert.equal(uHoard.latest_usage, 0);
    assert.equal(uHoard.custom_metrics["赠送/获取额度"], 1600);
    assert.ok(
      uHoard.custom_alert_hits.some((h) => h.name === "领券未用羊毛号"),
      "U_HOARD 应命中「领券未用羊毛号」自定义预警"
    );

    assert.equal(uGood.latest_usage, 1000);
    assert.equal(uGood.failure_rate, 0);
    deleteCustomAlertRule(hoardRule.id);
    console.log("   ✅ U3 通过：原始流水表自动算账（净消耗 + 回滚失败率 + 羊毛号识别）100% 精准！\n");

    // =========================================================================
    // U4: 导入映射模板持久化保存并还原 customMetricColumns 与 eventPivot
    // =========================================================================
    console.log("▶️  [U4] 验证导入映射模板持久化保存 customMetricColumns 与 eventPivot...");
    const savedTpl = saveImportTemplate({
      name: "每周积分流水自动算账模板",
      joinStrategy: "fact_left",
      tables: [
        {
          tableName: "原始积分流水.csv",
          role: "fact",
          joinKeyColumn: "用户ID",
          periodColumn: "时间",
          eventPivot: pivotEventCfg,
          customMetricColumns: [
            { columnName: "实际扣除/获取（积分）", key: "单笔峰值", label: "单笔峰值", aggregation: "max" },
          ],
        },
      ],
    });
    const reloaded = listImportTemplates().find((t) => t.id === savedTpl.id)!;
    assert.equal(reloaded.tables[0].eventPivot?.enabled, true);
    assert.equal(reloaded.tables[0].eventPivot?.eventTypeColumn, "变动类型");
    assert.equal(reloaded.tables[0].customMetricColumns?.[0]?.aggregation, "max");
    console.log("   ✅ U4 通过：映射模板完整保存并还原流水算账与自定义指标配置！\n");

    console.log("================================================================");
    console.log("🎉 v0.9 通用化专项测试（U1–U4）全部 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runUniversalMetricsTests().catch((err) => {
  console.error("❌ v0.9 通用化专项测试失败：", err);
  process.exit(1);
});
