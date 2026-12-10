import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { InspectionResult } from "../types.js";

/**
 * v0.6 多表关联 CSV 导入引擎专项测试（M1–M5，独立临时 SQLite）：
 *   M1: 经典 2 表关联（客户+BD 维度表 + 制作漏斗表）按默认 id 关联并触发巡检
 *   M2: 经典 3 表 + 异名自定义主键（客户编号 / creator_id / billing_uid），跨表字段互不覆盖
 *   M3: 制作表同 (id, period) 多行明细自动 SUM 聚合
 *   M4: 大小写主键容错 & fact_left vs inner 连接策略 + 孤儿 ID 诊断
 *   M5: previewMultiTableImport 零副作用 & 纯维度表批量更新历史负责人
 */
async function runMultiTableImportTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-multitable-"));
  process.env.DB_PATH = path.join(tempDir, "test_multitable.db");

  const { getDb } = await import("../db/index.js");
  const {
    importMultiTables,
    inspectCsvTableSchema,
    previewMultiTableImport,
  } = await import("../db/multiTableImporter.js");
  const { OpsRouter } = await import("../agent/router.js");
  const { OpsWorker } = await import("../agent/worker.js");

  console.log("================================================================");
  console.log("🧪 v0.6 多表关联 CSV 导入引擎专项测试（M1–M5）");
  console.log("================================================================\n");

  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(300);

  try {
    // ------------------------------------------------------------------
    // M1: 经典 2 表关联（客户+BD 维度表 + 制作漏斗表）
    // ------------------------------------------------------------------
    console.log("▶️  [M1] 验证经典 2 表关联（客户+BD表 + 制作漏斗表）按 id 合并并巡检...");
    const m1Customers = [
      "id,name,owner",
      "c_01,星云智能,林晓峰",
      "c_02,极光内容,陈思瑶",
    ].join("\n");
    const m1Production = [
      "id,period,usage,outcome,submitted,failed,succeeded,adopted",
      "c_01,2026-W10,180000,14000,100,40,60,50",
      "c_02,2026-W10,220000,5000,80,4,76,8",
    ].join("\n");

    const inspectedDim = inspectCsvTableSchema(m1Customers, "客户BD表.csv");
    assert.equal(inspectedDim.suggestedRole, "dimension");
    assert.equal(inspectedDim.suggestedJoinKey, "id");

    const inspectedFact = inspectCsvTableSchema(m1Production, "制作表.csv");
    assert.equal(inspectedFact.suggestedRole, "fact");

    const m1Res = importMultiTables({
      tables: [
        { tableName: "客户BD表.csv", csvText: m1Customers },
        { tableName: "制作表.csv", csvText: m1Production },
      ],
      mode: "replace",
    });
    assert.equal(m1Res.importedRows, 2);
    assert.equal(m1Res.matchRatePct, 100);

    const ack = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task = await worker.waitForTask(ack.taskId, 20_000);
    assert.equal(task.status, "completed");
    const inspection = JSON.parse(task.result_summary || "{}") as InspectionResult;
    const c01 = inspection.evaluations.find((e) => e.id === "c_01");
    const c02 = inspection.evaluations.find((e) => e.id === "c_02");
    assert.equal(c01?.owner, "林晓峰");
    assert.equal(c01?.effective_tier, "高失败预警");
    assert.equal(c02?.owner, "陈思瑶");
    assert.equal(c02?.effective_tier, "低采纳预警");
    console.log("   ✅ M1 通过：2 表关联并成功触发全链路分级！\n");

    // ------------------------------------------------------------------
    // M2: 经典 3 表 + 各自备注异名自定义主键，且跨表字段互不覆盖
    // ------------------------------------------------------------------
    console.log("▶️  [M2] 验证 3 表异名自定义主键（客户编号 / creator_id / billing_uid）非覆盖拼合...");
    const m2Dim = [
      "客户编号,客户名称,销售负责人",
      "10086,数字一号科技,赵婉清",
      "org-beta,贝塔工作室,周明远",
    ].join("\n");
    const m2Prod = [
      "creator_id,period,submitted,failed,succeeded,adopted",
      "10086,2026-W11,100,10,90,72",
      "org-beta,2026-W11,50,20,30,25",
    ].join("\n");
    const m2Billing = [
      "billing_uid,week,usage,outcome",
      "10086,2026-W11,650000,240000",
      "org-beta,2026-W11,150000,12000",
    ].join("\n");

    const m2Res = importMultiTables({
      tables: [
        { tableName: "客户主档.csv", csvText: m2Dim, joinKeyColumn: "客户编号", columnMapping: { owner: "销售负责人" } },
        { tableName: "制作漏斗.csv", csvText: m2Prod, joinKeyColumn: "creator_id" },
        { tableName: "算力账单.csv", csvText: m2Billing, joinKeyColumn: "billing_uid" },
      ],
      mode: "replace",
    });
    assert.equal(m2Res.importedRows, 2);
    assert.equal(m2Res.matchRatePct, 100);

    const row10086 = db
      .prepare("SELECT * FROM usage_metrics_weekly WHERE id = '10086' AND period = '2026-W11'")
      .get() as any;
    assert.equal(row10086.name, "数字一号科技");
    assert.equal(row10086.owner, "赵婉清");
    assert.equal(row10086.usage, 650000, "表3的 usage 不得被表2缺失列清零");
    assert.equal(row10086.outcome, 240000, "表3的 outcome 不得被表2缺失列清零");
    assert.equal(row10086.submitted, 100, "表2的 submitted 应完整保留");
    assert.equal(row10086.adopted, 72, "表2的 adopted 应完整保留");
    console.log("   ✅ M2 通过：3 表按各自异名主键精确拼合，字段互不覆盖！\n");

    // ------------------------------------------------------------------
    // M3: 同表多行明细自动 SUM 聚合
    // ------------------------------------------------------------------
    console.log("▶️  [M3] 验证制作表同 (id, period) 多行明细自动 SUM 聚合...");
    const m3ProdLogs = [
      "creator_id,period,submitted,failed,succeeded,adopted",
      "10086,2026-W12,30,5,25,20",
      "10086,2026-W12,40,15,25,10",
      "10086,2026-W12,30,10,20,15",
    ].join("\n");
    const m3Res = importMultiTables({
      tables: [
        { tableName: "客户主档.csv", csvText: m2Dim, joinKeyColumn: "客户编号", columnMapping: { owner: "销售负责人" } },
        { tableName: "制作日明细.csv", csvText: m3ProdLogs, joinKeyColumn: "creator_id", aggregateDuplicates: true },
      ],
      mode: "upsert",
    });
    assert.equal(m3Res.importedRows, 1);
    const aggRow = db
      .prepare("SELECT submitted, failed, succeeded, adopted FROM usage_metrics_weekly WHERE id = '10086' AND period = '2026-W12'")
      .get() as { submitted: number; failed: number; succeeded: number; adopted: number };
    assert.equal(aggRow.submitted, 100);
    assert.equal(aggRow.failed, 30);
    assert.equal(aggRow.succeeded, 70);
    assert.equal(aggRow.adopted, 45);
    console.log("   ✅ M3 通过：3 条同周明细自动聚合为 100/30/70/45！\n");

    // ------------------------------------------------------------------
    // M4: 大小写主键容错 & fact_left vs inner 策略
    // ------------------------------------------------------------------
    console.log("▶️  [M4] 验证大小写主键容错与 fact_left / inner 孤儿记录处理...");
    const m4Dim = [
      "id,name,owner",
      "cust_A,大写匹配测试客户,林晓峰",
      "cust_silent,沉默未调用客户,陈思瑶",
    ].join("\n");
    const m4Fact = [
      "uid,period,usage,outcome,submitted,failed,succeeded,adopted",
      "CUST_a,2026-W10,120000,30000,50,2,48,40",
      "orphan_999,2026-W10,80000,1000,20,1,19,10",
    ].join("\n");

    const leftPreview = previewMultiTableImport({
      tables: [
        { tableName: "dim.csv", csvText: m4Dim },
        { tableName: "fact.csv", csvText: m4Fact, joinKeyColumn: "uid" },
      ],
      joinStrategy: "fact_left",
    });
    assert.equal(leftPreview.mergedRowCount, 2, "fact_left 应保留全部 2 条事实记录");
    assert.equal(leftPreview.matchRatePct, 50, "2 个事实 ID 命中 1 个维度 ID -> 50%");
    assert.deepEqual(leftPreview.unmatchedFactIds, ["orphan_999"]);
    assert.deepEqual(leftPreview.unmatchedDimensionIds, ["cust_silent"]);
    const matchedRow = leftPreview.previewRows.find((r) => r.id === "cust_A");
    assert.equal(matchedRow?.name, "大写匹配测试客户", "CUST_a 应大小写不敏感匹配到 cust_A");

    const innerPreview = previewMultiTableImport({
      tables: [
        { tableName: "dim.csv", csvText: m4Dim },
        { tableName: "fact.csv", csvText: m4Fact, joinKeyColumn: "uid" },
      ],
      joinStrategy: "inner",
    });
    assert.equal(innerPreview.mergedRowCount, 1, "inner 模式应过滤掉 orphan_999");
    assert.equal(innerPreview.previewRows[0].id, "cust_A");
    console.log("   ✅ M4 通过：大小写归一化与 fact_left / inner 策略均精准！\n");

    // ------------------------------------------------------------------
    // M5: 预览无副作用 & 纯维度表批量更新已有历史负责人
    // ------------------------------------------------------------------
    console.log("▶️  [M5] 验证预览不写库 & 纯维度表批量更新历史记录负责人...");
    const countBefore = (
      db.prepare("SELECT COUNT(*) AS cnt FROM usage_metrics_weekly").get() as { cnt: number }
    ).cnt;
    // M4 仅调用了 previewMultiTableImport，库中不应出现 cust_A 或 orphan_999
    const existsCustA = db
      .prepare("SELECT id FROM usage_metrics_weekly WHERE id = 'cust_A'")
      .get();
    assert.equal(existsCustA, undefined, "previewMultiTableImport 不得写入数据库");
    assert.ok(countBefore > 0);

    // 仅上传新维度表，将 10086 的负责人从 赵婉清 变更为 新负责人-吴敏
    const handoverDim = [
      "客户编号,客户名,新负责人",
      "10086,数字一号科技(已更名),吴敏",
    ].join("\n");
    const dimOnlyRes = importMultiTables({
      tables: [
        {
          tableName: "BD交接表.csv",
          csvText: handoverDim,
          joinKeyColumn: "客户编号",
          columnMapping: { owner: "新负责人" },
        },
      ],
    });
    assert.equal(dimOnlyRes.dimensionOnlyUpdate, true);
    assert.ok(dimOnlyRes.updatedExistingRows >= 2, "应批量更新 10086 的多周历史记录");

    const updatedRows = db
      .prepare("SELECT name, owner FROM usage_metrics_weekly WHERE id = '10086'")
      .all() as unknown as Array<{ name: string; owner: string }>;
    assert.ok(updatedRows.every((r) => r.owner === "吴敏" && r.name === "数字一号科技(已更名)"));
    console.log("   ✅ M5 通过：预览零副作用，纯维度表批量交接负责人成功！\n");

    console.log("================================================================");
    console.log("🎉 v0.6 多表关联导入专项测试 M1–M5 全部 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runMultiTableImportTests().catch((err) => {
  console.error("❌ v0.6 多表关联导入专项测试失败：", err);
  process.exit(1);
});
