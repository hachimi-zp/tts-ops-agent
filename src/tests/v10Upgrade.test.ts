import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function runV10UpgradeTests(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "funnelpilot-v10-"));
  const tempDbPath = path.join(tempDir, "v10_test.db");
  process.env.DB_PATH = tempDbPath;

  console.log("================================================================");
  console.log("🚀 开始运行 FunnelPilot v1.0.0 P1 专项测试（告警溯源 / 规则版本 / 历史回放）");
  console.log("================================================================\n");

  try {
    const { getDb } = await import("../db/index.js");
    const { seedDatabase } = await import("../db/seed.js");
    const { evaluateEntities } = await import("../rules/healthClassifier.js");
    const {
      getRuleThresholds,
      listSegmentPolicies,
      updateRuleThresholds,
      upsertSegmentPolicy,
    } = await import("../rules/ruleConfigService.js");
    const {
      createCustomAlertRule,
      listCustomAlertRules,
    } = await import("../rules/customMetricsService.js");
    const {
      captureRuleVersion,
      ensureInitialRuleVersion,
      listRuleVersions,
      rollbackToRuleVersion,
    } = await import("../rules/ruleVersionService.js");

    seedDatabase(true);
    const db = getDb();

    // ------------------------------------------------------------------
    // V1-1: 告警原因追溯（Alert Provenance & Explainability）
    // ------------------------------------------------------------------
    console.log("▶️  [V1-1] 验证告警原因追溯（静态阈值、客群分层来源、自定义预警、记忆豁免全溯源）...");
    upsertSegmentPolicy("KA", { highFailureRatePct: 20 });
    createCustomAlertRule({
      name: "高耗监控",
      conditions: [{ metricKey: "usage", operator: ">", value: 100000 }],
      actionNote: "核查大额调用",
    });

    const usageRows = db.prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC").all() as any[];
    const memRows = db.prepare("SELECT * FROM memory_rules WHERE is_active = 1").all() as any[];
    const evalLatest = evaluateEntities(
      usageRows,
      memRows,
      undefined,
      getRuleThresholds(),
      undefined,
      listSegmentPolicies(),
      listCustomAlertRules().filter((r) => r.isActive)
    );

    const shutdownEntity = evalLatest.evaluations.find((e) => e.effective_tier === "建议关停");
    assert.ok(shutdownEntity, "演示集应存在建议关停客户");
    assert.ok(
      shutdownEntity.alert_reasons?.some((r) => r.kind === "high_burn" && r.explanation.includes("连续")),
      "建议关停客户必须产出 high_burn 告警溯源明细"
    );

    const graceEntity = evalLatest.evaluations.find((e) => e.effective_tier === "宽限期观察");
    assert.ok(graceEntity, "演示集应存在宽限期观察客户");
    assert.ok(
      graceEntity.alert_reasons?.some((r) => r.kind === "memory_override"),
      "宽限期客户必须产出 memory_override 豁免溯源明细"
    );

    const highFailEntity = evalLatest.evaluations.find((e) => e.effective_tier === "高失败预警");
    assert.ok(highFailEntity, "演示集应存在高失败预警客户");
    assert.ok(
      highFailEntity.alert_reasons?.some(
        (r) => r.kind === "high_failure" && r.actualValue.includes("%") && r.thresholdValue.includes("%")
      ),
      "高失败预警客户必须产出带实际值与红线值的 high_failure 溯源"
    );

    const customHitEntity = evalLatest.evaluations.find((e) => e.custom_alert_hits.length > 0);
    assert.ok(customHitEntity, "应存在命中自定义预警规则的客户");
    assert.ok(
      customHitEntity.alert_reasons?.some((r) => r.kind === "custom_rule"),
      "命中自定义预警时必须产出 custom_rule 溯源"
    );
    console.log("   ✅ V1-1 通过！\n");

    // ------------------------------------------------------------------
    // V1-2: 规则版本管理与一键回滚
    // ------------------------------------------------------------------
    console.log("▶️  [V1-2] 验证规则版本存档（含全局阈值+分层策略+自定义预警）与一键回滚...");
    ensureInitialRuleVersion();
    const v1List = listRuleVersions(20);
    assert.equal(v1List.length, 1, "首次初始化应生成 v1 基线版本");
    const v1 = v1List[0];
    assert.equal(v1.version, 1);
    assert.equal(v1.ruleThresholds.highFailureRatePct, 25);

    // 修改全局阈值 -> 存档 v2
    updateRuleThresholds({ highFailureRatePct: 40, lowAdoptionRatePct: 15 });
    const v2 = captureRuleVersion("收紧测试：调高失败红线至 40%");
    assert.equal(v2.version, 2);
    assert.equal(getRuleThresholds().highFailureRatePct, 40);

    // 再修改一次 -> 存档 v3
    updateRuleThresholds({ highFailureRatePct: 55 });
    const v3 = captureRuleVersion("二次调整：失败红线 55%");
    assert.equal(v3.version, 3);
    assert.equal(getRuleThresholds().highFailureRatePct, 55);

    // 一键回滚至 v1，验证所有规则恢复且追加审计版本 v4
    const rolled = rollbackToRuleVersion(1);
    assert.equal(rolled.restoredFromVersion, 1);
    assert.equal(rolled.newVersion.version, 4);
    assert.equal(getRuleThresholds().highFailureRatePct, 25, "回滚至 v1 后全局失败率阈值应恢复为 25%");
    assert.equal(getRuleThresholds().lowAdoptionRatePct, 25, "回滚至 v1 后采纳率阈值应恢复为 25%");
    assert.equal(listSegmentPolicies().length, 1, "回滚至 v1 后 KA 分层策略应保持一致");
    assert.equal(listCustomAlertRules().length, 1, "回滚至 v1 后自定义预警规则应保持一致");
    console.log("   ✅ V1-2 通过！\n");

    // ------------------------------------------------------------------
    // V1-3: 历史周期数据回放（时间切片幂等，绝不泄漏未来周次数据）
    // ------------------------------------------------------------------
    console.log("▶️  [V1-3] 验证历史周期回放（时间切片隔离未来周次，历史分级精准还原）...");
    const allPeriods = Array.from(new Set(usageRows.map((r) => r.period))).sort();
    assert.ok(allPeriods.length >= 2, "演示集应至少包含 2 个历史周期");
    const earlierPeriod = allPeriods[0];
    const latestPeriod = allPeriods[allPeriods.length - 1];
    assert.notEqual(earlierPeriod, latestPeriod);

    const replayEarlier = evaluateEntities(usageRows, memRows, earlierPeriod);
    assert.equal(replayEarlier.periodLabel, earlierPeriod);
    assert.ok(replayEarlier.evaluations.length > 0, "历史周期回放应返回当期在册主体");
    for (const ev of replayEarlier.evaluations) {
      assert.equal(ev.latest_period, earlierPeriod, "回放历史周期时主体最新周期不得超过目标周");
      assert.ok(
        ev.history.every((h) => h.period <= earlierPeriod),
        "回放历史周期时主体历史明细不得泄漏未来周次"
      );
    }
    console.log(`   ✅ V1-3 通过（已精准回放历史周期 ${earlierPeriod}，严格隔离未来周期 ${latestPeriod}）！\n`);

    console.log("================================================================");
    console.log("🎉 FunnelPilot v1.0.0 P1 全部 3 项专项测试 100% 通过！");
    console.log("================================================================");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runV10UpgradeTests().catch((err) => {
  console.error("❌ FunnelPilot v1.0.0 测试失败：", err);
  process.exit(1);
});
