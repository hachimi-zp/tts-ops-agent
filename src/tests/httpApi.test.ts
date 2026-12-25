import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * P0 v0.7 端到端集成测试：
 *   1. GBK/GB18030 自动解码（无乱码）& 自然日期自动归桶 ISO 周次
 *   2. 真实 HTTP 服务器端到端验证：
 *      - 静态资源服务 & 目录遍历防护 (404)
 *      - 超大请求体保护 (413 Payload Too Large)
 *      - 日级日期 CSV 导入自动归桶聚合
 *      - 多表 inspect / preview / import 与非标列 columnMapping
 *      - 导入映射模板持久化 CRUD (/api/import-templates)
 *      - 详情抽屉快捷记忆接口 (POST /api/memory & DELETE /api/memory/:id)
 *      - 规则阈值、多行业场景切换与飞书双向回调接口
 */
async function runHttpApiTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ops-agent-http-"));
  process.env.DB_PATH = path.join(tempDir, "test_http.db");

  const { decodeTextBuffer } = await import("../db/textDecoder.js");
  const { normalizePeriodLabel } = await import("../rules/weekUtils.js");
  const { seedDatabase } = await import("../db/seed.js");
  const { startWebConsole } = await import("../web/server.js");

  console.log("================================================================");
  console.log("🧪 v0.7 P0 端到端测试：GBK/日期归桶 + 映射模板 + 真实 HTTP API");
  console.log("================================================================\n");

  // 1. GBK/GB18030 字节流自动探测与无乱码解码验证
  // GBK 编码的 "客户" = 0xBF 0xCD 0xBB 0xA7，拼接 ",id\n"
  console.log("▶️  [Step 1] 验证 GBK/GB18030 编码自动探测与自然日期归桶 ISO 周...");
  const gbkBytes = Buffer.from([0xbf, 0xcd, 0xbb, 0xa7, 0x2c, 0x69, 0x64, 0x0a]);
  const decodedGbk = decodeTextBuffer(gbkBytes);
  assert.equal(decodedGbk.encoding, "gb18030", "非法 UTF-8 字节应自动回退 GB18030");
  assert.equal(decodedGbk.text, "客户,id\n", "GBK 中文字节应无乱码解码为「客户,id」");

  const utf8Bytes = Buffer.from("客户,id\n", "utf8");
  const decodedUtf8 = decodeTextBuffer(utf8Bytes);
  assert.equal(decodedUtf8.encoding, "utf-8");
  assert.equal(decodedUtf8.text, "客户,id\n");

  // 自然日期归桶测试
  assert.equal(normalizePeriodLabel("2026-03-02").period, "2026-W10");
  assert.equal(normalizePeriodLabel("2026/3/8").period, "2026-W10");
  assert.equal(normalizePeriodLabel("2026年3月5日").period, "2026-W10");
  assert.equal(normalizePeriodLabel("20260309").period, "2026-W11");
  assert.equal(normalizePeriodLabel("2026-W5").period, "2026-W05");
  console.log("   ✅ Step 1 通过：GBK 转码与 5 种日期格式自动归桶全部精准！\n");

  // 2. 启动真实本地 HTTP 服务（随机空闲端口 0）
  seedDatabase(true);
  const server = await startWebConsole(0);
  const addr = server.address();
  assert.ok(addr && typeof addr === "object", "HTTP 服务应成功绑定端口");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 2.1 首页 & 目录遍历防护
    console.log("▶️  [Step 2] 验证首页静态服务、目录遍历防护 (404) 与超大请求体保护 (413)...");
    const homeResp = await fetch(`${baseUrl}/`);
    assert.equal(homeResp.status, 200);
    const homeHtml = await homeResp.text();
    assert.ok(homeHtml.includes("entityDrawerBackdrop"), "前端应包含主体详情抽屉 DOM");

    const traversalResp = await fetch(`${baseUrl}/..%2Fpackage.json`);
    assert.equal(traversalResp.status, 404, "路径穿越请求必须返回 404");

    // 413 限流验证（> 5MB 发给 /api/import-csv）
    const hugeBody = JSON.stringify({ csvText: "a".repeat(5 * 1024 * 1024 + 512) });
    let got413OrReset = false;
    try {
      const tooLargeResp = await fetch(`${baseUrl}/api/import-csv`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: hugeBody,
      });
      got413OrReset = tooLargeResp.status === 413;
    } catch {
      // req.destroy() 在部分平台可能直接触发 socket reset，同样表示成功拦截
      got413OrReset = true;
    }
    assert.equal(got413OrReset, true, "超过 5MB 的单表请求应被拦截返回 413 或中断连接");
    console.log("   ✅ Step 2 通过！\n");

    // 2.2 日级日期 CSV 导入自动归桶聚合
    console.log("▶️  [Step 3] 验证 POST /api/import-csv 日级日期自动归桶与同周聚合...");
    const dailyCsv = [
      "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
      "daily_01,日表测试客户,林晓峰,2026-03-02,100000,15000,50,5,45,30",
      "daily_01,日表测试客户,林晓峰,2026/3/6,120000,20000,50,15,35,20",
    ].join("\n");
    const importResp = await fetch(`${baseUrl}/api/import-csv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csvText: dailyCsv, mode: "replace" }),
    });
    assert.equal(importResp.status, 200);
    const importJson = (await importResp.json()) as any;
    assert.equal(importJson.ok, true);
    assert.deepEqual(importJson.periods, ["2026-W10"], "两条同周日期应归桶为同一个 2026-W10");
    assert.equal(importJson.importedRows, 1, "同周两条日明细应聚合为 1 行");

    const dashResp = await fetch(`${baseUrl}/api/dashboard`);
    const dashJson = (await dashResp.json()) as any;
    const dailyEntity = dashJson.evaluations.find((e: any) => e.id === "daily_01");
    assert.equal(dailyEntity.latest_usage, 220000);
    assert.equal(dailyEntity.latest_submitted, 100);
    assert.equal(dailyEntity.latest_failed, 20);
    console.log("   ✅ Step 3 通过：2 条自然日期日表自动归桶并聚合为 2026-W10！\n");

    // 2.3 导入映射模板 CRUD & 多表非标列 columnMapping
    console.log("▶️  [Step 4] 验证 /api/import-templates 持久化 CRUD 与多表非标列映射...");
    const saveTplResp = await fetch(`${baseUrl}/api/import-templates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "每周CRM+非标制作表",
        joinStrategy: "fact_left",
        tables: [
          {
            tableName: "crm.csv",
            role: "dimension",
            joinKeyColumn: "编号",
            columnMapping: { name: "企业简称", owner: "对接销售" },
          },
          {
            tableName: "prod.csv",
            role: "fact",
            joinKeyColumn: "uid",
            periodColumn: "统计日期",
            columnMapping: { usage: "花费点数", outcome: "最终播放", adopted: "确认导出数" },
          },
        ],
      }),
    });
    assert.equal(saveTplResp.status, 200);
    const savedTpl = ((await saveTplResp.json()) as any).template;
    assert.ok(savedTpl.id > 0);

    const listTplResp = await fetch(`${baseUrl}/api/import-templates`);
    const listTplJson = (await listTplResp.json()) as any;
    assert.ok(listTplJson.templates.some((t: any) => t.name === "每周CRM+非标制作表"));

    // 用非标列名实际调用 /api/import-multi/preview 和 /api/import-multi
    const multiResp = await fetch(`${baseUrl}/api/import-multi`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        joinStrategy: "fact_left",
        mode: "replace",
        tables: [
          {
            tableName: "crm.csv",
            role: "dimension",
            joinKeyColumn: "编号",
            columnMapping: { name: "企业简称", owner: "对接销售" },
            csvText: "编号,企业简称,对接销售\nE900,非标企业A,王总",
          },
          {
            tableName: "prod.csv",
            role: "fact",
            joinKeyColumn: "uid",
            periodColumn: "统计日期",
            columnMapping: {
              usage: "花费点数",
              outcome: "最终播放",
              submitted: "总次数",
              failed: "错误次数",
              adopted: "确认导出数",
            },
            csvText: "uid,统计日期,花费点数,最终播放,总次数,错误次数,确认导出数\nE900,2026-03-11,350000,80000,100,4,82",
          },
        ],
      }),
    });
    assert.equal(multiResp.status, 200);
    const multiJson = (await multiResp.json()) as any;
    assert.equal(multiJson.importedRows, 1);
    assert.deepEqual(multiJson.periods, ["2026-W11"]);
    assert.equal(multiJson.previewRows[0].name, "非标企业A");
    assert.equal(multiJson.previewRows[0].owner, "王总");
    assert.equal(multiJson.previewRows[0].usage, 350000);
    assert.equal(multiJson.previewRows[0].adopted, 82);

    const delTplResp = await fetch(`${baseUrl}/api/import-templates/${savedTpl.id}`, {
      method: "DELETE",
    });
    assert.equal(delTplResp.status, 200);
    console.log("   ✅ Step 4 通过：模板持久化与非标列多表关联全部验证通过！\n");

    // 2.4 抽屉快捷记忆接口 & 场景/阈值/飞书接口
    console.log("▶️  [Step 5] 验证 POST /api/memory 快捷录入、DELETE 删除与 /api/feishu/callback...");
    const addMemResp = await fetch(`${baseUrl}/api/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target_id: "E900",
        rule_type: "intervention_watch",
        weeks: 3,
        reason: "详情抽屉快捷录入复测",
      }),
    });
    assert.equal(addMemResp.status, 200);
    const addMemJson = (await addMemResp.json()) as any;
    assert.equal(addMemJson.savedRule.target_id, "E900");
    assert.equal(addMemJson.savedRule.valid_until, "2026-W14");

    const delMemResp = await fetch(`${baseUrl}/api/memory/${addMemJson.savedRule.id}`, {
      method: "DELETE",
    });
    assert.equal(delMemResp.status, 200);

    const feishuChallengeResp = await fetch(`${baseUrl}/api/feishu/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "http_e2e_ok" }),
    });
    assert.equal(feishuChallengeResp.status, 200);
    assert.equal(((await feishuChallengeResp.json()) as any).challenge, "http_e2e_ok");
    console.log("   ✅ Step 5 通过！\n");

    // 2.5 v0.8 P1 HTTP 接口验证：.xlsx 多 Sheet 提取 + 分层阈值 CRUD + 多轮会话 sessionId
    console.log("▶️  [Step 6] 验证 v0.8 接口：/api/import-xlsx/sheets、/api/rules/segments 与 /api/chat...");
    const { buildMinimalXlsxBuffer } = await import("../db/xlsxReader.js");
    const sampleXlsx = buildMinimalXlsxBuffer([
      { name: "客户表", rows: [["id", "name", "owner", "segment"], ["X01", "表格测试企业", "张敏", "KA"]] },
      { name: "指标表", rows: [["id", "period", "usage", "outcome"], ["X01", "2026-W11", 400000, 120000]] },
    ]);
    const xlsxResp = await fetch(`${baseUrl}/api/import-xlsx/sheets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: "demo.xlsx", base64Data: sampleXlsx.toString("base64") }),
    });
    assert.equal(xlsxResp.status, 200);
    const xlsxJson = (await xlsxResp.json()) as any;
    assert.equal(xlsxJson.ok, true);
    assert.equal(xlsxJson.sheets.length, 2);

    const putSegResp = await fetch(`${baseUrl}/api/rules/segments`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ segment: "KA", thresholds: { highBurnUsageThreshold: 1200000 } }),
    });
    assert.equal(putSegResp.status, 200);
    const segJson = (await putSegResp.json()) as any;
    assert.ok(segJson.segmentPolicies.some((p: any) => p.segment === "KA"));

    const delSegResp = await fetch(`${baseUrl}/api/rules/segments/KA`, { method: "DELETE" });
    assert.equal(delSegResp.status, 200);

    const chatResp = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "查一下 E900 的情况", sessionId: "http_sess_1" }),
    });
    assert.equal(chatResp.status, 200);
    const chatJson = (await chatResp.json()) as any;
    assert.equal(chatJson.sessionId, "http_sess_1");
    assert.ok(String(chatJson.reply).includes("非标企业A"));

    // v0.9 自定义指标与自定义预警 HTTP CRUD 验证
    const putCmResp = await fetch(`${baseUrl}/api/custom-metrics`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        customMetrics: [{ key: "退款额", label: "退款额", unit: "元", aggregation: "sum" }],
      }),
    });
    assert.equal(putCmResp.status, 200);
    assert.equal(((await putCmResp.json()) as any).customMetrics.length, 1);

    const postCaResp = await fetch(`${baseUrl}/api/custom-alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "HTTP测试自定义预警",
        conditions: [{ metricKey: "usage", operator: ">", value: 100000 }],
      }),
    });
    assert.equal(postCaResp.status, 200);
    const createdCa = ((await postCaResp.json()) as any).rule;
    assert.ok(createdCa.id > 0);

    const delCaResp = await fetch(`${baseUrl}/api/custom-alerts/${createdCa.id}`, {
      method: "DELETE",
    });
    assert.equal(delCaResp.status, 200);
    console.log("   ✅ Step 6 通过！\n");

    // 2.6 v0.9.1 隐私脱敏开关 + 备份导出/恢复 + 重置前自动备份 HTTP 端到端验证
    console.log("▶️  [Step 7] 验证 v0.9.1 接口：/api/privacy、/api/backup/* 与重置前自动快照...");
    const getPrivResp = await fetch(`${baseUrl}/api/privacy`);
    assert.equal(getPrivResp.status, 200);
    const getPrivJson = (await getPrivResp.json()) as any;
    assert.equal(getPrivJson.privacySettings.maskLlmEnabled, true);

    const putPrivResp = await fetch(`${baseUrl}/api/privacy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ maskLlmEnabled: false, autoBackupBeforeReset: true }),
    });
    assert.equal(putPrivResp.status, 200);
    assert.equal(((await putPrivResp.json()) as any).privacySettings.maskLlmEnabled, false);

    // 导出完整备份
    const exportResp = await fetch(`${baseUrl}/api/backup/export`);
    assert.equal(exportResp.status, 200);
    assert.ok(String(exportResp.headers.get("content-disposition") || "").includes("ops_agent_backup_"));
    const exportedSnap = (await exportResp.json()) as any;
    assert.equal(exportedSnap.format, "ai-ops-agent-backup");

    // 触发重置演示数据，验证自动留存重置前快照
    const resetResp = await fetch(`${baseUrl}/api/reset-seed`, { method: "POST" });
    assert.equal(resetResp.status, 200);
    const resetJson = (await resetResp.json()) as any;
    assert.ok(resetJson.autoBackup?.fileName?.startsWith("auto_before_reset_"), "重置前应自动留存本地快照");

    const listLocalResp = await fetch(`${baseUrl}/api/backup/local`);
    assert.equal(listLocalResp.status, 200);
    const listLocalJson = (await listLocalResp.json()) as any;
    assert.ok(listLocalJson.backups.length >= 1, "本地快照列表应非空");

    // 恢复导出快照，验证自定义数据 E900 完整回归
    const restoreResp = await fetch(`${baseUrl}/api/backup/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot: exportedSnap }),
    });
    assert.equal(restoreResp.status, 200);
    const restoreJson = (await restoreResp.json()) as any;
    assert.equal(restoreJson.ok, true);

    const afterRestoreDash = (await (await fetch(`${baseUrl}/api/dashboard`)).json()) as any;
    assert.ok(
      afterRestoreDash.evaluations.some((e: any) => e.id === "E900"),
      "从备份恢复后原自定义主体 E900 应完整找回"
    );

    // 一键从本地自动快照恢复
    const restoreLocalResp = await fetch(`${baseUrl}/api/backup/local/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: resetJson.autoBackup.fileName }),
    });
    assert.equal(restoreLocalResp.status, 200);
    assert.equal(((await restoreLocalResp.json()) as any).ok, true);
    console.log("   ✅ Step 7 通过！\n");

    // 2.7 v0.9.2 P0 数据可信度 HTTP 端到端验证：指标口径 + 导入批次 + 一键撤回
    console.log("▶️  [Step 8] 验证 v0.9.2 接口：/api/metrics/glossary、/api/import-batches 与批次撤回...");
    const glossaryResp = await fetch(`${baseUrl}/api/metrics/glossary`);
    assert.equal(glossaryResp.status, 200);
    const glossaryJson = (await glossaryResp.json()) as any;
    assert.equal(glossaryJson.ok, true);
    assert.ok(Array.isArray(glossaryJson.glossary?.items) && glossaryJson.glossary.items.length >= 8);

    const badBatchCsvResp = await fetch(`${baseUrl}/api/import-csv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        csvText: "id,name,owner,period,usage,outcome\nHTTP_BAD_1,错表测试,未知,2026-W11,999,0",
        mode: "replace",
        sourceName: "http_bad_batch.csv",
      }),
    });
    assert.equal(badBatchCsvResp.status, 200);
    const badBatchJson = (await badBatchCsvResp.json()) as any;
    assert.ok(badBatchJson.batchId, "导入接口应返回 batchId");

    const batchesResp = await fetch(`${baseUrl}/api/import-batches`);
    assert.equal(batchesResp.status, 200);
    const batchesJson = (await batchesResp.json()) as any;
    assert.ok(
      batchesJson.batches.some((b: any) => b.batchId === badBatchJson.batchId),
      "批次列表应包含刚刚记录的导入批次"
    );

    const rollbackResp = await fetch(
      `${baseUrl}/api/import-batches/${encodeURIComponent(badBatchJson.batchId)}/rollback`,
      { method: "POST" }
    );
    assert.equal(rollbackResp.status, 200);
    const rollbackJson = (await rollbackResp.json()) as any;
    assert.equal(rollbackJson.ok, true);
    assert.equal(rollbackJson.batch.rolledBack, true);

    const dashAfterRollback = (await (await fetch(`${baseUrl}/api/dashboard`)).json()) as any;
    assert.ok(
      !dashAfterRollback.evaluations.some((e: any) => e.id === "HTTP_BAD_1"),
      "撤回批次后误导入主体应已清除"
    );
    console.log("   ✅ Step 8 通过！\n");

    // 2.8 v1.0.0 P1 HTTP 端到端验证：告警溯源 + 规则版本回滚 + 历史周期回放
    console.log("▶️  [Step 9] 验证 v1.0.0 接口：/api/rules/versions、版本回滚、/api/replay/periods 与历史回放...");
    const verBefore = (await (await fetch(`${baseUrl}/api/rules/versions`)).json()) as any;
    assert.equal(verBefore.ok, true);
    assert.ok(verBefore.versions.length >= 1, "应存在初始规则版本");
    const baseVer = verBefore.versions[verBefore.versions.length - 1].version;

    const putRuleV10 = await fetch(`${baseUrl}/api/rules`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ highFailureRatePct: 48 }),
    });
    assert.equal(putRuleV10.status, 200);
    const putRuleJson = (await putRuleV10.json()) as any;
    assert.ok(putRuleJson.ruleVersion?.version > baseVer, "修改规则应自动生成新版本号");

    const rollbackRuleResp = await fetch(
      `${baseUrl}/api/rules/versions/${baseVer}/rollback`,
      { method: "POST" }
    );
    assert.equal(rollbackRuleResp.status, 200);
    const rollbackRuleJson = (await rollbackRuleResp.json()) as any;
    assert.equal(rollbackRuleJson.ok, true);
    assert.equal(rollbackRuleJson.restoredFromVersion, baseVer);

    // 历史回放周期列表与指定周期回放
    const replayListResp = await fetch(`${baseUrl}/api/replay/periods`);
    assert.equal(replayListResp.status, 200);
    const replayListJson = (await replayListResp.json()) as any;
    assert.equal(replayListJson.ok, true);
    assert.ok(replayListJson.periods.length >= 1);

    const targetHistPeriod = replayListJson.periods[replayListJson.periods.length - 1].period;
    const replayDashResp = await fetch(
      `${baseUrl}/api/dashboard?period=${encodeURIComponent(targetHistPeriod)}`
    );
    assert.equal(replayDashResp.status, 200);
    const replayDashJson = (await replayDashResp.json()) as any;
    assert.equal(replayDashJson.periodLabel, targetHistPeriod);
    assert.ok(Array.isArray(replayDashJson.evaluations));
    if (replayDashJson.evaluations.length > 0) {
      assert.ok(
        Array.isArray(replayDashJson.evaluations[0].alert_reasons),
        "每个评估实体应携带 alert_reasons 告警溯源数组"
      );
    }
    console.log("   ✅ Step 9 通过！\n");

    console.log("================================================================");
    console.log("🎉 FunnelPilot v0.7–v1.0.0 端到端 HTTP 集成测试全部 100% 通过！");
    console.log("================================================================");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runHttpApiTests().catch((err) => {
  console.error("❌ v0.7 HTTP 端到端测试失败：", err);
  process.exit(1);
});
