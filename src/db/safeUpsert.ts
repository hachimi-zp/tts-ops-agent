import { getDb } from "./index.js";
import type { CanonicalField } from "./csvImporter.js";

export interface UpsertableUsageRow {
  id: string;
  name: string;
  owner: string;
  segment: string;
  period: string;
  usage: number;
  outcome: number;
  submitted: number;
  failed: number;
  succeeded: number;
  adopted: number;
  customMetrics: Record<string, number>;
}

export interface SafeUpsertStats {
  insertedRows: number;
  updatedRows: number;
  protectedFields: string[];
}

const FIELD_DISPLAY_LABELS: Record<CanonicalField, string> = {
  id: "主体ID",
  name: "主体名称",
  owner: "负责人",
  segment: "客群分层",
  period: "统计周期",
  usage: "消耗量(usage)",
  outcome: "有效产出(outcome)",
  submitted: "发起数(submitted)",
  failed: "失败数(failed)",
  succeeded: "成功数(succeeded)",
  adopted: "采纳/下载数(adopted)",
};

const PROTECTABLE_FIELDS: CanonicalField[] = [
  "name",
  "owner",
  "segment",
  "usage",
  "outcome",
  "submitted",
  "failed",
  "succeeded",
  "adopted",
];

/**
 * 增量更新保护写库引擎：
 * - replace 模式：事务清空后全量写入；
 * - upsert 模式：按 (id, period) 检查原记录；本次导入文件未包含的字段自动保留原值，绝不覆盖归零或把负责人刷回“未分配”；
 *   自定义指标做键级合并（merge），保留旧指标不丢失。
 */
export function safeUpsertUsageRows(
  rows: UpsertableUsageRow[],
  presentFields: Set<CanonicalField>,
  mode: "upsert" | "replace"
): SafeUpsertStats {
  const db = getDb();

  const insertStmt = db.prepare(`
    INSERT INTO usage_metrics_weekly (
      id, name, owner, segment, period,
      usage, outcome,
      submitted, failed, succeeded, adopted, custom_metrics_json
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  if (mode === "replace") {
    db.exec("BEGIN TRANSACTION;");
    try {
      db.exec("DELETE FROM usage_metrics_weekly;");
      for (const r of rows) {
        insertStmt.run(
          r.id,
          r.name,
          r.owner,
          r.segment,
          r.period,
          r.usage,
          r.outcome,
          r.submitted,
          r.failed,
          r.succeeded,
          r.adopted,
          JSON.stringify(r.customMetrics || {})
        );
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
    return {
      insertedRows: rows.length,
      updatedRows: 0,
      protectedFields: [],
    };
  }

  // upsert 模式：字段级增量保护
  const selectExistingStmt = db.prepare(`
    SELECT id, name, owner, segment, usage, outcome,
           submitted, failed, succeeded, adopted, custom_metrics_json
    FROM usage_metrics_weekly
    WHERE id = ? AND period = ?
  `);

  const updateStmt = db.prepare(`
    UPDATE usage_metrics_weekly
    SET name = ?,
        owner = ?,
        segment = ?,
        usage = ?,
        outcome = ?,
        submitted = ?,
        failed = ?,
        succeeded = ?,
        adopted = ?,
        custom_metrics_json = ?
    WHERE id = ? AND period = ?
  `);

  let insertedRows = 0;
  let updatedRows = 0;
  const protectedFieldSet = new Set<string>();

  db.exec("BEGIN TRANSACTION;");
  try {
    for (const r of rows) {
      const existing = selectExistingStmt.get(r.id, r.period) as
        | {
            id: string;
            name: string;
            owner: string;
            segment: string;
            usage: number;
            outcome: number;
            submitted: number;
            failed: number;
            succeeded: number;
            adopted: number;
            custom_metrics_json: string;
          }
        | undefined;

      if (!existing) {
        insertStmt.run(
          r.id,
          r.name,
          r.owner,
          r.segment,
          r.period,
          r.usage,
          r.outcome,
          r.submitted,
          r.failed,
          r.succeeded,
          r.adopted,
          JSON.stringify(r.customMetrics || {})
        );
        insertedRows++;
        continue;
      }

      // 已有记录：仅覆盖本次文件明确提供且有效的字段，其余原值受保护！
      const nextName =
        presentFields.has("name") && r.name && (r.name !== r.id || existing.name === existing.id)
          ? r.name
          : existing.name;
      if (!presentFields.has("name") && existing.name && existing.name !== existing.id) {
        protectedFieldSet.add(FIELD_DISPLAY_LABELS.name);
      }

      const nextOwner =
        presentFields.has("owner") && r.owner && r.owner !== "未分配"
          ? r.owner
          : existing.owner;
      if (
        (!presentFields.has("owner") || r.owner === "未分配") &&
        existing.owner &&
        existing.owner !== "未分配"
      ) {
        protectedFieldSet.add(FIELD_DISPLAY_LABELS.owner);
      }

      const nextSegment =
        presentFields.has("segment") && r.segment
          ? r.segment
          : existing.segment || "Standard";
      if (!presentFields.has("segment") && existing.segment && existing.segment !== "Standard") {
        protectedFieldSet.add(FIELD_DISPLAY_LABELS.segment);
      }

      const nextUsage = presentFields.has("usage") ? r.usage : existing.usage;
      const nextOutcome = presentFields.has("outcome") ? r.outcome : existing.outcome;
      const nextSubmitted = presentFields.has("submitted") ? r.submitted : existing.submitted;
      const nextFailed = presentFields.has("failed") ? r.failed : existing.failed;
      const nextSucceeded = presentFields.has("succeeded") ? r.succeeded : existing.succeeded;
      const nextAdopted = presentFields.has("adopted") ? r.adopted : existing.adopted;

      for (const f of PROTECTABLE_FIELDS) {
        if (f === "name" || f === "owner" || f === "segment") continue;
        if (!presentFields.has(f)) {
          protectedFieldSet.add(FIELD_DISPLAY_LABELS[f]);
        }
      }

      // 自定义指标键级合并，避免新表覆盖清空旧自定义指标
      let existingCustom: Record<string, number> = {};
      try {
        existingCustom = existing.custom_metrics_json
          ? (JSON.parse(existing.custom_metrics_json) as Record<string, number>)
          : {};
      } catch {
        existingCustom = {};
      }
      const mergedCustom = { ...existingCustom, ...(r.customMetrics || {}) };

      updateStmt.run(
        nextName,
        nextOwner,
        nextSegment,
        nextUsage,
        nextOutcome,
        nextSubmitted,
        nextFailed,
        nextSucceeded,
        nextAdopted,
        JSON.stringify(mergedCustom),
        r.id,
        r.period
      );
      updatedRows++;
    }
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  return {
    insertedRows,
    updatedRows,
    protectedFields: Array.from(protectedFieldSet),
  };
}
