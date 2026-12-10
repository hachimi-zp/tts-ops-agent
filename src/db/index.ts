import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

let dbInstance: DatabaseSync | null = null;

/**
 * 获取本地 SQLite 数据库连接（单例），并自动初始化/平滑迁移表结构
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

/**
 * 兼容旧版本本地数据库：自动补充 v0.2 全链路生成漏斗字段
 */
function migrateUsageColumns(db: DatabaseSync): void {
  const cols = db
    .prepare("PRAGMA table_info(api_usage_weekly)")
    .all() as unknown as Array<{ name: string }>;
  const existing = new Set(cols.map((c) => c.name));

  const funnelColumns: Array<[string, string]> = [
    ["tasks_submitted", "INTEGER NOT NULL DEFAULT 0"],
    ["tasks_failed", "INTEGER NOT NULL DEFAULT 0"],
    ["tasks_succeeded", "INTEGER NOT NULL DEFAULT 0"],
    ["tasks_downloaded", "INTEGER NOT NULL DEFAULT 0"],
  ];

  for (const [colName, colDef] of funnelColumns) {
    if (!existing.has(colName)) {
      db.exec(`ALTER TABLE api_usage_weekly ADD COLUMN ${colName} ${colDef};`);
    }
  }
}

/**
 * 初始化核心业务表：
 * 1. api_usage_weekly - 客户周期消耗、分发与生成/失败/下载漏斗数据
 * 2. tasks            - 异步巡检任务队列与状态机
 * 3. memory_rules     - 跨周期业务记忆（宽限豁免、干预复测观察与有效期）
 */
export function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_usage_weekly (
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
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(ak_id, week_label)
    );

    CREATE INDEX IF NOT EXISTS idx_usage_ak_week
      ON api_usage_weekly(ak_id, week_label);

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
      ak_id TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      rule_type TEXT NOT NULL DEFAULT 'grace_period',
      reason TEXT NOT NULL,
      valid_until TEXT NOT NULL,
      created_by TEXT NOT NULL DEFAULT 'ops_admin',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_memory_ak_active
      ON memory_rules(ak_id, is_active);

    CREATE TABLE IF NOT EXISTS rule_settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
  `);

  migrateUsageColumns(db);
}
