import { getDb } from "./index.js";
import { normalizePeriodLabel } from "../rules/weekUtils.js";
import { DEFAULT_DOMAIN_PROFILE } from "../rules/domainProfileService.js";
import type { DomainProfile } from "../types.js";

export interface CsvImportResult {
  importedRows: number;
  uniqueEntities: number;
  periods: string[];
  mode: "upsert" | "replace";
  warnings: string[];
}

export type CanonicalField =
  | "id"
  | "name"
  | "owner"
  | "segment"
  | "period"
  | "usage"
  | "outcome"
  | "submitted"
  | "failed"
  | "succeeded"
  | "adopted";

export const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  id: [
    "id",
    "account_id",
    "customer_id",
    "tenant_id",
    "org_id",
    "entity_id",
    "user_id",
    "uid",
    "ak_id",
    "ak",
    "客户id",
    "用户id",
    "用户uid",
    "账号id",
    "账号uid",
    "租户id",
    "主体id",
    "客户ak",
    "客户编号",
    "租户编号",
    "编号",
  ],
  name: [
    "name",
    "customer_name",
    "account_name",
    "tenant_name",
    "entity_name",
    "user_name",
    "username",
    "customer",
    "客户名",
    "客户名称",
    "用户名",
    "用户名称",
    "租户名称",
    "账号名称",
    "名称",
  ],
  owner: [
    "owner",
    "owner_name",
    "csm",
    "am",
    "bd_name",
    "bd",
    "负责人",
    "客户经理",
    "客户成功经理",
    "对接bd",
    "对接人",
    "销售",
  ],
  segment: [
    "segment",
    "tier",
    "customer_tier",
    "account_tier",
    "member_type",
    "level",
    "tag",
    "客户分层",
    "客群分层",
    "分层",
    "客群",
    "等级",
    "客户等级",
    "会员类型",
    "消费会员类型",
    "用户类型",
    "是否付费",
  ],
  period: [
    "period",
    "week_label",
    "week",
    "date",
    "event_day",
    "stat_date",
    "dt",
    "周次",
    "周期",
    "日期",
    "时间",
    "统计周期",
    "统计日期",
    "统计时间",
  ],
  usage: [
    "usage",
    "usage_amount",
    "usage_units",
    "tokens",
    "credits",
    "cost",
    "chars_used",
    "消耗量",
    "算力消耗",
    "资源消耗",
    "消耗字符",
    "字符消耗",
    "积分消耗",
    "消耗积分",
    "实际消耗积分",
    "当日积分消耗量",
    "实际扣除/获取（积分）",
    "本周消耗",
  ],
  outcome: [
    "outcome",
    "outcome_value",
    "output",
    "value",
    "views",
    "video_views",
    "distribution",
    "有效产出",
    "业务产出",
    "有效分发",
    "分发量",
    "播放量",
    "视频分发",
    "业务完成量",
  ],
  submitted: [
    "submitted",
    "tasks_submitted",
    "requests",
    "total_requests",
    "gen_total",
    "发起数",
    "发起请求数",
    "发起生成数",
    "生成请求数",
    "总生成数",
    "任务触发数",
    "提交数",
    "提交任务数",
    "当日提交任务数",
    "总任务数",
  ],
  failed: [
    "failed",
    "tasks_failed",
    "errors",
    "gen_failed",
    "失败数",
    "报错数",
    "调用失败数",
    "生成失败数",
    "任务失败数",
    "异常数",
  ],
  succeeded: [
    "succeeded",
    "tasks_succeeded",
    "success",
    "gen_success",
    "成功数",
    "调用成功数",
    "生成成功数",
    "任务成功数",
    "完成数",
    "当日生成视频数",
    "生成视频数",
    "成功任务数",
  ],
  adopted: [
    "adopted",
    "downloaded",
    "exported",
    "accepted",
    "confirmed",
    "tasks_downloaded",
    "采纳数",
    "结果采纳数",
    "下载数",
    "导出数",
    "成片下载数",
    "确认数",
  ],
};

/**
 * 根据当前业务场景生成简洁通用的标准 CSV 模板（10 列通用表头）
 */
export function buildSampleCsvTemplate(
  profile: DomainProfile = DEFAULT_DOMAIN_PROFILE
): string {
  const p = profile.sampleIdPrefix || "cust";
  return [
    "id,name,owner,period,usage,outcome,submitted,failed,succeeded,adopted",
    `${p}_101,示例-高失败${profile.entityLabel}A,林晓峰,2026-W11,180000,12000,150,63,87,70`,
    `${p}_102,示例-低${profile.adoptionRateLabel}Badcase${profile.entityLabel}B,陈思瑶,2026-W11,260000,4500,82,4,78,8`,
    `${p}_103,示例-健康高产${profile.entityLabel}C,周明远,2026-W11,640000,210000,120,3,117,102`,
    `${p}_104,示例-资源空耗${profile.entityLabel}D,赵婉清,2026-W11,720000,180,190,10,180,12`,
  ].join("\n");
}

export const SAMPLE_CSV_TEMPLATE = buildSampleCsvTemplate();

/**
 * 解析单行 RFC-4180 CSV（支持双引号包裹与字段内逗号）
 */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseNonNegInt(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[,\s_]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

export function resolveHeaderIndex(headers: string[]): Record<CanonicalField, number> {
  const normalized = headers.map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase());
  const indexMap = {} as Record<CanonicalField, number>;

  (Object.keys(HEADER_ALIASES) as CanonicalField[]).forEach((field) => {
    const aliases = HEADER_ALIASES[field];
    const idx = normalized.findIndex((h) => aliases.includes(h));
    indexMap[field] = idx;
  });

  return indexMap;
}

/**
 * 将本地导出的脱敏 CSV 数据导入 SQLite `usage_metrics_weekly` 表
 * 支持通用表头与旧版表头（ak_id/chars_used/video_views/bd_name 等）自动映射。
 */
export function importUsageCsv(
  csvText: string,
  mode: "upsert" | "replace" = "upsert"
): CsvImportResult {
  const lines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new Error("CSV 至少需要包含表头行和 1 行数据记录。");
  }

  const headers = parseCsvLine(lines[0]);
  const colIdx = resolveHeaderIndex(headers);

  const requiredFields: CanonicalField[] = ["id", "period"];
  const missing = requiredFields.filter((f) => colIdx[f] === -1);
  if (missing.length > 0) {
    throw new Error(
      `CSV 缺少必填列：${missing.join(", ")}。请至少包含 id(客户/用户ID) 与 period(周期/日期)。`
    );
  }

  const warnings: string[] = [];
  if (colIdx.name === -1) {
    warnings.push("未检测到名称列（name/user_name/客户名称），已自动使用 ID 作为默认展示名");
  }
  const cleanTextCell = (raw: string | undefined, fallback: string): string => {
    const val = (raw || "").trim();
    if (!val || /^(#N\/A|#DIV\/0!|#VALUE!|#REF!|#NAME\?|NULL|null|None|NaN)$/i.test(val)) {
      return fallback;
    }
    return val;
  };
  let dateBucketedCount = 0;
  const aggregatedMap = new Map<
    string,
    {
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
    }
  >();

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const entityId = cleanTextCell(cols[colIdx.id], "");
    const entityName =
      colIdx.name >= 0 ? cleanTextCell(cols[colIdx.name], entityId) : entityId;
    const rawPeriod = cleanTextCell(cols[colIdx.period], "");

    if (!entityId || !rawPeriod) {
      if (warnings.length < 20) {
        warnings.push(`第 ${i + 1} 行缺少必填标识或周期字段，已自动跳过`);
      }
      continue;
    }

    const normPeriod = normalizePeriodLabel(rawPeriod);
    const period = normPeriod.period;
    if (normPeriod.convertedFromDate) {
      dateBucketedCount++;
    } else if (!normPeriod.isValidIsoWeek) {
      if (warnings.length < 20) {
        warnings.push(
          `第 ${i + 1} 行 (${entityId}) 周期 "${rawPeriod}" 非标准 ISO 周次或日期格式，可能影响周环比与连续周计算`
        );
      }
    }

    const owner =
      colIdx.owner >= 0 ? cleanTextCell(cols[colIdx.owner], "未分配") : "未分配";
    const segment =
      colIdx.segment >= 0 ? cleanTextCell(cols[colIdx.segment], "Standard") : "Standard";
    const usage = colIdx.usage >= 0 ? parseNonNegInt(cols[colIdx.usage]) : 0;
    const outcome = colIdx.outcome >= 0 ? parseNonNegInt(cols[colIdx.outcome]) : 0;

    let failed = colIdx.failed >= 0 ? parseNonNegInt(cols[colIdx.failed]) : 0;
    let submitted = colIdx.submitted >= 0 ? parseNonNegInt(cols[colIdx.submitted]) : 0;
    let succeeded = colIdx.succeeded >= 0 ? parseNonNegInt(cols[colIdx.succeeded]) : 0;
    const adopted = colIdx.adopted >= 0 ? parseNonNegInt(cols[colIdx.adopted]) : 0;

    // 自动补全与校验漏斗字段一致性
    if (submitted > 0 && colIdx.failed === -1 && succeeded > 0 && succeeded <= submitted) {
      failed = submitted - succeeded;
    } else if (submitted > 0 && succeeded === 0 && failed <= submitted) {
      succeeded = submitted - failed;
    } else if (submitted === 0 && (succeeded > 0 || failed > 0)) {
      submitted = succeeded + failed;
    } else if (submitted > 0 && failed > submitted) {
      warnings.push(
        `第 ${i + 1} 行 (${entityId}/${period}) 失败数(${failed})大于发起数(${submitted})，已自动截断为 ${submitted}`
      );
      failed = submitted;
      succeeded = 0;
    } else if (submitted > 0 && failed + succeeded > submitted) {
      const correctedSubmitted = failed + succeeded;
      warnings.push(
        `第 ${i + 1} 行 (${entityId}/${period}) 失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})，已自动修正发起数为 ${correctedSubmitted}`
      );
      submitted = correctedSubmitted;
    }

    let safeAdopted = adopted;
    if (succeeded > 0 && adopted > succeeded) {
      safeAdopted = succeeded;
      warnings.push(
        `第 ${i + 1} 行 (${entityId}/${period}) 采纳/下载数(${adopted})大于成功数(${succeeded})，已自动截断为 ${succeeded}`
      );
    } else if (submitted > 0 && succeeded === 0 && adopted > 0) {
      safeAdopted = 0;
      warnings.push(
        `第 ${i + 1} 行 (${entityId}/${period}) 成功数为 0 但采纳/下载数为 ${adopted}，已自动修正为 0`
      );
    }

    const rowKey = `${entityId.toLowerCase()}::${period}`;
    const existing = aggregatedMap.get(rowKey);
    if (!existing) {
      aggregatedMap.set(rowKey, {
        id: entityId,
        name: entityName,
        owner,
        segment,
        period,
        usage,
        outcome,
        submitted,
        failed,
        succeeded,
        adopted: safeAdopted,
      });
    } else {
      // 同主体同周期多条日明细自动 SUM 汇总
      existing.name = entityName || existing.name;
      existing.owner = owner !== "未分配" ? owner : existing.owner;
      existing.segment = segment !== "Standard" ? segment : existing.segment;
      existing.usage += usage;
      existing.outcome += outcome;
      existing.submitted += submitted;
      existing.failed += failed;
      existing.succeeded += succeeded;
      existing.adopted += safeAdopted;
    }
  }

  if (dateBucketedCount > 0) {
    warnings.unshift(`已自动将 ${dateBucketedCount} 行自然日期归桶为标准 ISO 周次（同周记录已自动聚合汇总）`);
  }

  const parsedRows = Array.from(aggregatedMap.values());

  if (parsedRows.length === 0) {
    throw new Error("CSV 中未解析出任何有效数据行，请检查格式。");
  }

  const db = getDb();
  const upsertStmt = db.prepare(`
    INSERT INTO usage_metrics_weekly (
      id, name, owner, segment, period,
      usage, outcome,
      submitted, failed, succeeded, adopted
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id, period) DO UPDATE SET
      name = excluded.name,
      owner = excluded.owner,
      segment = excluded.segment,
      usage = excluded.usage,
      outcome = excluded.outcome,
      submitted = excluded.submitted,
      failed = excluded.failed,
      succeeded = excluded.succeeded,
      adopted = excluded.adopted
  `);

  db.exec("BEGIN TRANSACTION;");
  try {
    if (mode === "replace") {
      db.exec("DELETE FROM usage_metrics_weekly;");
    }
    for (const r of parsedRows) {
      upsertStmt.run(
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
        r.adopted
      );
    }
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const uniqueEntities = new Set(parsedRows.map((r) => r.id)).size;
  const periods = Array.from(new Set(parsedRows.map((r) => r.period))).sort();

  return {
    importedRows: parsedRows.length,
    uniqueEntities,
    periods,
    mode,
    warnings: warnings.slice(0, 10),
  };
}
