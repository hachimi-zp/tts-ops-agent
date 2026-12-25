import { getDb } from "../db/index.js";
import type { EntityEvaluation, MemoryRuleRow } from "../types.js";

export interface PrivacySettings {
  /** 发给外部大模型前自动脱敏真实客户名/负责人/邮箱/手机号，并在本机自动还原 */
  maskLlmEnabled: boolean;
  /** 同时脱敏备注与对话中出现的邮箱地址、手机号与邮箱别名 */
  maskEmailsAndPhones: boolean;
  /** 点击「重置演示数据」前自动在本地 data/backups/ 留存一份安全快照 */
  autoBackupBeforeReset: boolean;
  updatedAt?: string;
}

export const DEFAULT_PRIVACY_SETTINGS: Readonly<PrivacySettings> = Object.freeze({
  maskLlmEnabled: true,
  maskEmailsAndPhones: true,
  autoBackupBeforeReset: true,
});

export function getPrivacySettings(): PrivacySettings {
  const db = getDb();
  const row = db
    .prepare("SELECT config_json, updated_at FROM privacy_settings WHERE id = 1")
    .get() as { config_json?: string; updated_at?: string } | undefined;

  if (!row?.config_json) {
    return { ...DEFAULT_PRIVACY_SETTINGS };
  }
  try {
    const parsed = JSON.parse(row.config_json) as Partial<PrivacySettings>;
    return {
      maskLlmEnabled:
        parsed.maskLlmEnabled !== undefined
          ? Boolean(parsed.maskLlmEnabled)
          : DEFAULT_PRIVACY_SETTINGS.maskLlmEnabled,
      maskEmailsAndPhones:
        parsed.maskEmailsAndPhones !== undefined
          ? Boolean(parsed.maskEmailsAndPhones)
          : DEFAULT_PRIVACY_SETTINGS.maskEmailsAndPhones,
      autoBackupBeforeReset:
        parsed.autoBackupBeforeReset !== undefined
          ? Boolean(parsed.autoBackupBeforeReset)
          : DEFAULT_PRIVACY_SETTINGS.autoBackupBeforeReset,
      updatedAt: row.updated_at,
    };
  } catch {
    return { ...DEFAULT_PRIVACY_SETTINGS };
  }
}

export function updatePrivacySettings(partial: Partial<PrivacySettings>): PrivacySettings {
  const current = getPrivacySettings();
  const next: PrivacySettings = {
    maskLlmEnabled:
      partial.maskLlmEnabled !== undefined
        ? Boolean(partial.maskLlmEnabled)
        : current.maskLlmEnabled,
    maskEmailsAndPhones:
      partial.maskEmailsAndPhones !== undefined
        ? Boolean(partial.maskEmailsAndPhones)
        : current.maskEmailsAndPhones,
    autoBackupBeforeReset:
      partial.autoBackupBeforeReset !== undefined
        ? Boolean(partial.autoBackupBeforeReset)
        : current.autoBackupBeforeReset,
  };
  const nowIso = new Date().toISOString();
  const db = getDb();
  db.prepare(`
    INSERT INTO privacy_settings (id, config_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      config_json = excluded.config_json,
      updated_at = excluded.updated_at
  `).run(JSON.stringify(next), nowIso);

  return { ...next, updatedAt: nowIso };
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const CN_PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

/**
 * 可逆隐私脱敏器（仅在单次大模型调用的内存生命周期内持有映射表，绝不落盘或外传）：
 * - 发送给外部 LLM 前：把真实客户名、负责人名、邮箱、手机号替换为 实体#001 / 负责人#01 / 邮箱#01 / 手机#01；
 * - 收到外部 LLM 回复后：在本机无损还原回真实业务名称，兼顾“零隐私外泄”与“报告/话术拿来即用”。
 */
export class PrivacyMasker {
  private readonly enabled: boolean;
  private readonly maskPii: boolean;
  private readonly realToAlias = new Map<string, string>();
  private readonly aliasToReal = new Map<string, string>();
  private entitySeq = 0;
  private ownerSeq = 0;
  private emailSeq = 0;
  private phoneSeq = 0;

  constructor(
    entities: Array<{ id?: string; name?: string; owner?: string }> = [],
    memoryRules: MemoryRuleRow[] = [],
    settings: PrivacySettings = DEFAULT_PRIVACY_SETTINGS
  ) {
    this.enabled = settings.maskLlmEnabled;
    this.maskPii = settings.maskEmailsAndPhones;

    if (!this.enabled) return;

    for (const e of entities) {
      if (e.name && e.name.trim().length >= 2 && e.name.trim() !== e.id?.trim()) {
        this.registerEntityName(e.name.trim());
      }
      if (e.owner && e.owner.trim().length >= 2 && e.owner.trim() !== "未分配") {
        this.registerOwnerName(e.owner.trim());
      }
    }
    for (const r of memoryRules) {
      if (r.target_name && r.target_name.trim().length >= 2 && r.target_name.trim() !== r.target_id.trim()) {
        this.registerEntityName(r.target_name.trim());
      }
    }
  }

  public isActive(): boolean {
    return this.enabled;
  }

  private registerEntityName(real: string): string {
    const existing = this.realToAlias.get(real);
    if (existing) return existing;
    this.entitySeq++;
    const alias = `实体#${String(this.entitySeq).padStart(3, "0")}`;
    this.realToAlias.set(real, alias);
    this.aliasToReal.set(alias, real);
    return alias;
  }

  private registerOwnerName(real: string): string {
    const existing = this.realToAlias.get(real);
    if (existing) return existing;
    this.ownerSeq++;
    const alias = `负责人#${String(this.ownerSeq).padStart(2, "0")}`;
    this.realToAlias.set(real, alias);
    this.aliasToReal.set(alias, real);
    return alias;
  }

  private registerPii(real: string, kind: "email" | "phone"): string {
    const existing = this.realToAlias.get(real);
    if (existing) return existing;
    let alias: string;
    if (kind === "email") {
      this.emailSeq++;
      alias = `邮箱#${String(this.emailSeq).padStart(2, "0")}`;
    } else {
      this.phoneSeq++;
      alias = `手机#${String(this.phoneSeq).padStart(2, "0")}`;
    }
    this.realToAlias.set(real, alias);
    this.aliasToReal.set(alias, real);
    return alias;
  }

  public maskText(text: string): string {
    if (!this.enabled || !text) return text;
    let out = text;

    // 1. 先脱敏邮箱与手机号
    if (this.maskPii) {
      out = out.replace(EMAIL_RE, (m) => this.registerPii(m, "email"));
      out = out.replace(CN_PHONE_RE, (m) => this.registerPii(m, "phone"));
    }

    // 2. 按真实字符串长度从长到短替换，避免短名误伤长名子串
    const entries = Array.from(this.realToAlias.entries()).sort(
      (a, b) => b[0].length - a[0].length
    );
    for (const [real, alias] of entries) {
      if (out.includes(real)) {
        out = out.split(real).join(alias);
      }
    }

    return out;
  }

  public unmaskText(text: string): string {
    if (!this.enabled || !text || this.aliasToReal.size === 0) return text;
    let out = text;
    const entries = Array.from(this.aliasToReal.entries()).sort(
      (a, b) => b[0].length - a[0].length
    );
    for (const [alias, real] of entries) {
      if (out.includes(alias)) {
        out = out.split(alias).join(real);
      }
    }
    return out;
  }

  public maskObject<T>(value: T): T {
    if (!this.enabled || value === null || value === undefined) return value;
    if (typeof value === "string") {
      return this.maskText(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.maskObject(item)) as unknown as T;
    }
    if (typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        result[k] = this.maskObject(v);
      }
      return result as T;
    }
    return value;
  }

  public unmaskObject<T>(value: T): T {
    if (!this.enabled || value === null || value === undefined) return value;
    if (typeof value === "string") {
      return this.unmaskText(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.unmaskObject(item)) as unknown as T;
    }
    if (typeof value === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        result[k] = this.unmaskObject(v);
      }
      return result as T;
    }
    return value;
  }

  public getStats() {
    return {
      enabled: this.enabled,
      maskedEntities: this.entitySeq,
      maskedOwners: this.ownerSeq,
      maskedEmails: this.emailSeq,
      maskedPhones: this.phoneSeq,
    };
  }
}

export function createPrivacyMaskerForEvaluations(
  evaluations: EntityEvaluation[],
  memoryRules: MemoryRuleRow[] = [],
  overrideSettings?: PrivacySettings
): PrivacyMasker {
  const settings = overrideSettings ?? getPrivacySettings();
  return new PrivacyMasker(evaluations, memoryRules, settings);
}
