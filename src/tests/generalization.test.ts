import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InspectionResult } from "../types.js";

/**
 * v0.5 通用化与向后兼容专项测试（G1–G4）：
 *   G1: 任意格式 id（纯数字 10086、连字符 org-alpha-01、usr_99）全链路导入、对话识别、记忆录入与飞书回调
 *   G2: 旧版 CSV 表头（ak_id/customer_name/bd_name/week_label/chars_used/video_views/tasks_downloaded）100% 兼容
 *   G3: 旧版 SQLite 数据库（仅含 api_usage_weekly 与 memory_rules(ak_id, customer_name)）自动无损迁移
 *   G4: 多行业场景模板切换（general_ai_api -> enterprise_saas -> 自定义术语）全链路报告/话术/飞书/模板联动
 */
async function runGeneralizationTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-gen-"));
  const mainDbPath = path.join(tempDir, "gen_main.db");
  const legacyDbPath = path.join(tempDir, "legacy_v02.db");
  process.env.DB_PATH = mainDbPath;

  const { getDb, initSchema } = await import("../db/index.js");
  const { buildSampleCsvTemplate, importUsageCsv } = await import("../db/csvImporter.js");
  const {
    applyDomainPreset,
    getDomainProfile,
    resetDomainProfile,
    updateDomainProfile,
  } = await import("../rules/domainProfileService.js");
  const { OpsRouter } = await import("../agent/router.js");
  const { OpsWorker } = await import("../agent/worker.js");
  const { buildFeishuAlertCard, handleFeishuCardCallback } = await import(
    "../integrations/feishu.js"
  );

  console.log("================================================================");
  console.log("🧪 v0.5 项目泛化与向后兼容专项测试（G1–G4）");
  console.log("================================================================\n");

  const db = getDb();
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  worker.start(300);

  try {
    // ------------------------------------------------------------------
    // G1: 任意格式 id（无 ak_ 前缀）全链路闭环
    // ------------------------------------------------------------------
    console.log("▶️  [G1] 验证纯数字 ID(10086) 与连字符 ID(org-alpha-01) 全链路闭环...");
    const genericCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "10086,数字租户一号,张敏,2026-W09,500000,100,100,5,95,80",
      "10086,数字租户一号,张敏,2026-W10,600000,120,100,5,95,80",
      "org-alpha-01,阿尔法企业团队,李明,2026-W10,180000,12000,100,40,60,50",
    ].join("\n");
    const g1Import = importUsageCsv(genericCsv, "replace");
    assert.equal(g1Import.importedRows, 3);
    assert.equal(g1Import.uniqueEntities, 2);

    // Router 精准识别纯数字 ID 10086（无 ak_ 前缀）
    const numReply = await router.handleUserMessage("给10086宽限2周，他们正在灰度验收先别关停");
    assert.equal(numReply.intent, "add_memory");
    assert.equal(numReply.savedRule?.target_id, "10086");
    assert.equal(numReply.savedRule?.target_name, "数字租户一号");

    // Router 精准识别连字符 ID org-alpha-01 查询详情
    const detailReply = await router.handleUserMessage("查一下 org-alpha-01 的情况");
    assert.equal(detailReply.intent, "query_analytics");
    assert.ok(detailReply.reply.includes("阿尔法企业团队"));
    assert.ok(detailReply.reply.includes("40%"));

    // 飞书回调直接传通用 id: "org-alpha-01"
    const cbRes = handleFeishuCardCallback(
      {
        schema: "2.0",
        header: { event_type: "card.action.trigger" },
        event: {
          operator: { open_id: "ou_csm_li" },
          action: {
            value: {
              action_type: "start_intervention",
              id: "org-alpha-01",
              name: "阿尔法企业团队",
              weeks: 2,
              reason: "已排查超时限流",
            },
          },
        },
      },
      router,
      ""
    );
    assert.equal(cbRes.statusCode, 200);
    assert.equal(cbRes.savedRule?.target_id, "org-alpha-01");
    assert.equal(cbRes.savedRule?.rule_type, "intervention_watch");
    console.log("   ✅ G1 通过：纯数字与连字符 ID 在导入/对话/记忆/飞书回调全链路畅通！\n");

    // ------------------------------------------------------------------
    // G2: 旧版 CSV 表头 100% 向后兼容
    // ------------------------------------------------------------------
    console.log("▶️  [G2] 验证旧版 TTS 字段表头 CSV（ak_id/chars_used/video_views/bd_name）兼容导入...");
    const legacyCsv = [
      "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
      "ak_legacy_01,老客户示例,王芳,2026-W10,250000,4000,80,4,76,10",
    ].join("\n");
    const g2Import = importUsageCsv(legacyCsv, "upsert");
    assert.equal(g2Import.importedRows, 1);
    const legacyRow = db
      .prepare("SELECT id, name, owner, period, usage, outcome, adopted FROM usage_metrics_weekly WHERE id = 'ak_legacy_01'")
      .get() as {
      id: string;
      name: string;
      owner: string;
      period: string;
      usage: number;
      outcome: number;
      adopted: number;
    };
    assert.equal(legacyRow.name, "老客户示例");
    assert.equal(legacyRow.owner, "王芳");
    assert.equal(legacyRow.usage, 250000);
    assert.equal(legacyRow.outcome, 4000);
    assert.equal(legacyRow.adopted, 10);
    console.log("   ✅ G2 通过：旧版 CSV 表头自动映射到通用 Schema！\n");

    // ------------------------------------------------------------------
    // G3: 旧版 SQLite 数据库无损自动迁移
    // ------------------------------------------------------------------
    console.log("▶️  [G3] 验证旧版 SQLite 数据库（api_usage_weekly + 旧 memory_rules）无损迁移...");
    const legacyDb = new DatabaseSync(legacyDbPath);
    legacyDb.exec(`
      CREATE TABLE api_usage_weekly (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ak_id TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        bd_name TEXT NOT NULL,
        week_label TEXT NOT NULL,
        chars_used INTEGER NOT NULL,
        video_views INTEGER NOT NULL,
        tasks_submitted INTEGER NOT NULL DEFAULT 0,
        tasks_failed INTEGER NOT NULL DEFAULT 0,
        tasks_succeeded INTEGER NOT NULL DEFAULT 0,
        tasks_downloaded INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '2026-03-01 00:00:00',
        UNIQUE(ak_id, week_label)
      );
      INSERT INTO api_usage_weekly (ak_id, customer_name, bd_name, week_label, chars_used, video_views, tasks_submitted, tasks_failed, tasks_succeeded, tasks_downloaded)
      VALUES ('ak_old_99', '历史迁移客户', '陈思瑶', '2026-W10', 400000, 100, 50, 5, 45, 30);

      CREATE TABLE memory_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ak_id TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        rule_type TEXT NOT NULL DEFAULT 'grace_period',
        reason TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'ops_admin',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT '2026-03-01 00:00:00'
      );
      INSERT INTO memory_rules (ak_id, customer_name, rule_type, reason, valid_until)
      VALUES ('ak_old_99', '历史迁移客户', 'grace_period', '历史老库宽限备注', '2026-W12');
    `);

    // 触发新版本 initSchema 执行自动无损迁移
    initSchema(legacyDb);

    const migratedUsage = legacyDb
      .prepare("SELECT id, name, owner, period, usage, outcome, adopted FROM usage_metrics_weekly WHERE id = 'ak_old_99'")
      .get() as { id: string; name: string; usage: number; adopted: number } | undefined;
    assert.ok(migratedUsage, "旧表 api_usage_weekly 数据应自动迁移到 usage_metrics_weekly");
    assert.equal(migratedUsage.name, "历史迁移客户");
    assert.equal(migratedUsage.usage, 400000);
    assert.equal(migratedUsage.adopted, 30);

    const migratedMemory = legacyDb
      .prepare("SELECT target_id, target_name, reason FROM memory_rules WHERE target_id = 'ak_old_99'")
      .get() as { target_id: string; target_name: string; reason: string } | undefined;
    assert.ok(migratedMemory, "旧表 memory_rules 应无损迁移为 target_id / target_name");
    assert.equal(migratedMemory.target_name, "历史迁移客户");
    assert.equal(migratedMemory.reason, "历史老库宽限备注");
    legacyDb.close();
    console.log("   ✅ G3 通过：旧 SQLite 用量表与记忆表均无损迁移！\n");

    // ------------------------------------------------------------------
    // G4: 多行业场景模板切换与自定义术语全链路联动
    // ------------------------------------------------------------------
    console.log("▶️  [G4] 验证多行业场景预设切换 & 自定义术语联动周报/话术/飞书/模板...");
    applyDomainPreset("enterprise_saas", true);
    assert.equal(getDomainProfile().presetId, "enterprise_saas");
    assert.equal(getDomainProfile().entityLabel, "租户");
    assert.equal(getDomainProfile().ownerLabel, "客户成功经理");
    assert.ok(buildSampleCsvTemplate(getDomainProfile()).includes("org_101"));

    // 进一步自定义行业术语
    const customProfile = updateDomainProfile({
      presetName: "GPU 推理云",
      entityLabel: "工作空间",
      ownerLabel: "技术架构师",
      usageLabel: "GPU小时",
      usageUnit: "GPUh",
      outcomeLabel: "交付订单",
      outcomeUnit: "单",
      adoptionRateLabel: "验收率",
    });
    assert.equal(customProfile.usageLabel, "GPU小时");
    assert.equal(getDomainProfile().ownerLabel, "技术架构师");

    const ack = router.dispatchWeeklyInspection("manual", "2026-W10");
    const task = await worker.waitForTask(ack.taskId, 20_000);
    assert.equal(task.status, "completed");
    const result = JSON.parse(task.result_summary || "{}") as InspectionResult;

    assert.ok(result.healthReportMarkdown.includes("GPU 推理云"), "周报标题应反映自定义场景名");
    assert.ok(result.healthReportMarkdown.includes("GPU小时"), "周报应使用自定义消耗术语");
    assert.ok(result.healthReportMarkdown.includes("验收率"), "周报应使用自定义采纳率术语");
    assert.ok(result.ownerScriptsMarkdown.includes("技术架构师"), "沟通话术应使用自定义负责人称谓");

    const cardJson = JSON.stringify(buildFeishuAlertCard(result));
    assert.ok(cardJson.includes("GPU小时") && cardJson.includes("验收率"), "飞书卡片应联动自定义术语");

    resetDomainProfile();
    assert.equal(getDomainProfile().presetId, "general_ai_api");
    console.log("   ✅ G4 通过：场景预设切换、自定义术语、周报/话术/飞书卡片全链路联动！\n");

    console.log("================================================================");
    console.log("🎉 v0.5 项目泛化与向后兼容专项测试 G1–G4 全部 100% 通过！");
    console.log("================================================================");
  } finally {
    worker.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runGeneralizationTests().catch((err) => {
  console.error("❌ v0.5 泛化专项测试失败：", err);
  process.exit(1);
});
