import { getDb } from "../db/index.js";
import type { RuleThresholds } from "../types.js";

export const DEFAULT_RULE_THRESHOLDS: Readonly<RuleThresholds> = Object.freeze({
  highBurnUsageThreshold: 300_000,
  lowOutcomeThreshold: 1_000,
  shutdownConsecutivePeriods: 2,
  minSubmittedForFailureRate: 10,
  highFailureRatePct: 25,
  minSucceededForAdoptionRate: 10,
  lowAdoptionRatePct: 25,
  healthyUsageThreshold: 200_000,
  healthyOutcomeThreshold: 50_000,
  potentialMaxUsageThreshold: 100_000,
  potentialOutcomeThreshold: 50_000,
});

function clampNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = true
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.min(max, Math.max(min, num));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(1));
}

type LegacyRuleThresholdInput = Partial<RuleThresholds> & {
  highBurnCharsThreshold?: number;
  lowViewThreshold?: number;
  shutdownConsecutiveWeeks?: number;
  minSucceededForDownloadRate?: number;
  lowDownloadRatePct?: number;
  healthyCharsThreshold?: number;
  healthyViewsThreshold?: number;
  potentialMaxCharsThreshold?: number;
  potentialViewsThreshold?: number;
};

export function sanitizeRuleThresholds(
  partial: LegacyRuleThresholdInput | null | undefined,
  base: RuleThresholds = { ...DEFAULT_RULE_THRESHOLDS }
): RuleThresholds {
  const input = partial || {};
  return {
    highBurnUsageThreshold: clampNumber(
      input.highBurnUsageThreshold ?? input.highBurnCharsThreshold,
      base.highBurnUsageThreshold,
      1_000,
      100_000_000
    ),
    lowOutcomeThreshold: clampNumber(
      input.lowOutcomeThreshold ?? input.lowViewThreshold,
      base.lowOutcomeThreshold,
      0,
      10_000_000
    ),
    shutdownConsecutivePeriods: clampNumber(
      input.shutdownConsecutivePeriods ?? input.shutdownConsecutiveWeeks,
      base.shutdownConsecutivePeriods,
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
    minSucceededForAdoptionRate: clampNumber(
      input.minSucceededForAdoptionRate ?? input.minSucceededForDownloadRate,
      base.minSucceededForAdoptionRate,
      1,
      100_000
    ),
    lowAdoptionRatePct: clampNumber(
      input.lowAdoptionRatePct ?? input.lowDownloadRatePct,
      base.lowAdoptionRatePct,
      1,
      100,
      false
    ),
    healthyUsageThreshold: clampNumber(
      input.healthyUsageThreshold ?? input.healthyCharsThreshold,
      base.healthyUsageThreshold,
      1_000,
      100_000_000
    ),
    healthyOutcomeThreshold: clampNumber(
      input.healthyOutcomeThreshold ?? input.healthyViewsThreshold,
      base.healthyOutcomeThreshold,
      1_000,
      100_000_000
    ),
    potentialMaxUsageThreshold: clampNumber(
      input.potentialMaxUsageThreshold ?? input.potentialMaxCharsThreshold,
      base.potentialMaxUsageThreshold,
      1_000,
      100_000_000
    ),
    potentialOutcomeThreshold: clampNumber(
      input.potentialOutcomeThreshold ?? input.potentialViewsThreshold,
      base.potentialOutcomeThreshold,
      1_000,
      100_000_000
    ),
  };
}

/**
 * 读取当前持久化在 SQLite `rule_settings` 中的业务分级阈值（自动兼容旧版键名）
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
    const parsed = JSON.parse(row.config_json) as LegacyRuleThresholdInput;
    return sanitizeRuleThresholds(parsed, { ...DEFAULT_RULE_THRESHOLDS });
  } catch {
    return { ...DEFAULT_RULE_THRESHOLDS };
  }
}

/**
 * 增量更新并持久化业务分级阈值
 */
export function updateRuleThresholds(partial: LegacyRuleThresholdInput): RuleThresholds {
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
