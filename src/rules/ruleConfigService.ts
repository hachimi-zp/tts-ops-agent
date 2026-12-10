import { getDb } from "../db/index.js";
import type { RuleThresholds } from "../types.js";

export const DEFAULT_RULE_THRESHOLDS: Readonly<RuleThresholds> = Object.freeze({
  highBurnCharsThreshold: 300_000,
  lowViewThreshold: 1_000,
  shutdownConsecutiveWeeks: 2,
  minSubmittedForFailureRate: 10,
  highFailureRatePct: 25,
  minSucceededForDownloadRate: 10,
  lowDownloadRatePct: 25,
  healthyCharsThreshold: 200_000,
  healthyViewsThreshold: 50_000,
  potentialMaxCharsThreshold: 100_000,
  potentialViewsThreshold: 50_000,
});

function clampNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = true
): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(1));
}

export function sanitizeRuleThresholds(
  partial: Partial<RuleThresholds> | null | undefined,
  base: RuleThresholds = { ...DEFAULT_RULE_THRESHOLDS }
): RuleThresholds {
  const input = partial || {};
  return {
    highBurnCharsThreshold: clampNumber(
      input.highBurnCharsThreshold,
      base.highBurnCharsThreshold,
      1_000,
      100_000_000
    ),
    lowViewThreshold: clampNumber(
      input.lowViewThreshold,
      base.lowViewThreshold,
      0,
      10_000_000
    ),
    shutdownConsecutiveWeeks: clampNumber(
      input.shutdownConsecutiveWeeks,
      base.shutdownConsecutiveWeeks,
      1,
      12
    ),
    minSubmittedForFailureRate: clampNumber(
      input.minSubmittedForFailureRate,
      base.minSubmittedForFailureRate,
      1,
      100_000
    ),
    highFailureRatePct: clampNumber(
      input.highFailureRatePct,
      base.highFailureRatePct,
      1,
      100,
      false
    ),
    minSucceededForDownloadRate: clampNumber(
      input.minSucceededForDownloadRate,
      base.minSucceededForDownloadRate,
      1,
      100_000
    ),
    lowDownloadRatePct: clampNumber(
      input.lowDownloadRatePct,
      base.lowDownloadRatePct,
      1,
      100,
      false
    ),
    healthyCharsThreshold: clampNumber(
      input.healthyCharsThreshold,
      base.healthyCharsThreshold,
      1_000,
      100_000_000
    ),
    healthyViewsThreshold: clampNumber(
      input.healthyViewsThreshold,
      base.healthyViewsThreshold,
      1_000,
      100_000_000
    ),
    potentialMaxCharsThreshold: clampNumber(
      input.potentialMaxCharsThreshold,
      base.potentialMaxCharsThreshold,
      1_000,
      100_000_000
    ),
    potentialViewsThreshold: clampNumber(
      input.potentialViewsThreshold,
      base.potentialViewsThreshold,
      1_000,
      100_000_000
    ),
  };
}

/**
 * 读取当前持久化在 SQLite `rule_settings` 中的业务分级阈值（未配置时返回默认值）
 */
export function getRuleThresholds(): RuleThresholds {
  const db = getDb();
  const row = db
    .prepare("SELECT config_json FROM rule_settings WHERE id = 1")
    .get() as { config_json?: string } | undefined;

  if (!row?.config_json) {
    return { ...DEFAULT_RULE_THRESHOLDS };
  }

  try {
    const parsed = JSON.parse(row.config_json) as Partial<RuleThresholds>;
    return sanitizeRuleThresholds(parsed, { ...DEFAULT_RULE_THRESHOLDS });
  } catch {
    return { ...DEFAULT_RULE_THRESHOLDS };
  }
}

/**
 * 增量更新并持久化业务分级阈值
 */
export function updateRuleThresholds(partial: Partial<RuleThresholds>): RuleThresholds {
  const current = getRuleThresholds();
  const next = sanitizeRuleThresholds(partial, current);
  const db = getDb();
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO rule_settings (id, config_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      config_json = excluded.config_json,
      updated_at = excluded.updated_at
  `).run(JSON.stringify(next), nowIso);

  return next;
}

/**
 * 重置业务分级阈值为系统默认配置
 */
export function resetRuleThresholds(): RuleThresholds {
  const db = getDb();
  db.prepare("DELETE FROM rule_settings WHERE id = 1").run();
  return { ...DEFAULT_RULE_THRESHOLDS };
}
