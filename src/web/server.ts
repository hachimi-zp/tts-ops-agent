import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { OpsRouter } from "../agent/router.js";
import { addWeeksToLabel } from "../agent/memoryService.js";
import { OpsWorker } from "../agent/worker.js";
import { TaskWatchdog } from "../agent/watchdog.js";
import { startWeeklyScheduler } from "../scheduler/cron.js";
import { evaluateEntities } from "../rules/healthClassifier.js";
import {
  applyDomainPreset,
  getDomainProfile,
  listDomainPresets,
  resetDomainProfile,
  updateDomainProfile,
} from "../rules/domainProfileService.js";
import {
  deleteSegmentPolicy,
  getRuleThresholds,
  listSegmentPolicies,
  resetRuleThresholds,
  updateRuleThresholds,
  upsertSegmentPolicy,
} from "../rules/ruleConfigService.js";
import {
  createCustomAlertRule,
  deleteCustomAlertRule,
  getCustomMetricDefinitions,
  listCustomAlertRules,
  saveCustomMetricDefinitions,
} from "../rules/customMetricsService.js";
import { buildSampleCsvTemplate, importUsageCsv } from "../db/csvImporter.js";
import {
  importMultiTables,
  inspectCsvTableSchema,
  previewMultiTableImport,
  type MultiTableImportOptions,
} from "../db/multiTableImporter.js";
import {
  deleteImportTemplate,
  listImportTemplates,
  saveImportTemplate,
  type ImportTableTemplateConfig,
} from "../db/importTemplateService.js";
import { parseXlsxBuffer } from "../db/xlsxReader.js";
import { seedDatabase } from "../db/seed.js";
import {
  handleFeishuCardCallback,
  pushToFeishuWebhook,
} from "../integrations/feishu.js";
import {
  buildOfflineHealthReport,
  buildOfflineOwnerScripts,
  hasValidApiKey,
} from "../llm/client.js";
import {
  getPrivacySettings,
  updatePrivacySettings,
  type PrivacySettings,
} from "../llm/privacyMasker.js";
import {
  createLocalAutoBackup,
  exportBackupSnapshot,
  listLocalAutoBackups,
  restoreBackupSnapshot,
  restoreLocalAutoBackup,
} from "../db/backupService.js";
import {
  getImportBatchById,
  listImportBatches,
  rollbackImportBatch,
} from "../db/importBatchService.js";
import { buildMetricGlossary } from "../rules/metricGlossaryService.js";
import {
  captureRuleVersion,
  ensureInitialRuleVersion,
  listRuleVersions,
  rollbackToRuleVersion,
} from "../rules/ruleVersionService.js";
import type {
  CustomMetricColumnConfig,
  CustomMetricDefinition,
  CustomRuleCondition,
  DomainPresetId,
  DomainProfile,
  EntityEvaluation,
  EventPivotConfig,
  InspectionResult,
  MemoryRuleRow,
  PeriodReplaySummary,
  RuleThresholds,
  TaskRow,
  UsageRow,
} from "../types.js";

const PUBLIC_DIR = path.resolve(process.cwd(), "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

interface OwnerScriptCard {
  owner: string;
  items: EntityEvaluation[];
  scriptText: string;
}

function fmtNum(n: number): string {
  return n.toLocaleString("zh-CN");
}

function buildOwnerScriptCards(
  periodLabel: string,
  evaluations: EntityEvaluation[],
  domain: DomainProfile
): OwnerScriptCard[] {
  const abnormal = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低采纳预警" ||
      e.custom_alert_hits.length > 0
  );
  const byOwner = new Map<string, EntityEvaluation[]>();
  for (const item of abnormal) {
    const list = byOwner.get(item.owner) || [];
    list.push(item);
    byOwner.set(item.owner, list);
  }

  const cards: OwnerScriptCard[] = [];
  for (const [ownerName, items] of byOwner.entries()) {
    const lines: string[] = [
      `@${ownerName} 辛苦同步一下 ${periodLabel} 周期「${domain.presetName}」健康巡检情况，您名下有 ${items.length} 个${domain.entityLabel}触发异常预警，麻烦协同排查跟进：`,
      "",
    ];
    let idx = 1;
    for (const c of items) {
      if (c.effective_tier === "高失败预警") {
        lines.push(
          `${idx}. 【高失败排查】${c.name}（${domain.idLabel}: ${c.id}）：本期${domain.submittedLabel} ${c.latest_submitted} 次，${domain.failedLabel} ${c.latest_failed} 次（失败率 ${c.failure_rate}%），硬失败流失风险高。建议先联动研发查超时/限流或入参报错日志，再同步避坑规范。`
        );
      } else if (c.effective_tier === "低采纳预警") {
        lines.push(
          `${idx}. 【低${domain.adoptionRateLabel} / Badcase 挽留】${c.name}（${domain.idLabel}: ${c.id}）：本期${domain.succeededLabel} ${c.latest_succeeded} 次但仅${domain.adoptedLabel} ${c.latest_adopted} 次（${domain.adoptionRateLabel} ${c.adoption_rate}%），疑似效果不达预期。建议抽检未${domain.adoptedLabel}样本定位 Badcase，并主动回访提供教程或额度补偿防流失。`
        );
      } else if (c.effective_tier === "建议关停") {
        lines.push(
          `${idx}. 【建议关停】${c.name}（${domain.idLabel}: ${c.id}）：本期消耗 ${fmtNum(
            c.latest_usage
          )} ${domain.usageUnit}，${domain.outcomeLabel}仅 ${fmtNum(c.latest_outcome)} ${
            domain.outcomeUnit
          }，已连续 ${c.consecutive_anomaly_periods} 期空耗。若无特殊上线计划拟 24 小时后限流/回收配额；如需申请宽限请回复原因及截止周期。`
        );
      } else if (c.effective_tier === "空耗预警") {
        lines.push(
          `${idx}. 【空耗预警】${c.name}（${domain.idLabel}: ${c.id}）：本期首次大额空耗（消耗 ${fmtNum(
            c.latest_usage
          )} ${domain.usageUnit}，${domain.outcomeLabel} ${fmtNum(c.latest_outcome)} ${
            domain.outcomeUnit
          }），麻烦 48 小时内联系确认是否为异常重试或尚未上线。`
        );
      } else if (c.custom_alert_hits.length > 0) {
        const hitStr = c.custom_alert_hits.map((h) => `【${h.name}】${h.summary}`).join("；");
        lines.push(
          `${idx}. 【自定义规则预警】${c.name}（${domain.idLabel}: ${c.id}）：触发 ${hitStr}，烦请及时核查跟进~`
        );
      } else {
        const rule = c.active_memory_rule;
        lines.push(
          `${idx}. 【${c.effective_tier}】${c.name}（${domain.idLabel}: ${c.id}）：已命中跨周期记忆（${
            rule?.reason || "已介入跟进"
          }，有效期至 ${rule?.valid_until || "-"}），本期失败率 ${c.failure_rate}%、${
            domain.adoptionRateLabel
          } ${c.adoption_rate}%，烦请同步下最新进展~`
        );
      }
      idx++;
    }
    lines.push("", "如有特殊业务背景或挽留动作，直接发给巡检助手写入记忆库，下期自动追踪恢复效果！");

    cards.push({
      owner: ownerName,
      items,
      scriptText: lines.join("\n"),
    });
  }
  return cards;
}

const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 5MB 请求体上限

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`请求体超过最大限制（${Math.round(maxBytes / 1024 / 1024)}MB）`);
    this.name = "PayloadTooLargeError";
  }
}

function readRequestBody(
  req: http.IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        req.destroy();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function getLatestCompletedInspection(): InspectionResult | null {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT result_summary FROM tasks WHERE status = 'completed' AND result_summary IS NOT NULL ORDER BY updated_at DESC LIMIT 1"
    )
    .get() as { result_summary?: string } | undefined;
  if (!row?.result_summary) return null;
  try {
    return JSON.parse(row.result_summary) as InspectionResult;
  } catch {
    return null;
  }
}

function buildDashboardSnapshot(router: OpsRouter, requestedPeriod?: string) {
  const db = getDb();
  const usageRows = db
    .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
    .all() as unknown as UsageRow[];
  const activeMemoryRows = db
    .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
    .all() as unknown as MemoryRuleRow[];

  const availablePeriods = Array.from(new Set(usageRows.map((r) => r.period))).sort((a, b) =>
    b.localeCompare(a)
  );
  const latestPeriod = availablePeriods[0] || "N/A";
  const cleanRequested =
    requestedPeriod && availablePeriods.includes(requestedPeriod) ? requestedPeriod : undefined;
  const isHistoricalReplay = Boolean(cleanRequested && cleanRequested !== latestPeriod);

  const ruleThresholds = getRuleThresholds();
  const segmentPolicies = listSegmentPolicies();
  const customMetrics = getCustomMetricDefinitions();
  const customAlertRules = listCustomAlertRules();
  const domainProfile = getDomainProfile();
  const { periodLabel, evaluations } = evaluateEntities(
    usageRows,
    activeMemoryRows,
    cleanRequested,
    ruleThresholds,
    domainProfile,
    segmentPolicies,
    customAlertRules.filter((r) => r.isActive)
  );

  const totalUsage = evaluations.reduce((s, e) => s + e.latest_usage, 0);
  const totalOutcome = evaluations.reduce((s, e) => s + e.latest_outcome, 0);
  const totalSubmitted = evaluations.reduce((s, e) => s + e.latest_submitted, 0);
  const totalFailed = evaluations.reduce((s, e) => s + e.latest_failed, 0);
  const totalSucceeded = evaluations.reduce((s, e) => s + e.latest_succeeded, 0);
  const totalAdopted = evaluations.reduce((s, e) => s + e.latest_adopted, 0);
  const overallFailureRate =
    totalSubmitted > 0 ? Number(((totalFailed / totalSubmitted) * 100).toFixed(1)) : 0;
  const overallAdoptionRate =
    totalSucceeded > 0 ? Number(((totalAdopted / totalSucceeded) * 100).toFixed(1)) : 0;

  const shutdownList = evaluations.filter((e) => e.effective_tier === "建议关停");
  const warningList = evaluations.filter((e) => e.effective_tier === "空耗预警");
  const highFailList = evaluations.filter((e) => e.effective_tier === "高失败预警");
  const lowAdoptList = evaluations.filter((e) => e.effective_tier === "低采纳预警");
  const graceList = evaluations.filter((e) => e.effective_tier === "宽限期观察");
  const interventionList = evaluations.filter((e) => e.effective_tier === "干预复测观察");
  const potentialList = evaluations.filter((e) => e.effective_tier === "潜力观察");
  const healthyList = evaluations.filter((e) => e.effective_tier === "健康高产");

  const abnormalRawList = evaluations.filter(
    (e) =>
      e.raw_tier === "建议关停" ||
      e.raw_tier === "空耗预警" ||
      e.raw_tier === "高失败预警" ||
      e.raw_tier === "低采纳预警" ||
      e.custom_alert_hits.length > 0
  );
  const customAlertCount = evaluations.filter((e) => e.custom_alert_hits.length > 0).length;
  const highRiskUsage = [...shutdownList, ...warningList].reduce(
    (s, e) => s + e.latest_usage,
    0
  );
  const wasteRatio =
    totalUsage > 0 ? Number(((highRiskUsage / totalUsage) * 100).toFixed(1)) : 0;

  const recentTasks = db
    .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 12")
    .all() as unknown as TaskRow[];

  const memories = router.memory.listRules({ referencePeriod: periodLabel });
  const latestInspection = getLatestCompletedInspection();
  const ownerScriptCards = buildOwnerScriptCards(periodLabel, evaluations, domainProfile);
  const privacySettings = getPrivacySettings();
  const localBackups = listLocalAutoBackups();
  const importBatches = listImportBatches(15);
  const metricGlossary = buildMetricGlossary(domainProfile, ruleThresholds, customMetrics);
  const ruleVersions = listRuleVersions(20);

  const inspectionForView = isHistoricalReplay
    ? {
        taskId: `replay_${periodLabel}`,
        periodLabel,
        generatedAt: new Date().toISOString(),
        llmMode: "mock" as const,
        model: "历史周期即时回放引擎",
        healthReportMarkdown: buildOfflineHealthReport(
          periodLabel,
          evaluations,
          ruleThresholds,
          domainProfile
        ),
        ownerScriptsMarkdown: buildOfflineOwnerScripts(periodLabel, evaluations, domainProfile),
      }
    : latestInspection
    ? {
        taskId: latestInspection.taskId,
        periodLabel: latestInspection.periodLabel,
        generatedAt: latestInspection.generatedAt,
        llmMode: latestInspection.llmMode,
        model: latestInspection.model,
        healthReportMarkdown: latestInspection.healthReportMarkdown,
        ownerScriptsMarkdown: latestInspection.ownerScriptsMarkdown,
      }
    : null;

  return {
    periodLabel,
    latestPeriod,
    availablePeriods,
    isHistoricalReplay,
    domainProfile,
    domainPresets: listDomainPresets(),
    ruleThresholds,
    segmentPolicies,
    ruleVersions,
    customMetrics,
    customAlertRules,
    privacySettings,
    localBackups,
    importBatches,
    metricGlossary,
    kpi: {
      totalEntities: evaluations.length,
      totalUsage,
      totalOutcome,
      totalSubmitted,
      totalFailed,
      totalSucceeded,
      totalAdopted,
      overallFailureRate,
      overallAdoptionRate,
      abnormalEntityCount: abnormalRawList.length,
      customAlertCount,
      shutdownCount: shutdownList.length,
      warningCount: warningList.length,
      highFailCount: highFailList.length,
      lowAdoptionCount: lowAdoptList.length,
      graceCount: graceList.length,
      interventionCount: interventionList.length,
      potentialCount: potentialList.length,
      healthyCount: healthyList.length,
      highRiskUsage,
      wasteRatio,
    },
    evaluations,
    ownerScriptCards,
    latestInspection: inspectionForView,
    tasks: recentTasks.map((t) => {
      let triggerSource = "manual";
      try {
        const parsed = t.payload ? JSON.parse(t.payload) : {};
        triggerSource = parsed.triggerSource || "manual";
      } catch {
        // ignore
      }
      return {
        id: t.id,
        task_type: t.task_type,
        triggerSource,
        status: t.status,
        error_message: t.error_message,
        created_at: t.created_at,
        updated_at: t.updated_at,
      };
    }),
    memories,
    system: {
      workerStatus: "online",
      watchdogActive: true,
      watchdogTimeoutSec: 60,
      cronSchedule: "0 9 * * 1 (每周一 09:00)",
      llmMode: hasValidApiKey() ? "live" : "offline-demo",
      model: config.model,
      feishuWebhookConfigured: Boolean(config.feishuWebhookUrl.trim()),
    },
  };
}

export async function startWebConsole(customPort?: number): Promise<http.Server> {
  const port = customPort !== undefined ? customPort : config.port || 3789;
  const router = new OpsRouter();
  const worker = new OpsWorker(router);
  const watchdog = new TaskWatchdog({ timeoutMs: 60_000, intervalMs: 10_000 });

  worker.start(2_000);
  watchdog.start();
  const cronTask = startWeeklyScheduler(router, "0 9 * * 1");

  if (!getLatestCompletedInspection()) {
    router.dispatchWeeklyInspection("manual");
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = urlObj.pathname;
      const method = req.method || "GET";

      // --- REST API Routes ---
      if (method === "GET" && pathname === "/api/dashboard") {
        const reqPeriod = urlObj.searchParams.get("period")?.trim() || undefined;
        const snapshot = buildDashboardSnapshot(router, reqPeriod);
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === "GET" && pathname === "/api/replay/periods") {
        const db = getDb();
        const usageRows = db
          .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
          .all() as unknown as UsageRow[];
        const activeMemoryRows = db
          .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
          .all() as unknown as MemoryRuleRow[];
        const thresholds = getRuleThresholds();
        const segPolicies = listSegmentPolicies();
        const domain = getDomainProfile();
        const activeCustomAlerts = listCustomAlertRules().filter((r) => r.isActive);
        const periods = Array.from(new Set(usageRows.map((r) => r.period))).sort((a, b) =>
          b.localeCompare(a)
        );
        const summaries: PeriodReplaySummary[] = periods.map((p) => {
          const { evaluations: evs } = evaluateEntities(
            usageRows,
            activeMemoryRows,
            p,
            thresholds,
            domain,
            segPolicies,
            activeCustomAlerts
          );
          const totalUsage = evs.reduce((s, e) => s + e.latest_usage, 0);
          const totalSub = evs.reduce((s, e) => s + e.latest_submitted, 0);
          const totalFail = evs.reduce((s, e) => s + e.latest_failed, 0);
          const totalSucc = evs.reduce((s, e) => s + e.latest_succeeded, 0);
          const totalAdp = evs.reduce((s, e) => s + e.latest_adopted, 0);
          const abnormalCount = evs.filter(
            (e) =>
              e.raw_tier === "建议关停" ||
              e.raw_tier === "空耗预警" ||
              e.raw_tier === "高失败预警" ||
              e.raw_tier === "低采纳预警" ||
              e.custom_alert_hits.length > 0
          ).length;
          return {
            period: p,
            totalEntities: evs.length,
            abnormalCount,
            totalUsage,
            overallFailureRate: totalSub > 0 ? Number(((totalFail / totalSub) * 100).toFixed(1)) : 0,
            overallAdoptionRate: totalSucc > 0 ? Number(((totalAdp / totalSucc) * 100).toFixed(1)) : 0,
          };
        });
        sendJson(res, 200, { ok: true, periods: summaries });
        return;
      }

      if (method === "GET" && pathname === "/api/domain") {
        sendJson(res, 200, {
          ok: true,
          domainProfile: getDomainProfile(),
          presets: listDomainPresets(),
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/domain") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as Partial<DomainProfile> & {
              applyPresetOnly?: boolean;
              applyRecommendedThresholds?: boolean;
            })
          : {};

        let updatedProfile: DomainProfile;
        if (
          body.applyPresetOnly &&
          body.presetId &&
          body.presetId !== "custom"
        ) {
          const applied = applyDomainPreset(
            body.presetId as Exclude<DomainPresetId, "custom">,
            Boolean(body.applyRecommendedThresholds)
          );
          updatedProfile = applied.profile;
        } else {
          updatedProfile = updateDomainProfile(body);
          if (body.applyRecommendedThresholds && body.presetId && body.presetId !== "custom") {
            const preset = listDomainPresets().find((p) => p.presetId === body.presetId);
            if (preset) {
              updateRuleThresholds(preset.recommendedThresholds);
            }
          }
        }

        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          domainProfile: updatedProfile,
          ruleThresholds: getRuleThresholds(),
          ack,
          message: `业务场景已切换为「${updatedProfile.presetName}」，并已触发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/domain/reset") {
        const profile = resetDomainProfile();
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          domainProfile: profile,
          ack,
          message: `已恢复默认通用场景「${profile.presetName}」，并派发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/rules") {
        sendJson(res, 200, {
          ok: true,
          ruleThresholds: getRuleThresholds(),
          segmentPolicies: listSegmentPolicies(),
          ruleVersions: listRuleVersions(20),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/rules/versions") {
        const limitParam = Number(urlObj.searchParams.get("limit") || 20);
        sendJson(res, 200, {
          ok: true,
          versions: listRuleVersions(Number.isFinite(limitParam) ? limitParam : 20),
        });
        return;
      }

      const ruleRollbackMatch = pathname.match(/^\/api\/rules\/versions\/(\d+)\/rollback$/);
      if (method === "POST" && ruleRollbackMatch) {
        const targetVersion = Number(ruleRollbackMatch[1]);
        const result = rollbackToRuleVersion(targetVersion, "ops_console");
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ...result,
          ruleThresholds: getRuleThresholds(),
          segmentPolicies: listSegmentPolicies(),
          customAlertRules: listCustomAlertRules(),
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已一键回滚至规则版本 v${targetVersion}（并记录为新审计版本 v${result.newVersion.version}），已触发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/rules/segments") {
        sendJson(res, 200, { ok: true, segmentPolicies: listSegmentPolicies() });
        return;
      }

      if (method === "PUT" && pathname === "/api/rules/segments") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as { segment?: string; thresholds?: Partial<RuleThresholds> })
          : {};
        ensureInitialRuleVersion();
        const saved = upsertSegmentPolicy(body.segment || "", body.thresholds || {});
        const versionRec = captureRuleVersion(`保存客群分层「${saved.segment}」专属阈值`);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          policy: saved,
          segmentPolicies: listSegmentPolicies(),
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已保存分层「${saved.segment}」的专属阈值策略（已存档版本 v${versionRec.version}），并触发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      const segDeleteMatch = pathname.match(/^\/api\/rules\/segments\/(.+)$/);
      if (method === "DELETE" && segDeleteMatch) {
        const segName = decodeURIComponent(segDeleteMatch[1]);
        ensureInitialRuleVersion();
        const ok = deleteSegmentPolicy(segName);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: `未找到分层策略「${segName}」` });
          return;
        }
        const versionRec = captureRuleVersion(`删除客群分层「${segName}」专属阈值`);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          deletedSegment: segName,
          segmentPolicies: listSegmentPolicies(),
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已删除分层「${segName}」专属策略（已存档版本 v${versionRec.version}），恢复继承全局阈值`,
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/rules") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Partial<RuleThresholds>) : {};
        ensureInitialRuleVersion();
        const updated = updateRuleThresholds(body);
        const versionRec = captureRuleVersion("更新全局预警分级阈值");
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ruleThresholds: updated,
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `业务分级阈值已更新并存档为版本 v${versionRec.version}，已派发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/rules/reset") {
        ensureInitialRuleVersion();
        const reset = resetRuleThresholds();
        const versionRec = captureRuleVersion("恢复系统默认分级阈值");
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ruleThresholds: reset,
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已恢复默认分级阈值（存档版本 v${versionRec.version}），并派发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/import-template") {
        const template = buildSampleCsvTemplate(getDomainProfile());
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="ai_ops_funnel_template.csv"',
          "Cache-Control": "no-store",
        });
        res.end("\uFEFF" + template + "\n");
        return;
      }

      if (method === "GET" && pathname === "/api/custom-metrics") {
        sendJson(res, 200, { ok: true, customMetrics: getCustomMetricDefinitions() });
        return;
      }

      if (method === "PUT" && pathname === "/api/custom-metrics") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              customMetrics?: Array<Partial<CustomMetricDefinition>>;
              mode?: "replace" | "merge";
            })
          : {};
        const saved = saveCustomMetricDefinitions(
          body.customMetrics || [],
          body.mode === "merge" ? "merge" : "replace"
        );
        sendJson(res, 200, { ok: true, customMetrics: saved, message: `已保存 ${saved.length} 项自定义核心指标` });
        return;
      }

      if (method === "GET" && pathname === "/api/custom-alerts") {
        sendJson(res, 200, { ok: true, customAlertRules: listCustomAlertRules() });
        return;
      }

      if (method === "POST" && pathname === "/api/custom-alerts") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              name?: string;
              severity?: "critical" | "warning" | "info";
              conditions?: CustomRuleCondition[];
              actionNote?: string;
            })
          : {};
        ensureInitialRuleVersion();
        const created = createCustomAlertRule({
          name: body.name || "",
          severity: body.severity,
          conditions: body.conditions || [],
          actionNote: body.actionNote,
        });
        const versionRec = captureRuleVersion(`新增自定义预警规则「${created.name}」`);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          rule: created,
          customAlertRules: listCustomAlertRules(),
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已新增自定义预警规则「${created.name}」（存档版本 v${versionRec.version}），并已触发重新巡检工单 ${ack.taskId}`,
        });
        return;
      }

      const customAlertDelMatch = pathname.match(/^\/api\/custom-alerts\/(\d+)$/);
      if (method === "DELETE" && customAlertDelMatch) {
        const ruleId = Number(customAlertDelMatch[1]);
        ensureInitialRuleVersion();
        const ok = deleteCustomAlertRule(ruleId);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: `未找到自定义预警规则 #${ruleId}` });
          return;
        }
        const versionRec = captureRuleVersion(`删除自定义预警规则 #${ruleId}`);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          deletedId: ruleId,
          customAlertRules: listCustomAlertRules(),
          ruleVersion: versionRec,
          ruleVersions: listRuleVersions(20),
          ack,
          message: `已删除自定义预警规则 #${ruleId}（存档版本 v${versionRec.version}），并触发重新巡检`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/import-csv") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              csvText?: string;
              mode?: "upsert" | "replace";
              defaultPeriod?: string;
              sourceName?: string;
              customMetricColumns?: CustomMetricColumnConfig[];
              eventPivot?: EventPivotConfig;
            })
          : {};
        const csvText = (body.csvText || "").trim();
        if (!csvText) {
          sendJson(res, 400, { ok: false, error: "CSV 内容不能为空" });
          return;
        }
        const mode = body.mode === "replace" ? "replace" : "upsert";
        const result = importUsageCsv(csvText, mode, {
          defaultPeriod: body.defaultPeriod,
          sourceName: body.sourceName,
          customMetricColumns: body.customMetricColumns,
          eventPivot: body.eventPivot,
        });
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          ...result,
          ack,
          message: `成功导入 ${result.importedRows} 行记录（${result.uniqueEntities} 个主体，周期：${result.periods.join("、")}），已自动派发巡检工单 ${ack.taskId}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/import-xlsx/sheets") {
        const raw = await readRequestBody(req, 60 * 1024 * 1024);
        const body = raw
          ? (JSON.parse(raw) as {
              fileName?: string;
              base64Data?: string;
              sheetNames?: string[];
              maxRows?: number;
            })
          : {};
        const base64Data = String(body.base64Data || "").trim();
        if (!base64Data) {
          sendJson(res, 400, { ok: false, error: "缺少 base64Data 文件内容" });
          return;
        }
        const fileName = String(body.fileName || "workbook.xlsx").trim();
        const buf = Buffer.from(base64Data, "base64");
        const sheets = parseXlsxBuffer(buf, {
          sheetNames: Array.isArray(body.sheetNames) ? body.sheetNames : undefined,
          maxRows: typeof body.maxRows === "number" ? body.maxRows : undefined,
        }).map((s) => {
          let inspected = null;
          if (s.csvText.trim()) {
            try {
              inspected = inspectCsvTableSchema(s.csvText, `${fileName}#${s.name}`);
            } catch {
              inspected = null;
            }
          }
          return {
            name: s.name,
            rowCount: Math.max(0, s.rows.length - 1),
            csvText: s.csvText,
            inspected,
          };
        });
        sendJson(res, 200, { ok: true, fileName, sheets });
        return;
      }

      if (method === "POST" && pathname === "/api/import-multi/inspect") {
        const raw = await readRequestBody(req, 10 * 1024 * 1024);
        const body = raw ? (JSON.parse(raw) as { csvText?: string; tableName?: string }) : {};
        const csvText = (body.csvText || "").trim();
        if (!csvText) {
          sendJson(res, 400, { ok: false, error: "CSV 内容不能为空" });
          return;
        }
        const inspected = inspectCsvTableSchema(csvText, body.tableName || "table.csv");
        sendJson(res, 200, { ok: true, ...inspected });
        return;
      }

      if (method === "POST" && pathname === "/api/import-multi/preview") {
        const raw = await readRequestBody(req, 40 * 1024 * 1024);
        const body = raw ? (JSON.parse(raw) as MultiTableImportOptions) : { tables: [] };
        const preview = previewMultiTableImport(body);
        sendJson(res, 200, { ok: true, ...preview });
        return;
      }

      if (method === "POST" && pathname === "/api/import-multi") {
        const raw = await readRequestBody(req, 40 * 1024 * 1024);
        const body = raw ? (JSON.parse(raw) as MultiTableImportOptions) : { tables: [] };
        const result = importMultiTables(body);
        const ack = router.dispatchWeeklyInspection("manual");
        const summaryMsg = result.dimensionOnlyUpdate
          ? `维度表批量更新完成：已更新 ${result.updatedExistingRows} 条历史记录的主体名称/负责人，并派发重新巡检工单 ${ack.taskId}`
          : `多表关联导入成功：共合并 ${result.tableSummaries.length} 张表，写入 ${result.importedRows} 行（${result.uniqueEntities} 个主体，周期：${result.periods.join("、")}），已自动派发巡检工单 ${ack.taskId}`;
        sendJson(res, 200, {
          ok: true,
          ...result,
          ack,
          message: summaryMsg,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/import-templates") {
        sendJson(res, 200, { ok: true, templates: listImportTemplates() });
        return;
      }

      if (method === "POST" && pathname === "/api/import-templates") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              name?: string;
              joinStrategy?: "fact_left" | "inner";
              tables?: ImportTableTemplateConfig[];
            })
          : {};
        const saved = saveImportTemplate({
          name: body.name || "",
          joinStrategy: body.joinStrategy,
          tables: body.tables || [],
        });
        sendJson(res, 200, {
          ok: true,
          template: saved,
          message: `已保存多表导入映射模板「${saved.name}」`,
        });
        return;
      }

      const tplDeleteMatch = pathname.match(/^\/api\/import-templates\/(\d+)$/);
      if (method === "DELETE" && tplDeleteMatch) {
        const id = Number(tplDeleteMatch[1]);
        const deleted = deleteImportTemplate(id);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: `未找到导入模板 #${id}` });
          return;
        }
        sendJson(res, 200, { ok: true, deletedId: id, message: `已删除导入模板 #${id}` });
        return;
      }

      if (method === "GET" && pathname === "/api/metrics/glossary") {
        sendJson(res, 200, {
          ok: true,
          glossary: buildMetricGlossary(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/import-batches") {
        const limitParam = Number(urlObj.searchParams.get("limit") || 20);
        sendJson(res, 200, {
          ok: true,
          batches: listImportBatches(Number.isFinite(limitParam) ? limitParam : 20),
        });
        return;
      }

      const batchDetailMatch = pathname.match(/^\/api\/import-batches\/([^/]+)$/);
      if (method === "GET" && batchDetailMatch) {
        const batchId = decodeURIComponent(batchDetailMatch[1]);
        const batch = getImportBatchById(batchId);
        if (!batch) {
          sendJson(res, 404, { ok: false, error: `未找到导入批次 ${batchId}` });
          return;
        }
        sendJson(res, 200, { ok: true, batch });
        return;
      }

      const batchRollbackMatch = pathname.match(/^\/api\/import-batches\/([^/]+)\/rollback$/);
      if (method === "POST" && batchRollbackMatch) {
        const batchId = decodeURIComponent(batchRollbackMatch[1]);
        const { batch, restoredStats } = rollbackImportBatch(batchId);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          batch,
          restoredStats,
          ack,
          message: `已一键撤回导入批次 ${batchId}，数据库已恢复至该次导入前状态（${restoredStats.usageRows} 条记录），并触发重新巡检。`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/privacy") {
        sendJson(res, 200, {
          ok: true,
          privacySettings: getPrivacySettings(),
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/privacy") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Partial<PrivacySettings>) : {};
        const saved = updatePrivacySettings(body);
        sendJson(res, 200, {
          ok: true,
          privacySettings: saved,
          message: saved.maskLlmEnabled
            ? "隐私脱敏保护已开启：发给外部大模型前会自动隐藏真实客户名/负责人/联系方式，返回后本机自动还原。"
            : "已关闭大模型自动脱敏（如需保护敏感客户名称，建议随时重新开启）。",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/backup/export") {
        const snapshot = exportBackupSnapshot("manual_export");
        const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
        const fileName = `ops_agent_backup_${stamp}.json`;
        const jsonBody = JSON.stringify(snapshot, null, 2);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${fileName}"`,
          "Cache-Control": "no-store",
        });
        res.end(jsonBody);
        return;
      }

      if (method === "POST" && pathname === "/api/backup/restore") {
        const raw = await readRequestBody(req, 40 * 1024 * 1024);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const snapshotPayload =
          parsed && typeof parsed === "object" && "snapshot" in parsed ? parsed.snapshot : parsed;
        const safetyBackup = createLocalAutoBackup("before_restore");
        const stats = restoreBackupSnapshot(snapshotPayload);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          stats,
          safetyBackup,
          localBackups: listLocalAutoBackups(),
          ack,
          message: `数据恢复成功！已还原 ${stats.usageRows} 条指标记录、${stats.memoryRules} 条跨周期记忆与 ${stats.importTemplates} 套导入模板（恢复前已自动备份为 ${safetyBackup.fileName}）。`,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/backup/local") {
        sendJson(res, 200, {
          ok: true,
          backups: listLocalAutoBackups(),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/backup/local/restore") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as { fileName?: string }) : {};
        const fileName = String(body.fileName || "").trim();
        if (!fileName) {
          sendJson(res, 400, { ok: false, error: "请选择要恢复的本地快照文件" });
          return;
        }
        const stats = restoreLocalAutoBackup(fileName);
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 200, {
          ok: true,
          fileName,
          stats,
          localBackups: listLocalAutoBackups(),
          ack,
          message: `已从本地快照 ${fileName} 成功恢复（${stats.usageRows} 条指标记录、${stats.memoryRules} 条记忆），并触发重新巡检。`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/reset-seed") {
        const privacy = getPrivacySettings();
        let autoBackup = null;
        if (privacy.autoBackupBeforeReset) {
          autoBackup = createLocalAutoBackup("before_reset");
        }
        const stats = seedDatabase(true);
        const ack = router.dispatchWeeklyInspection("manual");
        const backupHint = autoBackup
          ? `（已自动留存重置前快照 ${autoBackup.fileName}，随时可在「脱敏与备份」里一键找回）`
          : "";
        sendJson(res, 200, {
          ok: true,
          ...stats,
          autoBackup,
          localBackups: listLocalAutoBackups(),
          ack,
          message: `已重置为内置演示数据集（${stats.entities} 个主体，${stats.rows} 条记录）${backupHint}`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/inspect") {
        const ack = router.dispatchWeeklyInspection("manual");
        sendJson(res, 202, { ok: true, ack });
        return;
      }

      if (method === "POST" && pathname === "/api/chat") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              message?: string;
              sessionId?: string;
              confirmPending?: boolean;
              cancelPending?: boolean;
            })
          : {};
        const message = (body.message || "").trim();
        if (!message && !body.confirmPending && !body.cancelPending) {
          sendJson(res, 400, { ok: false, error: "消息内容不能为空" });
          return;
        }
        const reply = await router.handleUserMessage(message, {
          sessionId: body.sessionId,
          confirmPending: body.confirmPending,
          cancelPending: body.cancelPending,
        });
        sendJson(res, 200, { ok: true, ...reply });
        return;
      }

      if (method === "GET" && pathname === "/api/memory") {
        const currentPeriod = router.memory.getLatestPeriod();
        sendJson(res, 200, {
          ok: true,
          periodLabel: currentPeriod,
          memories: router.memory.listRules({ referencePeriod: currentPeriod }),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/memory") {
        const raw = await readRequestBody(req);
        const body = raw
          ? (JSON.parse(raw) as {
              target_id?: string;
              target_name?: string;
              rule_type?: "grace_period" | "intervention_watch";
              weeks?: number;
              valid_until?: string;
              reason?: string;
            })
          : {};
        const targetId = String(body.target_id || "").trim();
        const reason = String(body.reason || "").trim();
        if (!targetId || !reason) {
          sendJson(res, 400, { ok: false, error: "target_id 与 reason 不能为空" });
          return;
        }
        const known = router.memory.listKnownEntities();
        const matched = known.find((e) => e.id.toLowerCase() === targetId.toLowerCase());
        const currentPeriod = router.memory.getLatestPeriod();
        const weeks =
          Number.isFinite(Number(body.weeks)) && Number(body.weeks) >= 1 && Number(body.weeks) <= 12
            ? Math.round(Number(body.weeks))
            : 2;
        const validUntil = body.valid_until?.trim() || addWeeksToLabel(currentPeriod, weeks);
        const ruleType =
          body.rule_type === "intervention_watch" ? "intervention_watch" : "grace_period";

        const saved = router.memory.addRule({
          target_id: matched?.id || targetId,
          target_name: matched?.name || String(body.target_name || targetId).trim(),
          rule_type: ruleType,
          reason,
          valid_until: validUntil,
          created_by: "ops_drawer_quick",
        });
        sendJson(res, 200, {
          ok: true,
          savedRule: saved,
          message: `已为「${saved.target_name}」写入${
            ruleType === "intervention_watch" ? "干预复测观察" : "宽限防误杀"
          }记忆（至 ${saved.valid_until}）`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/memory/clean") {
        const count = router.memory.purgeExpiredRules();
        sendJson(res, 200, {
          ok: true,
          purgedCount: count,
          message: count > 0 ? `已清理 ${count} 条过期记忆` : "当前没有过期记忆需要清理",
        });
        return;
      }

      const memDeleteMatch = pathname.match(/^\/api\/memory\/(\d+)$/);
      if (method === "DELETE" && memDeleteMatch) {
        const id = Number(memDeleteMatch[1]);
        const deleted = router.memory.deleteRule(id);
        if (!deleted) {
          sendJson(res, 404, { ok: false, error: `未找到记忆规则 #${id}` });
          return;
        }
        sendJson(res, 200, { ok: true, deletedId: id, message: `已删除记忆规则 #${id}` });
        return;
      }

      if (method === "POST" && pathname === "/api/watchdog/test") {
        const db = getDb();
        const staleTaskId = `task_watchdog_demo_${Date.now()}`;
        const staleTime = new Date(Date.now() - 75_000).toISOString();
        db.prepare(`
          INSERT INTO tasks (id, task_type, payload, status, created_at, updated_at)
          VALUES (?, 'weekly_health_audit', '{"triggerSource":"watchdog_demo"}', 'running', ?, ?)
        `).run(staleTaskId, staleTime, staleTime);

        const flagged = watchdog.checkOnce();
        sendJson(res, 200, {
          ok: true,
          taskId: staleTaskId,
          flagged,
          message: `Watchdog 已成功拦截超时任务 ${staleTaskId}（模拟 running 75s > 60s）并自动标记为 failed`,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/feishu/push") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as { webhookUrl?: string }) : {};
        const webhookUrl = (body.webhookUrl ?? config.feishuWebhookUrl ?? "").trim();

        let latest = getLatestCompletedInspection();
        if (!latest) {
          const ack = router.dispatchWeeklyInspection("manual");
          const done = await worker.waitForTask(ack.taskId, 30_000);
          if (done.status === "completed" && done.result_summary) {
            latest = JSON.parse(done.result_summary) as InspectionResult;
          }
        }
        if (!latest) {
          sendJson(res, 400, { ok: false, error: "暂无可推送的巡检报告，请先执行一次巡检" });
          return;
        }

        const outcome = await pushToFeishuWebhook(webhookUrl, latest);
        sendJson(res, 200, { ok: true, ...outcome });
        return;
      }

      if (method === "POST" && pathname === "/api/feishu/callback") {
        const raw = await readRequestBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const result = handleFeishuCardCallback(body, router);
        sendJson(res, result.statusCode, result.body);
        return;
      }

      // --- Static Frontend Assets ---
      const safePath = pathname === "/" ? "/index.html" : pathname;
      const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
      const relPath = path.relative(PUBLIC_DIR, fullPath);
      if (
        relPath.startsWith("..") ||
        path.isAbsolute(relPath) ||
        !fs.existsSync(fullPath) ||
        !fs.statSync(fullPath).isFile()
      ) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 Not Found");
        return;
      }

      const ext = path.extname(fullPath);
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      const content = fs.readFileSync(fullPath);
      res.writeHead(200, { "Content-Type": mime });
      res.end(content);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { ok: false, error: err.message });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error("❌ [Web API Error]", msg);
      sendJson(res, 500, { ok: false, error: msg });
    }
  });

  server.on("close", () => {
    worker.stop();
    watchdog.stop();
    cronTask.stop();
  });

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      console.log("============================================================");
      console.log(`🌐 FunnelPilot 本地可视化控制台已启动！`);
      console.log(`👉 访问地址：http://localhost:${boundPort}`);
      console.log("============================================================");
      resolve();
    });
  });

  return server;
}
