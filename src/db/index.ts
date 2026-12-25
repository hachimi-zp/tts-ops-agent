import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

let dbInstance: DatabaseSync | null = null;

/**
 * 获取本地 SQLite 数据库连接（单例），并自动初始化与无损迁移旧版本表结构
 */
export function getDb(customPath?: string): DatabaseSync {
  if (dbInstance && !customPath) {
    return dbInstance;
  }

  const targetPath = customPath || config.dbPath;
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(targetPath);
  // 开启 WAL 模式，便于 Router 与 Worker 并发读写
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  initSchema(db);

  if (!customPath) {
    dbInstance = db;
  }
  return db;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function getColumnNames(db: DatabaseSync, tableName: string): Set<string> {
  const cols = db
    .prepare(`PRAGMA table_info(${tableName})`)
    .all() as unknown as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

/**
 * 兼容 v0.1–v0.4 旧库：自动将 `api_usage_weekly`（ak_id/chars_used/video_views 等）
 * 无损迁移至通用表 `usage_metrics_weekly`（id/name/owner/period/usage/outcome 等）
 */
function migrateLegacyUsageTable(db: DatabaseSync): void {
  if (!tableExists(db, "api_usage_weekly")) return;

  const newCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM usage_metrics_weekly")
    .get() as { cnt: number };
  if (newCountRow.cnt > 0) return;

  const oldCols = getColumnNames(db, "api_usage_weekly");
  if (!oldCols.has("ak_id") || !oldCols.has("week_label")) return;

  const submittedExpr = oldCols.has("tasks_submitted") ? "tasks_submitted" : "0";
  const failedExpr = oldCols.has("tasks_failed") ? "tasks_failed" : "0";
  const succeededExpr = oldCols.has("tasks_succeeded") ? "tasks_succeeded" : "0";
  const adoptedExpr = oldCols.has("tasks_downloaded") ? "tasks_downloaded" : "0";
  const createdExpr = oldCols.has("created_at") ? "created_at" : "datetime('now', 'localtime')";

  db.exec("BEGIN TRANSACTION;");
  try {
    db.exec(`
      INSERT OR IGNORE INTO usage_metrics_weekly (
        id, name, owner, period, usage, outcome,
        submitted, failed, succeeded, adopted, created_at
      )
      SELECT
        ak_id,
        customer_name,
        bd_name,
        week_label,
        chars_used,
        video_views,
        ${submittedExpr},
        ${failedExpr},
        ${succeededExpr},
        ${adoptedExpr},
        ${createdExpr}
      FROM api_usage_weekly;
    `);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

/**
 * 兼容旧版 `memory_rules(ak_id, customer_name)`：无损重建并回填为 `target_id / target_name`
 */
function migrateLegacyMemoryTable(db: DatabaseSync): void {
  if (!tableExists(db, "memory_rules")) return;
  const cols = getColumnNames(db, "memory_rules");
  if (cols.has("target_id") && cols.has("target_name")) return;
  if (!cols.has("ak_id")) return;

  db.exec("BEGIN TRANSACTION;");
  try {
    db.exec(`
      CREATE TABLE memory_rules_v5 (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_id TEXT NOT NULL,
        target_name TEXT NOT NULL,
        rule_type TEXT NOT NULL DEFAULT 'grace_period',
        reason TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        created_by TEXT NOT NULL DEFAULT 'ops_admin',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      );

      INSERT INTO memory_rules_v5 (
        id, target_id, target_name, rule_type, reason,
        valid_until, created_by, is_active, created_at
      )
      SELECT
        id,
        ak_id,
        customer_name,
        rule_type,
        reason,
        valid_until,
        created_by,
        is_active,
        created_at
      FROM memory_rules;

      DROP TABLE memory_rules;
      ALTER TABLE memory_rules_v5 RENAME TO memory_rules;
    `);
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }
}

/**
 * 初始化核心通用业务表：
 * 1. usage_metrics_weekly - 实体周期消耗、产出与 4 步漏斗指标（id/name/owner/period/usage/outcome/submitted/failed/succeeded/adopted）
 * 2. tasks                - 异步巡检任务队列与状态机
 * 3. memory_rules         - 跨周期业务记忆（target_id / target_name + 宽限/干预复测）
 * 4. rule_settings        - 可持久化业务分级阈值配置
 * 5. domain_settings      - 多行业场景预设与自定义术语配置
 */
export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_metrics_weekly (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      owner TEXT NOT NULL,
      segment TEXT NOT NULL DEFAULT 'Standard',
      period TEXT NOT NULL,
      usage INTEGER NOT NULL,
      outcome INTEGER NOT NULL,
      submitted INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0,
      adopted INTEGER NOT NULL DEFAULT 0,
      custom_metrics_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(id, period)
    );

    CREATE INDEX IF NOT EXISTS idx_usage_id_period
      ON usage_metrics_weekly(id, period);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      task_type TEXT NOT NULL DEFAULT 'weekly_health_audit',
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending', 'running', 'completed', 'failed')),
      result_summary TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_status
      ON tasks(status, created_at);

    CREATE TABLE IF NOT EXISTS memory_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      target_name TEXT NOT NULL,
      rule_type TEXT NOT NULL DEFAULT 'grace_period',
      reason TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'ops_admin',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS rule_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS domain_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      profile_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS import_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      join_strategy TEXT NOT NULL DEFAULT 'fact_left',
      tables_config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS segment_rule_settings (
      segment TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS chat_sessions (
      session_id TEXT PRIMARY KEY,
      history_json TEXT NOT NULL,
      pending_action_json TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS custom_metric_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS custom_alert_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning',
      rule_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS privacy_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id TEXT NOT NULL UNIQUE,
      source_type TEXT NOT NULL,
      source_names_json TEXT NOT NULL DEFAULT '[]',
      mode TEXT NOT NULL DEFAULT 'upsert',
      imported_rows INTEGER NOT NULL DEFAULT 0,
      inserted_rows INTEGER NOT NULL DEFAULT 0,
      updated_rows INTEGER NOT NULL DEFAULT 0,
      skipped_rows INTEGER NOT NULL DEFAULT 0,
      issue_count INTEGER NOT NULL DEFAULT 0,
      protected_fields_json TEXT NOT NULL DEFAULT '[]',
      reconciliation_json TEXT,
      issues_json TEXT NOT NULL DEFAULT '[]',
      rollback_snapshot_file TEXT,
      rolled_back INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_import_batches_created
      ON import_batches(created_at DESC);

    CREATE TABLE IF NOT EXISTS rule_versions (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      change_summary TEXT NOT NULL,
      changed_by TEXT NOT NULL DEFAULT 'ops_console',
      rule_thresholds_json TEXT NOT NULL,
      segment_policies_json TEXT NOT NULL,
      custom_alert_rules_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
  `);

  migrateLegacyUsageTable(db);
  migrateLegacyMemoryTable(db);

  // 平滑迁移：为已有 usage_metrics_weekly 补齐 segment 与 custom_metrics_json 列
  const usageCols = getColumnNames(db, "usage_metrics_weekly");
  if (!usageCols.has("segment")) {
    db.exec("ALTER TABLE usage_metrics_weekly ADD COLUMN segment TEXT NOT NULL DEFAULT 'Standard';");
  }
  if (!usageCols.has("custom_metrics_json")) {
    db.exec("ALTER TABLE usage_metrics_weekly ADD COLUMN custom_metrics_json TEXT NOT NULL DEFAULT '{}';");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memory_target_active
      ON memory_rules(target_id, is_active);
  `);
}
