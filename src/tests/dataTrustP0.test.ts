import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function runDataTrustP0Tests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-p0trust-"));
  const tempDbPath = path.join(tempDir, "p0_trust.db");
  process.env.DB_PATH = tempDbPath;

  console.log("================================================================");
  console.log("🔍 开始运行 v0.9.2 P0 数据可信度专项测试（6 项全覆盖）");
  console.log("================================================================\n");

  try {
    const { getDb } = await import("../db/index.js");
    const { importUsageCsv } = await import("../db/csvImporter.js");
    const { importMultiTables, previewMultiTableImport } = await import("../db/multiTableImporter.js");
    const {
      getImportBatchById,
      listImportBatches,
      rollbackImportBatch,
    } = await import("../db/importBatchService.js");
    const { buildMetricGlossary } = await import("../rules/metricGlossaryService.js");

    const db = getDb();

    // ------------------------------------------------------------------
    // P0-1: 缺失值处理 + 异常行精准定位（空单元格不拉低均值、负数与非数字文本带行号定位）
    // ------------------------------------------------------------------
    console.log("▶️  [P0-1] 验证缺失值不污染均值分母 & 异常行精准定位（表名+行号+列名+原值）...");
    const missingValCsv = [
      "id,name,owner,period,usage,outcome,复购率",
      "M01,蓝海电商,陈思瑶,2026-W11,1000,500,100",
      "M01,蓝海电商,陈思瑶,2026-W11,200,100,",
      "M01,蓝海电商,陈思瑶,2026-W11,300,100,N/A",
      "M01,蓝海电商,陈思瑶,2026-W11,100,50,--",
      "M01,蓝海电商,陈思瑶,2026-W11,400,250,200",
      "M01,蓝海电商,陈思瑶,2026-W11,abc,100,待补",
      "M02,负数测试户,周明远,2026-W11,-500,80,50",
      ",无ID异常行,周明远,2026-W11,100,10,10",
    ].join("\n");

    const r1 = importUsageCsv(missingValCsv, "replace", {
      sourceName: "缺失值测试表.csv",
      customMetricColumns: [
        { columnName: "复购率", key: "复购率", label: "复购率", unit: "%", aggregation: "avg" },
      ],
    });

    const m01Row = db
      .prepare("SELECT * FROM usage_metrics_weekly WHERE id = 'M01' AND period = '2026-W11'")
      .get() as any;
    assert.ok(m01Row, "M01 应成功入库");
    assert.equal(m01Row.usage, 2000, "有效 usage 累加应为 2000");
    const m01Custom = JSON.parse(m01Row.custom_metrics_json);
    assert.equal(
      m01Custom["复购率"],
      150,
      "复购率 AVG 应仅按有效值 (100+200)/2=150 计算，空值/N/A/--/待补绝不能拉低均值！"
    );

    assert.ok(r1.quality, "应返回数据质量体检报告");
    assert.equal(r1.quality.skippedRows, 1, "无 ID 行应跳过 1 行");
    assert.ok(r1.quality.missingCellCount >= 3, "应识别到至少 3 处缺失单元格");
    assert.ok(r1.quality.invalidNumberCount >= 2, "应识别到 usage=abc 和 复购率=待补 两处非数字文本");
    assert.equal(r1.quality.negativeNumberCount, 1, "应识别到 M02 的 -500 负数");

    const invalidUsageIssue = r1.quality.rowIssues.find(
      (i) => i.code === "INVALID_NUMBER" && i.columnName === "usage"
    );
    assert.ok(invalidUsageIssue, "异常行清单应精准定位 usage=abc");
    assert.equal(invalidUsageIssue.rowNumber, 7, "usage=abc 位于 CSV 第 7 行");
    assert.equal(invalidUsageIssue.rawValue, "abc");
    assert.equal(invalidUsageIssue.tableName, "缺失值测试表.csv");

    const negIssue = r1.quality.rowIssues.find((i) => i.code === "NEGATIVE_NUMBER");
    assert.ok(negIssue, "异常行清单应精准定位负数行");
    assert.equal(negIssue.rowNumber, 8, "M02 负数行位于第 8 行");
    assert.equal(negIssue.rawValue, "-500");

    const missingKeyIssue = r1.quality.rowIssues.find((i) => i.code === "MISSING_KEY_OR_PERIOD");
    assert.ok(missingKeyIssue && missingKeyIssue.rowNumber === 9, "无 ID 跳过行应精准定位到第 9 行");
    console.log("   ✅ P0-1 通过！\n");

    // ------------------------------------------------------------------
    // P0-2: 增量更新保护（单表 + 多表补导部分列绝不覆盖清空原库其它字段与自定义指标）
    // ------------------------------------------------------------------
    console.log("▶️  [P0-2] 验证增量更新保护（补导部分列时原名称/负责人/分层/漏斗/旧自定义指标完好无损）...");
    const fullBaseCsv = [
      "id,name,owner,segment,period,usage,outcome,submitted,failed,succeeded,adopted,客单价",
      "U001,星海互动,陈思瑶,KA,2026-W11,10000,5000,100,5,95,80,888",
    ].join("\n");
    importUsageCsv(fullBaseCsv, "replace", {
      sourceName: "完整底表.csv",
      customMetricColumns: [{ columnName: "客单价", key: "客单价", label: "客单价", unit: "元", aggregation: "sum" }],
    });

    // 仅补导账单消耗列 + 一个新自定义指标（故意不传 name/owner/segment/outcome/submitted/failed/succeeded/adopted）
    const partialBillingCsv = [
      "id,period,usage,新指标",
      "U001,2026-W11,25000,66",
    ].join("\n");
    const rPartial = importUsageCsv(partialBillingCsv, "upsert", {
      sourceName: "仅账单补导.csv",
      customMetricColumns: [{ columnName: "新指标", key: "新指标", label: "新指标", unit: "", aggregation: "sum" }],
    });

    const u001After = db
      .prepare("SELECT * FROM usage_metrics_weekly WHERE id = 'U001' AND period = '2026-W11'")
      .get() as any;
    assert.equal(u001After.usage, 25000, "本次提供的 usage 应更新为 25000");
    assert.equal(u001After.name, "星海互动", "未提供 name 列时原名称必须保留");
    assert.equal(u001After.owner, "陈思瑶", "未提供 owner 列时原负责人必须保留");
    assert.equal(u001After.segment, "KA", "未提供 segment 列时原客群分层必须保留");
    assert.equal(u001After.outcome, 5000, "未提供 outcome 列时原产出绝不能被归零");
    assert.equal(u001After.submitted, 100, "未提供 submitted 列时原发起数绝不能被归零");
    assert.equal(u001After.failed, 5, "未提供 failed 列时原失败数绝不能被归零");
    assert.equal(u001After.succeeded, 95, "未提供 succeeded 列时原成功数绝不能被归零");
    assert.equal(u001After.adopted, 80, "未提供 adopted 列时原采纳数绝不能被归零");
    const mergedCustom = JSON.parse(u001After.custom_metrics_json);
    assert.equal(mergedCustom["客单价"], 888, "历史自定义指标 客单价 应键级合并保留");
    assert.equal(mergedCustom["新指标"], 66, "新增自定义指标 新指标 应同步写入");
    assert.ok((rPartial.quality?.protectedFields.length || 0) >= 5, "应汇报受保护字段列表");
    assert.equal(rPartial.quality?.updatedRows, 1);
    assert.equal(rPartial.quality?.insertedRows, 0);

    // 多表增量补导同样触发增量更新保护
    const rMultiPartial = importMultiTables({
      mode: "upsert",
      tables: [
        {
          tableName: "多表仅产出补导.csv",
          role: "fact",
          csvText: "id,period,outcome\nU001,2026-W11,9200",
        },
      ],
    });
    const u001AfterMulti = db
      .prepare("SELECT * FROM usage_metrics_weekly WHERE id = 'U001' AND period = '2026-W11'")
      .get() as any;
    assert.equal(u001AfterMulti.outcome, 9200, "多表补导的 outcome 应更新为 9200");
    assert.equal(u001AfterMulti.usage, 25000, "多表增量补导应保护原有 usage 不归零");
    assert.equal(u001AfterMulti.adopted, 80, "多表增量补导应保护原有漏斗采纳数不归零");
    assert.ok((rMultiPartial.quality?.protectedFields.length || 0) >= 4);
    console.log("   ✅ P0-2 通过！\n");

    // ------------------------------------------------------------------
    // P0-3: 流水金额对账（负号扣费自动转正、未映射状态标红不平衡、跨周回滚超额差额平衡）
    // ------------------------------------------------------------------
    console.log("▶️  [P0-3] 验证流水金额对账（负号扣费转正 + 未映射告警 + 跨周回滚差额核平）...");
    const ledgerWithUnmapped = [
      "用户ID,时间,变动类型,变动积分",
      "L01,2026-03-10,消耗,-500",
      "L01,2026-03-11,消耗,-300",
      "L01,2026-03-11,回滚,200",
      "L01,2026-03-12,赠送,1000",
      "L01,2026-03-12,到期,50",
      "L01,2026-03-12,神秘新状态,88",
    ].join("\n");

    const pivotCfg = {
      enabled: true,
      eventTypeColumn: "变动类型",
      amountColumn: "变动积分",
      valueMappings: [
        { value: "消耗", action: "usage_and_submit" as const },
        { value: "回滚", action: "rollback_and_fail" as const },
        { value: "赠送", action: "custom_metric_sum" as const, customMetricKey: "赠送积分" },
        { value: "到期", action: "ignore" as const },
      ],
    };

    const previewLedger = previewMultiTableImport({
      tables: [
        {
          tableName: "原始扣费流水.csv",
          role: "fact",
          csvText: ledgerWithUnmapped,
          eventPivot: pivotCfg,
        },
      ],
    });

    const rec1 = previewLedger.quality?.reconciliation;
    assert.ok(rec1 && rec1.enabled, "预览阶段应生成流水对账单");
    assert.equal(rec1.totalLedgerRows, 6);
    assert.equal(rec1.accountedRows, 4);
    assert.equal(rec1.ignoredRows, 1);
    assert.equal(rec1.unmappedRows, 1, "应抓出 1 条未映射状态「神秘新状态」");
    assert.equal(rec1.absConvertedCount, 2, "两条带负号扣费 (-500, -300) 应自动按绝对值记账");
    assert.equal(rec1.grossDeductAmount, 800, "毛消耗应为 800（而非 0！）");
    assert.equal(rec1.rollbackAmount, 200);
    assert.equal(rec1.netUsageAmount, 600, "净消耗应为 800 - 200 = 600");
    assert.equal(rec1.customSumAmount, 1000);
    assert.equal(rec1.isBalanced, false, "存在未映射状态时对账状态必须标为未平衡提醒");
    assert.ok(
      previewLedger.quality?.rowIssues.some((i) => i.code === "UNMAPPED_EVENT" && i.rowNumber === 7),
      "应精准定位第 7 行未映射事件"
    );

    // 测试完全映射 + 回滚超额（跨周退款）平衡对账
    const balancedLedger = [
      "用户ID,时间,变动类型,变动积分",
      "L01,2026-03-10,消耗,-100",
      "L01,2026-03-11,回滚,250",
    ].join("\n");
    const rBal = importUsageCsv(balancedLedger, "upsert", {
      sourceName: "跨周回滚流水.csv",
      eventPivot: pivotCfg,
    });
    const rec2 = rBal.quality?.reconciliation;
    assert.ok(rec2 && rec2.enabled);
    assert.equal(rec2.grossDeductAmount, 100);
    assert.equal(rec2.rollbackAmount, 250);
    assert.equal(rec2.clampedDiffAmount, 150, "应记录 150 的归零截断差额");
    assert.equal(rec2.netUsageAmount, 0);
    assert.equal(rec2.isBalanced, true, "毛消耗(100) - 回滚(250) + 截断差额(150) = 0，应完全对平");
    assert.ok(
      rBal.quality?.rowIssues.some((i) => i.code === "ROLLBACK_EXCEEDS_USAGE"),
      "应记录回滚大于当周消耗的预警定位"
    );
    console.log("   ✅ P0-3 通过！\n");

    // ------------------------------------------------------------------
    // P0-4: 导入批次记录 & 一键撤回误导入
    // ------------------------------------------------------------------
    console.log("▶️  [P0-4] 验证导入批次历史留痕与误导入一键撤回...");
    const batchesBefore = listImportBatches(20);
    assert.ok(batchesBefore.length >= 4, "此前 4 次导入应全部留痕入库");

    const badImport = importUsageCsv(
      "id,name,owner,period,usage,outcome\nBAD_999,误导入脏客户,未知,2026-W11,999999,0",
      "replace",
      { sourceName: "手滑全量覆写错表.csv" }
    );
    assert.ok(badImport.batchId, "应返回本次批次 ID");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS cnt FROM usage_metrics_weekly WHERE id = 'U001'").get() as any).cnt,
      0,
      "误用全量替换后原 U001 暂时被覆盖"
    );

    const rolled = rollbackImportBatch(badImport.batchId);
    assert.equal(rolled.batch.rolledBack, true);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS cnt FROM usage_metrics_weekly WHERE id = 'BAD_999'").get() as any).cnt,
      0,
      "撤回后误导入的 BAD_999 应彻底消失"
    );
    const restoredU001 = db
      .prepare("SELECT * FROM usage_metrics_weekly WHERE id = 'U001' AND period = '2026-W11'")
      .get() as any;
    assert.ok(restoredU001 && restoredU001.outcome === 9200, "撤回后原 U001 完整数据应 100% 恢复");
    assert.equal(getImportBatchById(badImport.batchId)?.rolledBack, true);
    console.log("   ✅ P0-4 通过！\n");

    // ------------------------------------------------------------------
    // P0-5 & P0-6: 指标口径说明动态生成（含核心 KPI、漏斗、数据治理、自定义指标）
    // ------------------------------------------------------------------
    console.log("▶️  [P0-5/6] 验证指标口径说明动态生成...");
    const glossary = buildMetricGlossary();
    assert.ok(glossary.items.length >= 8, "应包含全部核心口径与防误报口径");
    assert.ok(glossary.items.some((i) => i.id === "failure_rate" && i.numerator && i.denominator));
    assert.ok(glossary.items.some((i) => i.id === "missing_value_policy"));
    assert.ok(glossary.items.some((i) => i.id === "incremental_upsert_policy"));
    assert.ok(glossary.items.some((i) => i.id === "ledger_reconciliation_policy"));
    assert.ok(
      glossary.items.some((i) => i.category === "custom_metric"),
      "口径手册应自动收录当前已启用的自定义指标"
    );
    console.log("   ✅ P0-5/6 通过！\n");

    console.log("================================================================");
    console.log("🎉 v0.9.2 P0 数据可信度 6 项专项测试全部 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runDataTrustP0Tests().catch((err) => {
  console.error("❌ v0.9.2 P0 数据可信度测试失败：", err);
  process.exit(1);
});
