import { getDb } from "../db/index.js";
import { getRuleThresholds, listSegmentPolicies } from "./ruleConfigService.js";
import { listCustomAlertRules } from "./customMetricsService.js";
import type {
  CustomAlertRule,
  RuleThresholds,
  RuleVersionRecord,
  SegmentRulePolicy,
} from "../types.js";

function hydrateRuleVersionRow(row: Record<string, unknown>): RuleVersionRecord {
  const safeParse = <T>(raw: unknown, fallback: T): T => {
    if (!raw || typeof raw !== "string") return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    version: Number(row.version),
    changeSummary: String(row.change_summary || ""),
    changedBy: String(row.changed_by || "ops_console"),
    ruleThresholds: safeParse<RuleThresholds>(row.rule_thresholds_json, getRuleThresholds()),
    segmentPolicies: safeParse<SegmentRulePolicy[]>(row.segment_policies_json, []),
    customAlertRules: safeParse<CustomAlertRule[]>(row.custom_alert_rules_json, []),
    createdAt: String(row.created_at || ""),
  };
}

/**
 * 捕获当前全部预警规则（全局阈值 + 客群分层策略 + 自定义无公式预警）为一个不可变版本快照
 */
export function captureRuleVersion(
  changeSummary: string,
  changedBy = "ops_console"
): RuleVersionRecord {
  const db = getDb();
  const thresholds = getRuleThresholds();
  const segmentPolicies = listSegmentPolicies();
  const customAlertRules = listCustomAlertRules();
  const nowIso = new Date().toISOString();

  const res = db
    .prepare(
      `INSERT INTO rule_versions (
        change_summary, changed_by,
        rule_thresholds_json, segment_policies_json, custom_alert_rules_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      changeSummary.trim() || "更新业务预警规则",
      changedBy,
      JSON.stringify(thresholds),
      JSON.stringify(segmentPolicies),
      JSON.stringify(customAlertRules),
      nowIso
    );

  return {
    version: Number(res.lastInsertRowid),
    changeSummary: changeSummary.trim() || "更新业务预警规则",
    changedBy,
    ruleThresholds: thresholds,
    segmentPolicies,
    customAlertRules,
    createdAt: nowIso,
  };
}

/**
 * 若版本表为空，则自动建立 v1 初始基线快照，保证用户随时可回滚到初始配置
 */
export function ensureInitialRuleVersion(): RuleVersionRecord | null {
  const db = getDb();
  const countRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM rule_versions")
    .get() as { cnt: number };
  if (countRow.cnt === 0) {
    return captureRuleVersion("初始基线规则配置", "system_init");
  }
  return null;
}

export function listRuleVersions(limit = 20): RuleVersionRecord[] {
  ensureInitialRuleVersion();
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM rule_versions ORDER BY version DESC LIMIT ?")
    .all(Math.max(1, Math.min(limit, 100))) as unknown as Array<Record<string, unknown>>;
  return rows.map(hydrateRuleVersionRow);
}

export function getRuleVersion(version: number): RuleVersionRecord | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM rule_versions WHERE version = ?")
    .get(version) as Record<string, unknown> | undefined;
  return row ? hydrateRuleVersionRow(row) : null;
}

/**
 * 事务级一键回滚全局阈值、客群分层策略和自定义预警规则至指定历史版本，并追加新审计版本号
 */
export function rollbackToRuleVersion(
  version: number,
  changedBy = "ops_console"
): { restoredFromVersion: number; newVersion: RuleVersionRecord } {
  const target = getRuleVersion(version);
  if (!target) {
    throw new Error(`未找到规则版本 v${version}`);
  }

  const db = getDb();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN TRANSACTION;");
  try {
    db.prepare(`
      INSERT INTO rule_settings (id, config_json, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        config_json = excluded.config_json,
        updated_at = excluded.updated_at
    `).run(JSON.stringify(target.ruleThresholds), nowIso);

    db.exec("DELETE FROM segment_rule_settings;");
    const insSeg = db.prepare(
      "INSERT INTO segment_rule_settings (segment, config_json, updated_at) VALUES (?, ?, ?)"
    );
    for (const seg of target.segmentPolicies) {
      insSeg.run(seg.segment, JSON.stringify(seg.thresholds), seg.updatedAt || nowIso);
    }

    db.exec("DELETE FROM custom_alert_rules;");
    const insAlert = db.prepare(
      "INSERT INTO custom_alert_rules (name, severity, rule_json, is_active, created_at) VALUES (?, ?, ?, ?, ?)"
    );
    for (const rule of target.customAlertRules) {
      insAlert.run(
        rule.name,
        rule.severity || "warning",
        JSON.stringify({ conditions: rule.conditions, actionNote: rule.actionNote }),
        rule.isActive ? 1 : 0,
        rule.createdAt || nowIso
      );
    }

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const newVersion = captureRuleVersion(`回滚恢复至历史规则版本 v${version}`, changedBy);
  return { restoredFromVersion: version, newVersion };
}
