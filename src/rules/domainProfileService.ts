import { getDb } from "../db/index.js";
import type { DomainPresetId, DomainProfile, RuleThresholds } from "../types.js";
import { DEFAULT_RULE_THRESHOLDS, updateRuleThresholds } from "./ruleConfigService.js";

export interface DomainPresetDefinition {
  profile: DomainProfile;
  description: string;
  recommendedThresholds: RuleThresholds;
}

export const DOMAIN_PRESETS: Record<Exclude<DomainPresetId, "custom">, DomainPresetDefinition> = {
  general_ai_api: {
    description: "适用于大模型 MaaS / 通用 AI API 商业化运营（监控 Token 消耗、接口报错率与结果采纳率）",
    profile: {
      presetId: "general_ai_api",
      presetName: "通用 AI API / LLM MaaS",
      appTitle: "FunnelPilot · AI API 漏斗监测与成本治理控制台",
      appSubtitle: "Router / Worker 解耦 · Tool Calling 按需查库 · 失败 & 低采纳 Badcase 雷达 · 跨周期记忆复测",
      entityLabel: "客户",
      idLabel: "ID",
      ownerLabel: "负责人",
      usageLabel: "算力/Token消耗",
      usageUnit: "Tokens",
      outcomeLabel: "有效业务产出",
      outcomeUnit: "次",
      submittedLabel: "发起请求",
      failedLabel: "调用失败",
      succeededLabel: "调用成功",
      adoptedLabel: "结果采纳",
      adoptionRateLabel: "采纳率",
      sampleIdPrefix: "cust",
    },
    recommendedThresholds: { ...DEFAULT_RULE_THRESHOLDS },
  },
  aigc_media: {
    description: "适用于 AIGC 视频 / 数字人 / 语音 / 图像生成工具（监控积分消耗、生成失败与成片下载率）",
    profile: {
      presetId: "aigc_media",
      presetName: "AIGC 内容生成（视频/语音/图像）",
      appTitle: "FunnelPilot · AIGC 生成漏斗监测与算力治理控制台",
      appSubtitle: "生成失败 & 未下载 Badcase 雷达 · 算力空耗止血 · 本地 CSV 导入 · 飞书双向闭环",
      entityLabel: "客户",
      idLabel: "客户 ID",
      ownerLabel: "对接 BD",
      usageLabel: "算力积分/字符消耗",
      usageUnit: "积分",
      outcomeLabel: "成片分发/播放量",
      outcomeUnit: "次",
      submittedLabel: "发起生成",
      failedLabel: "生成失败",
      succeededLabel: "生成成功",
      adoptedLabel: "成片下载",
      adoptionRateLabel: "下载率",
      sampleIdPrefix: "media",
    },
    recommendedThresholds: { ...DEFAULT_RULE_THRESHOLDS },
  },
  enterprise_saas: {
    description: "适用于企业级 SaaS / Agent 工作流平台（监控租户额度消耗、任务异常率与结果确认率）",
    profile: {
      presetId: "enterprise_saas",
      presetName: "企业级 SaaS / Agent 平台",
      appTitle: "FunnelPilot · SaaS & Agent 租户健康度与配额治理控制台",
      appSubtitle: "租户全链路漏斗监测 · 配额空耗防误杀 · CSM 干预复测 · 飞书卡片双向联动",
      entityLabel: "租户",
      idLabel: "租户 ID",
      ownerLabel: "客户成功经理",
      usageLabel: "执行额度消耗",
      usageUnit: "Credits",
      outcomeLabel: "有效业务完成量",
      outcomeUnit: "单",
      submittedLabel: "任务触发",
      failedLabel: "执行异常",
      succeededLabel: "执行完成",
      adoptedLabel: "结果确认",
      adoptionRateLabel: "确认率",
      sampleIdPrefix: "org",
    },
    recommendedThresholds: {
      ...DEFAULT_RULE_THRESHOLDS,
      highBurnUsageThreshold: 200_000,
      lowOutcomeThreshold: 500,
      highFailureRatePct: 20,
      lowAdoptionRatePct: 30,
    },
  },
};

export const DEFAULT_DOMAIN_PROFILE: Readonly<DomainProfile> = Object.freeze({
  ...DOMAIN_PRESETS.general_ai_api.profile,
});

function cleanText(raw: unknown, fallback: string, maxLen = 80): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
}

export function sanitizeDomainProfile(
  partial: Partial<DomainProfile> | null | undefined,
  base: DomainProfile = { ...DEFAULT_DOMAIN_PROFILE }
): DomainProfile {
  const input = partial || {};
  const presetIdRaw = input.presetId ?? base.presetId;
  const presetId: DomainPresetId =
    presetIdRaw === "general_ai_api" ||
    presetIdRaw === "aigc_media" ||
    presetIdRaw === "enterprise_saas" ||
    presetIdRaw === "custom"
      ? presetIdRaw
      : "custom";

  return {
    presetId,
    presetName: cleanText(input.presetName, base.presetName, 40),
    appTitle: cleanText(input.appTitle, base.appTitle, 60),
    appSubtitle: cleanText(input.appSubtitle, base.appSubtitle, 120),
    entityLabel: cleanText(input.entityLabel, base.entityLabel, 16),
    idLabel: cleanText(input.idLabel, base.idLabel, 16),
    ownerLabel: cleanText(input.ownerLabel, base.ownerLabel, 20),
    usageLabel: cleanText(input.usageLabel, base.usageLabel, 24),
    usageUnit: cleanText(input.usageUnit, base.usageUnit, 16),
    outcomeLabel: cleanText(input.outcomeLabel, base.outcomeLabel, 24),
    outcomeUnit: cleanText(input.outcomeUnit, base.outcomeUnit, 16),
    submittedLabel: cleanText(input.submittedLabel, base.submittedLabel, 16),
    failedLabel: cleanText(input.failedLabel, base.failedLabel, 16),
    succeededLabel: cleanText(input.succeededLabel, base.succeededLabel, 16),
    adoptedLabel: cleanText(input.adoptedLabel, base.adoptedLabel, 16),
    adoptionRateLabel: cleanText(input.adoptionRateLabel, base.adoptionRateLabel, 16),
    sampleIdPrefix: cleanText(input.sampleIdPrefix, base.sampleIdPrefix, 16).replace(/[^a-zA-Z0-9_-]/g, "") || "cust",
  };
}

export function listDomainPresets(): Array<{
  presetId: Exclude<DomainPresetId, "custom">;
  description: string;
  profile: DomainProfile;
  recommendedThresholds: RuleThresholds;
}> {
  return (Object.keys(DOMAIN_PRESETS) as Array<Exclude<DomainPresetId, "custom">>).map((key) => ({
    presetId: key,
    description: DOMAIN_PRESETS[key].description,
    profile: { ...DOMAIN_PRESETS[key].profile },
    recommendedThresholds: { ...DOMAIN_PRESETS[key].recommendedThresholds },
  }));
}

export function getDomainProfile(): DomainProfile {
  const db = getDb();
  const row = db
    .prepare("SELECT profile_json FROM domain_settings WHERE id = 1")
    .get() as { profile_json?: string } | undefined;

  if (!row?.profile_json) {
    return { ...DEFAULT_DOMAIN_PROFILE };
  }

  try {
    const parsed = JSON.parse(row.profile_json) as Partial<DomainProfile>;
    return sanitizeDomainProfile(parsed, { ...DEFAULT_DOMAIN_PROFILE });
  } catch {
    return { ...DEFAULT_DOMAIN_PROFILE };
  }
}

export function updateDomainProfile(partial: Partial<DomainProfile>): DomainProfile {
  const current = getDomainProfile();
  const next = sanitizeDomainProfile(
    {
      ...partial,
      presetId: partial.presetId ?? "custom",
    },
    current
  );
  const db = getDb();
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO domain_settings (id, profile_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      profile_json = excluded.profile_json,
      updated_at = excluded.updated_at
  `).run(JSON.stringify(next), nowIso);

  return next;
}

export function applyDomainPreset(
  presetId: Exclude<DomainPresetId, "custom">,
  applyThresholds = false
): { profile: DomainProfile; thresholds?: RuleThresholds } {
  const def = DOMAIN_PRESETS[presetId];
  if (!def) {
    throw new Error(`未知业务场景预设：${presetId}`);
  }
  const profile = updateDomainProfile(def.profile);
  if (applyThresholds) {
    const thresholds = updateRuleThresholds(def.recommendedThresholds);
    return { profile, thresholds };
  }
  return { profile };
}

export function resetDomainProfile(): DomainProfile {
  const db = getDb();
  db.prepare("DELETE FROM domain_settings WHERE id = 1").run();
  return { ...DEFAULT_DOMAIN_PROFILE };
}
