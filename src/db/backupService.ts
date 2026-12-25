import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { getDb } from "./index.js";

export interface BackupSnapshot {
  format: "ai-ops-agent-backup";
  version: 1;
  exportedAt: string;
  reason?: string;
  stats: {
    usageRows: number;
    memoryRules: number;
    importTemplates: number;
    customAlertRules: number;
    segmentPolicies: number;
  };
  data: {
    usage_metrics_weekly: Array<Record<string, unknown>>;
    memory_rules: Array<Record<string, unknown>>;
    rule_settings: Array<Record<string, unknown>>;
    segment_rule_settings: Array<Record<string, unknown>>;
    domain_settings: Array<Record<string, unknown>>;
    import_templates: Array<Record<string, unknown>>;
    custom_metric_settings: Array<Record<string, unknown>>;
    custom_alert_rules: Array<Record<string, unknown>>;
    privacy_settings: Array<Record<string, unknown>>;
  };
}

export interface LocalBackupFileInfo {
  fileName: string;
  sizeBytes: number;
  updatedAt: string;
}

function getBackupDir(): string {
  const dbPath = process.env.DB_PATH || config.dbPath;
  return path.join(path.dirname(dbPath), "backups");
}

/**
 * 原子导出当前 SQLite 全部核心业务数据与配置（含指标明细、业务记忆、阈值、场景、模板、自定义规则与隐私设置）
 */
export function exportBackupSnapshot(reason?: string): BackupSnapshot {
  const db = getDb();

  const usage_metrics_weekly = db
    .prepare(
      `SELECT id, name, owner, segment, period, usage, outcome,
              submitted, failed, succeeded, adopted, custom_metrics_json, created_at
       FROM usage_metrics_weekly ORDER BY id ASC, period ASC`
    )
    .all() as unknown as Array<Record<string, unknown>>;
  const memory_rules = db
    .prepare(
      `SELECT target_id, target_name, rule_type, reason, valid_until, created_by, is_active, created_at
       FROM memory_rules ORDER BY id ASC`
    )
    .all() as unknown as Array<Record<string, unknown>>;
  const rule_settings = db
    .prepare("SELECT id, config_json, updated_at FROM rule_settings")
    .all() as unknown as Array<Record<string, unknown>>;
  const segment_rule_settings = db
    .prepare("SELECT segment, config_json, updated_at FROM segment_rule_settings")
    .all() as unknown as Array<Record<string, unknown>>;
  const domain_settings = db
    .prepare("SELECT id, profile_json, updated_at FROM domain_settings")
    .all() as unknown as Array<Record<string, unknown>>;
  const import_templates = db
    .prepare("SELECT name, join_strategy, tables_config_json, updated_at FROM import_templates")
    .all() as unknown as Array<Record<string, unknown>>;
  const custom_metric_settings = db
    .prepare("SELECT id, config_json, updated_at FROM custom_metric_settings")
    .all() as unknown as Array<Record<string, unknown>>;
  const custom_alert_rules = db
    .prepare("SELECT name, severity, rule_json, is_active, created_at FROM custom_alert_rules ORDER BY id ASC")
    .all() as unknown as Array<Record<string, unknown>>;
  const privacy_settings = db
    .prepare("SELECT id, config_json, updated_at FROM privacy_settings")
    .all() as unknown as Array<Record<string, unknown>>;

  return {
    format: "ai-ops-agent-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    ...(reason ? { reason } : {}),
    stats: {
      usageRows: usage_metrics_weekly.length,
      memoryRules: memory_rules.length,
      importTemplates: import_templates.length,
      customAlertRules: custom_alert_rules.length,
      segmentPolicies: segment_rule_settings.length,
    },
    data: {
      usage_metrics_weekly,
      memory_rules,
      rule_settings,
      segment_rule_settings,
      domain_settings,
      import_templates,
      custom_metric_settings,
      custom_alert_rules,
      privacy_settings,
    },
  };
}

/**
 * 事务级原子恢复备份文件（失败自动回滚，绝不损坏现有库）
 */
export function restoreBackupSnapshot(raw: unknown): BackupSnapshot["stats"] {
  if (!raw || typeof raw !== "object") {
    throw new Error("备份文件内容无效：不是合法 JSON 对象");
  }
  const snap = raw as Partial<BackupSnapshot>;
  if (snap.format !== "ai-ops-agent-backup" || !snap.data || typeof snap.data !== "object") {
    throw new Error("备份文件格式不匹配，请确认选择的是本助手导出的 .json 备份文件");
  }

  const d = snap.data;
  const usageRows = Array.isArray(d.usage_metrics_weekly) ? d.usage_metrics_weekly : [];
  const memoryRules = Array.isArray(d.memory_rules) ? d.memory_rules : [];
  const ruleSettings = Array.isArray(d.rule_settings) ? d.rule_settings : [];
  const segSettings = Array.isArray(d.segment_rule_settings) ? d.segment_rule_settings : [];
  const domainSettings = Array.isArray(d.domain_settings) ? d.domain_settings : [];
  const templates = Array.isArray(d.import_templates) ? d.import_templates : [];
  const customMetricSettings = Array.isArray(d.custom_metric_settings) ? d.custom_metric_settings : [];
  const customAlertRules = Array.isArray(d.custom_alert_rules) ? d.custom_alert_rules : [];
  const privacySettings = Array.isArray(d.privacy_settings) ? d.privacy_settings : [];

  const db = getDb();
  const nowIso = new Date().toISOString();

  db.exec("BEGIN TRANSACTION;");
  try {
    db.exec("DELETE FROM usage_metrics_weekly;");
    db.exec("DELETE FROM memory_rules;");
    db.exec("DELETE FROM rule_settings;");
    db.exec("DELETE FROM segment_rule_settings;");
    db.exec("DELETE FROM domain_settings;");
    db.exec("DELETE FROM import_templates;");
    db.exec("DELETE FROM custom_metric_settings;");
    db.exec("DELETE FROM custom_alert_rules;");
    db.exec("DELETE FROM privacy_settings;");
    db.exec("DELETE FROM chat_sessions;");

    const insUsage = db.prepare(`
      INSERT INTO usage_metrics_weekly (
        id, name, owner, segment, period, usage, outcome,
        submitted, failed, succeeded, adopted, custom_metrics_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of usageRows) {
      insUsage.run(
        String(r.id || ""),
        String(r.name || r.id || ""),
        String(r.owner || "未分配"),
        String(r.segment || "Standard"),
        String(r.period || ""),
        Number(r.usage || 0),
        Number(r.outcome || 0),
        Number(r.submitted || 0),
        Number(r.failed || 0),
        Number(r.succeeded || 0),
        Number(r.adopted || 0),
        String(r.custom_metrics_json || "{}"),
        String(r.created_at || nowIso)
      );
    }

    const insMem = db.prepare(`
      INSERT INTO memory_rules (
        target_id, target_name, rule_type, reason, valid_until, created_by, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const r of memoryRules) {
      insMem.run(
        String(r.target_id || ""),
        String(r.target_name || ""),
        String(r.rule_type || "grace_period"),
        String(r.reason || ""),
        String(r.valid_until || ""),
        String(r.created_by || "backup_restore"),
        r.is_active === 0 ? 0 : 1,
        String(r.created_at || nowIso)
      );
    }

    const insRule = db.prepare(
      "INSERT INTO rule_settings (id, config_json, updated_at) VALUES (1, ?, ?)"
    );
    if (ruleSettings[0]?.config_json) {
      insRule.run(String(ruleSettings[0].config_json), String(ruleSettings[0].updated_at || nowIso));
    }

    const insSeg = db.prepare(
      "INSERT INTO segment_rule_settings (segment, config_json, updated_at) VALUES (?, ?, ?)"
    );
    for (const r of segSettings) {
      if (!r.segment || !r.config_json) continue;
      insSeg.run(String(r.segment), String(r.config_json), String(r.updated_at || nowIso));
    }

    const insDom = db.prepare(
      "INSERT INTO domain_settings (id, profile_json, updated_at) VALUES (1, ?, ?)"
    );
    if (domainSettings[0]?.profile_json) {
      insDom.run(
        String(domainSettings[0].profile_json),
        String(domainSettings[0].updated_at || nowIso)
      );
    }

    const insTpl = db.prepare(
      "INSERT INTO import_templates (name, join_strategy, tables_config_json, updated_at) VALUES (?, ?, ?, ?)"
    );
    for (const r of templates) {
      if (!r.name || !r.tables_config_json) continue;
      insTpl.run(
        String(r.name),
        String(r.join_strategy || "fact_left"),
        String(r.tables_config_json),
        String(r.updated_at || nowIso)
      );
    }

    const insCm = db.prepare(
      "INSERT INTO custom_metric_settings (id, config_json, updated_at) VALUES (1, ?, ?)"
    );
    if (customMetricSettings[0]?.config_json) {
      insCm.run(
        String(customMetricSettings[0].config_json),
        String(customMetricSettings[0].updated_at || nowIso)
      );
    }

    const insAlert = db.prepare(
      "INSERT INTO custom_alert_rules (name, severity, rule_json, is_active, created_at) VALUES (?, ?, ?, ?, ?)"
    );
    for (const r of customAlertRules) {
      if (!r.name || !r.rule_json) continue;
      insAlert.run(
        String(r.name),
        String(r.severity || "warning"),
        String(r.rule_json),
        r.is_active === 0 ? 0 : 1,
        String(r.created_at || nowIso)
      );
    }

    const insPrivacy = db.prepare(
      "INSERT INTO privacy_settings (id, config_json, updated_at) VALUES (1, ?, ?)"
    );
    if (privacySettings[0]?.config_json) {
      insPrivacy.run(
        String(privacySettings[0].config_json),
        String(privacySettings[0].updated_at || nowIso)
      );
    }

    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  return {
    usageRows: usageRows.length,
    memoryRules: memoryRules.length,
    importTemplates: templates.length,
    customAlertRules: customAlertRules.length,
    segmentPolicies: segSettings.length,
  };
}

/**
 * 在本地 data/backups/ 下自动保存一份安全快照（最多保留最近 5 份自动快照）
 */
export function createLocalAutoBackup(reason = "manual"): LocalBackupFileInfo {
  const dir = getBackupDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "auto";
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T.Z]/g, "").slice(0, 17);
  const fileName = `auto_${safeReason}_${stamp}.json`;
  const filePath = path.join(dir, fileName);

  const snapshot = exportBackupSnapshot(reason);
  const content = JSON.stringify(snapshot, null, 2);
  fs.writeFileSync(filePath, content, "utf-8");

  // 仅保留最新 5 份自动快照，防止本地磁盘堆积
  const files = listLocalAutoBackups();
  if (files.length > 5) {
    for (const stale of files.slice(5)) {
      try {
        fs.unlinkSync(path.join(dir, stale.fileName));
      } catch {
        // ignore cleanup error
      }
    }
  }

  return {
    fileName,
    sizeBytes: Buffer.byteLength(content, "utf-8"),
    updatedAt: snapshot.exportedAt,
  };
}

export function listLocalAutoBackups(): LocalBackupFileInfo[] {
  const dir = getBackupDir();
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.includes(".."))
    .map((fileName) => {
      const st = fs.statSync(path.join(dir, fileName));
      return {
        fileName,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return entries;
}

export function restoreLocalAutoBackup(fileName: string): BackupSnapshot["stats"] {
  const cleanName = path.basename(String(fileName || "").trim());
  if (!cleanName || !cleanName.endsWith(".json")) {
    throw new Error("无效的本地快照文件名");
  }
  const fullPath = path.join(getBackupDir(), cleanName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`未找到本地快照文件：${cleanName}`);
  }
  const raw = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
  return restoreBackupSnapshot(raw);
}
