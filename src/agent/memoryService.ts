import { getDb } from "../db/index.js";
import { isRuleValidForWeek } from "../rules/healthClassifier.js";
import type { MemoryRuleRow } from "../types.js";

export interface AddMemoryRuleInput {
  ak_id: string;
  customer_name: string;
  rule_type?: string;
  reason: string;
  valid_until: string;
  created_by?: string;
}

export interface MemoryRuleWithStatus extends MemoryRuleRow {
  status_label: "生效中" | "已过期" | "已停用";
}

/**
 * 跨会话记忆服务：负责 memory_rules 表的增、查、删及过期状态评估
 */
export class MemoryService {
  /**
   * 获取数据库中最新周次（如 2026-W10）
   */
  public getLatestWeek(): string {
    const db = getDb();
    const row = db
      .prepare("SELECT MAX(week_label) AS latest_week FROM api_usage_weekly")
      .get() as { latest_week?: string } | undefined;
    return row?.latest_week || "2026-W10";
  }

  /**
   * 获取已知客户目录（供 Router 进行自然语言实体消歧）
   */
  public listKnownCustomers(): Array<{
    ak_id: string;
    customer_name: string;
    bd_name: string;
  }> {
    const db = getDb();
    return db
      .prepare(
        `SELECT DISTINCT ak_id, customer_name, bd_name
         FROM api_usage_weekly
         ORDER BY ak_id ASC`
      )
      .all() as unknown as Array<{
      ak_id: string;
      customer_name: string;
      bd_name: string;
    }>;
  }

  /**
   * 新增一条跨周记忆规则（如同一客户已有生效同类规则，则先停用旧规则以防冲突）
   */
  public addRule(input: AddMemoryRuleInput): MemoryRuleRow {
    const db = getDb();
    const ruleType = input.rule_type || "grace_period";
    const createdBy = input.created_by || "ops_user";
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE memory_rules
       SET is_active = 0
       WHERE ak_id = ? AND rule_type = ? AND is_active = 1`
    ).run(input.ak_id, ruleType);

    const insertRes = db
      .prepare(
        `INSERT INTO memory_rules (ak_id, customer_name, rule_type, reason, valid_until, created_by, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        input.ak_id,
        input.customer_name,
        ruleType,
        input.reason,
        input.valid_until,
        createdBy,
        nowIso
      );

    const inserted = db
      .prepare("SELECT * FROM memory_rules WHERE id = ?")
      .get(Number(insertRes.lastInsertRowid)) as unknown as MemoryRuleRow;

    return inserted;
  }

  /**
   * 列出当前记忆规则（默认仅看 is_active = 1，可附带是否过期状态）
   */
  public listRules(options?: {
    includeInactive?: boolean;
    referenceWeek?: string;
  }): MemoryRuleWithStatus[] {
    const db = getDb();
    const refWeek = options?.referenceWeek || this.getLatestWeek();

    const rows = (
      options?.includeInactive
        ? db.prepare("SELECT * FROM memory_rules ORDER BY id DESC").all()
        : db
            .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
            .all()
    ) as unknown as MemoryRuleRow[];

    return rows.map((row) => {
      let statusLabel: "生效中" | "已过期" | "已停用" = "生效中";
      if (row.is_active !== 1) {
        statusLabel = "已停用";
      } else if (!isRuleValidForWeek(row.valid_until, refWeek)) {
        statusLabel = "已过期";
      }
      return {
        ...row,
        status_label: statusLabel,
      };
    });
  }

  /**
   * 根据 ID 删除（软删除/停用或物理删除）指定记忆规则
   */
  public deleteRule(id: number): boolean {
    const db = getDb();
    const res = db.prepare("DELETE FROM memory_rules WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  /**
   * 一键清理所有已过期的记忆规则
   */
  public purgeExpiredRules(referenceWeek?: string): number {
    const refWeek = referenceWeek || this.getLatestWeek();
    const rules = this.listRules({ includeInactive: false, referenceWeek: refWeek });
    let removed = 0;
    for (const r of rules) {
      if (r.status_label === "已过期") {
        if (this.deleteRule(r.id)) {
          removed++;
        }
      }
    }
    return removed;
  }
}

/**
 * 周次偏移工具：例如 addWeeksToLabel("2026-W10", 2) => "2026-W12"
 */
export function addWeeksToLabel(baseWeek: string, deltaWeeks: number): string {
  const match = baseWeek.match(/^(\d{4})-W(\d{2})$/);
  if (!match) return baseWeek;
  let year = Number(match[1]);
  let week = Number(match[2]) + deltaWeeks;
  while (week > 52) {
    week -= 52;
    year += 1;
  }
  return `${year}-W${String(week).padStart(2, "0")}`;
}
