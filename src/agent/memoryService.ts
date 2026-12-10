import { getDb } from "../db/index.js";
import { isRuleValidForWeek } from "../rules/healthClassifier.js";
import { addIsoWeeks } from "../rules/weekUtils.js";
import type { MemoryRuleRow } from "../types.js";

export interface AddMemoryRuleInput {
  target_id: string;
  target_name: string;
  rule_type?: string;
  reason: string;
  valid_until: string;
  created_by?: string;
}

export interface MemoryRuleWithStatus extends MemoryRuleRow {
  status_label: "生效中" | "已过期" | "已停用";
}

export interface KnownEntity {
  id: string;
  name: string;
  owner: string;
}

/**
 * 跨会话记忆服务：负责 memory_rules 表的增、查、删及过期状态评估
 */
export class MemoryService {
  /**
   * 获取数据库中最新周期（如 2026-W10）
   */
  public getLatestPeriod(): string {
    const db = getDb();
    const row = db
      .prepare("SELECT MAX(period) AS latest_period FROM usage_metrics_weekly")
      .get() as { latest_period?: string } | undefined;
    return row?.latest_period || "2026-W10";
  }

  public getLatestWeek(): string {
    return this.getLatestPeriod();
  }

  /**
   * 获取已知业务主体目录（供 Router 进行任意格式 ID / 名称的实体消歧）
   */
  public listKnownEntities(): KnownEntity[] {
    const db = getDb();
    return db
      .prepare(
        `SELECT DISTINCT id, name, owner
         FROM usage_metrics_weekly
         ORDER BY id ASC`
      )
      .all() as unknown as KnownEntity[];
  }

  public listKnownCustomers(): KnownEntity[] {
    return this.listKnownEntities();
  }

  /**
   * 新增一条跨周期记忆规则（如同一主体已有生效同类规则，则先停用旧规则以防冲突）
   */
  public addRule(input: AddMemoryRuleInput): MemoryRuleRow {
    const db = getDb();
    const ruleType = input.rule_type || "grace_period";
    const createdBy = input.created_by || "ops_user";
    const nowIso = new Date().toISOString();

    db.prepare(
      `UPDATE memory_rules
       SET is_active = 0
       WHERE target_id = ? AND rule_type = ? AND is_active = 1`
    ).run(input.target_id, ruleType);

    const insertRes = db
      .prepare(
        `INSERT INTO memory_rules (target_id, target_name, rule_type, reason, valid_until, created_by, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        input.target_id,
        input.target_name,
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
    referencePeriod?: string;
    referenceWeek?: string;
  }): MemoryRuleWithStatus[] {
    const db = getDb();
    const refPeriod = options?.referencePeriod || options?.referenceWeek || this.getLatestPeriod();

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
      } else if (!isRuleValidForWeek(row.valid_until, refPeriod)) {
        statusLabel = "已过期";
      }
      return {
        ...row,
        status_label: statusLabel,
      };
    });
  }

  /**
   * 根据规则 ID 删除指定记忆规则
   */
  public deleteRule(id: number): boolean {
    const db = getDb();
    const res = db.prepare("DELETE FROM memory_rules WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  /**
   * 一键清理所有已过期的记忆规则
   */
  public purgeExpiredRules(referencePeriod?: string): number {
    const refPeriod = referencePeriod || this.getLatestPeriod();
    const rules = this.listRules({ includeInactive: false, referencePeriod: refPeriod });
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
 * 周期偏移工具：基于标准 ISO-8601 周日历（兼容 52/53 周跨年），例如 addWeeksToLabel("2026-W10", 2) => "2026-W12"
 */
export function addWeeksToLabel(baseWeek: string, deltaWeeks: number): string {
  return addIsoWeeks(baseWeek, deltaWeeks);
}
