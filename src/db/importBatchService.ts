import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { getDb } from "./index.js";
import { exportBackupSnapshot, restoreBackupSnapshot } from "./backupService.js";
import type {
  ImportBatchRecord,
  ImportRowIssue,
  LedgerReconciliationReport,
} from "../types.js";

function getBatchSnapshotDir(): string {
  const dbPath = process.env.DB_PATH || config.dbPath;
  return path.join(path.dirname(dbPath), "backups", "batches");
}

export function generateBatchId(): string {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `batch_${stamp}_${rand}`;
}

/**
 * 在导入写库前自动留存一份轻快照，用于「导入批次一键撤回」
 */
export function savePreImportBatchSnapshot(batchId: string): string {
  const dir = getBatchSnapshotDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const fileName = `pre_${batchId}.json`;
  const filePath = path.join(dir, fileName);
  const snapshot = exportBackupSnapshot(`before_import_${batchId}`);
  fs.writeFileSync(filePath, JSON.stringify(snapshot), "utf-8");

  // 最多保留最近 15 份批次撤回快照，避免本地磁盘堆积
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length > 15) {
      for (const stale of files.slice(15)) {
        fs.unlinkSync(path.join(dir, stale.f));
      }
    }
  } catch {
    // ignore cleanup error
  }

  return fileName;
}

export interface RecordImportBatchInput {
  batchId?: string;
  sourceType: "single_csv" | "multi_table";
  sourceNames: string[];
  mode: "upsert" | "replace";
  importedRows: number;
  insertedRows: number;
  updatedRows: number;
  skippedRows: number;
  issueCount: number;
  protectedFields: string[];
  reconciliation: LedgerReconciliationReport | null;
  rowIssues: ImportRowIssue[];
  rollbackSnapshotFile?: string | null;
}

export function recordImportBatch(input: RecordImportBatchInput): ImportBatchRecord {
  const db = getDb();
  const batchId = input.batchId || generateBatchId();
  const nowIso = new Date().toISOString();

  const res = db
    .prepare(
      `INSERT INTO import_batches (
        batch_id, source_type, source_names_json, mode,
        imported_rows, inserted_rows, updated_rows, skipped_rows,
        issue_count, protected_fields_json, reconciliation_json,
        issues_json, rollback_snapshot_file, rolled_back, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .run(
      batchId,
      input.sourceType,
      JSON.stringify(input.sourceNames || []),
      input.mode,
      input.importedRows,
      input.insertedRows,
      input.updatedRows,
      input.skippedRows,
      input.issueCount,
      JSON.stringify(input.protectedFields || []),
      input.reconciliation ? JSON.stringify(input.reconciliation) : null,
      JSON.stringify((input.rowIssues || []).slice(0, 100)),
      input.rollbackSnapshotFile || null,
      nowIso
    );

  return {
    id: Number(res.lastInsertRowid),
    batchId,
    sourceType: input.sourceType,
    sourceNames: input.sourceNames || [],
    mode: input.mode,
    importedRows: input.importedRows,
    insertedRows: input.insertedRows,
    updatedRows: input.updatedRows,
    skippedRows: input.skippedRows,
    issueCount: input.issueCount,
    protectedFields: input.protectedFields || [],
    reconciliation: input.reconciliation,
    rowIssues: (input.rowIssues || []).slice(0, 100),
    rollbackSnapshotFile: input.rollbackSnapshotFile || null,
    rolledBack: false,
    createdAt: nowIso,
  };
}

function hydrateBatchRow(row: Record<string, unknown>): ImportBatchRecord {
  const safeParse = <T>(raw: unknown, fallback: T): T => {
    if (!raw || typeof raw !== "string") return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    id: Number(row.id),
    batchId: String(row.batch_id || ""),
    sourceType: row.source_type === "multi_table" ? "multi_table" : "single_csv",
    sourceNames: safeParse<string[]>(row.source_names_json, []),
    mode: row.mode === "replace" ? "replace" : "upsert",
    importedRows: Number(row.imported_rows || 0),
    insertedRows: Number(row.inserted_rows || 0),
    updatedRows: Number(row.updated_rows || 0),
    skippedRows: Number(row.skipped_rows || 0),
    issueCount: Number(row.issue_count || 0),
    protectedFields: safeParse<string[]>(row.protected_fields_json, []),
    reconciliation: safeParse<LedgerReconciliationReport | null>(row.reconciliation_json, null),
    rowIssues: safeParse<ImportRowIssue[]>(row.issues_json, []),
    rollbackSnapshotFile: row.rollback_snapshot_file ? String(row.rollback_snapshot_file) : null,
    rolledBack: Number(row.rolled_back || 0) === 1,
    createdAt: String(row.created_at || ""),
  };
}

export function listImportBatches(limit = 20): ImportBatchRecord[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM import_batches ORDER BY id DESC LIMIT ?")
    .all(Math.max(1, Math.min(limit, 100))) as unknown as Array<Record<string, unknown>>;
  return rows.map(hydrateBatchRow);
}

export function getImportBatchById(batchId: string): ImportBatchRecord | null {
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM import_batches WHERE batch_id = ?")
    .get(batchId) as Record<string, unknown> | undefined;
  return row ? hydrateBatchRow(row) : null;
}

export function rollbackImportBatch(batchId: string): {
  batch: ImportBatchRecord;
  restoredStats: ReturnType<typeof restoreBackupSnapshot>;
} {
  const batch = getImportBatchById(batchId);
  if (!batch) {
    throw new Error(`未找到导入批次：${batchId}`);
  }
  if (!batch.rollbackSnapshotFile) {
    throw new Error(`批次 ${batchId} 没有关联的撤回快照，无法自动回滚`);
  }
  const cleanName = path.basename(batch.rollbackSnapshotFile);
  const fullPath = path.join(getBatchSnapshotDir(), cleanName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`批次撤回快照文件已过期清理（${cleanName}）`);
  }

  const snapRaw = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
  const restoredStats = restoreBackupSnapshot(snapRaw);

  const db = getDb();
  db.prepare("UPDATE import_batches SET rolled_back = 1 WHERE batch_id = ?").run(batchId);

  return {
    batch: { ...batch, rolledBack: true },
    restoredStats,
  };
}
