import { getDb } from "./index.js";
import { parseIsoWeek } from "../rules/weekUtils.js";

export interface CsvImportResult {
  importedRows: number;
  uniqueCustomers: number;
  weeks: string[];
  mode: "upsert" | "replace";
  warnings: string[];
}

type CanonicalField =
  | "ak_id"
  | "customer_name"
  | "bd_name"
  | "week_label"
  | "chars_used"
  | "video_views"
  | "tasks_submitted"
  | "tasks_failed"
  | "tasks_succeeded"
  | "tasks_downloaded";

const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  ak_id: ["ak_id", "ak", "customer_id", "uid", "客户id", "账号id", "客户ak"],
  customer_name: ["customer_name", "customer", "name", "客户名", "客户名称", "账号名称"],
  bd_name: ["bd_name", "bd", "owner", "csm", "对接bd", "负责人", "销售"],
  week_label: ["week_label", "week", "period", "周次", "周期", "日期"],
  chars_used: ["chars_used", "usage", "tokens", "credits", "消耗量", "消耗字符", "字符消耗", "积分消耗", "本周消耗"],
  video_views: ["video_views", "views", "distribution", "分发量", "播放量", "视频分发", "有效产出"],
  tasks_submitted: ["tasks_submitted", "submitted", "gen_total", "发起生成数", "生成请求数", "总生成数", "提交数"],
  tasks_failed: ["tasks_failed", "failed", "gen_failed", "失败数", "生成失败数", "任务失败数"],
  tasks_succeeded: ["tasks_succeeded", "succeeded", "gen_success", "成功数", "生成成功数", "任务成功数"],
  tasks_downloaded: ["tasks_downloaded", "downloaded", "exported", "下载数", "导出数", "成片下载数"],
};

export const SAMPLE_CSV_TEMPLATE = [
  "ak_id,customer_name,bd_name,week_label,chars_used,video_views,tasks_submitted,tasks_failed,tasks_succeeded,tasks_downloaded",
  "ak_101,示例-高失败英语口语客户,林晓峰,2026-W11,180000,12000,150,63,87,70",
  "ak_102,示例-生成未下载Badcase客户,陈思瑶,2026-W11,260000,4500,82,4,78,8",
  "ak_103,示例-健康高产客户,周明远,2026-W11,640000,210000,120,3,117,102",
  "ak_104,示例-高耗低播空耗客户,赵婉清,2026-W11,720000,180,190,10,180,12",
].join("\n");

/**
 * 解析单行 RFC-4180 CSV（支持双引号包裹与字段内逗号）
 */
function parseCsvLine(line: string): string[] {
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

function parseNonNegInt(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.replace(/[,\s_]/g, "");
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

function resolveHeaderIndex(headers: string[]): Record<CanonicalField, number> {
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
 * 将本地运营导出的脱敏 CSV 数据导入 SQLite `api_usage_weekly` 表
 * 支持 `upsert`（按 ak_id + week_label 增量合并）或 `replace`（清空旧数据后导入）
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

  const requiredFields: CanonicalField[] = ["ak_id", "customer_name", "week_label"];
  const missing = requiredFields.filter((f) => colIdx[f] === -1);
  if (missing.length > 0) {
    throw new Error(
      `CSV 缺少必填列：${missing.join(", ")}。请至少包含 ak_id(客户ID)、customer_name(客户名)、week_label(周次)。`
    );
  }

  const warnings: string[] = [];
  const parsedRows: Array<{
    ak_id: string;
    customer_name: string;
    bd_name: string;
    week_label: string;
    chars_used: number;
    video_views: number;
    tasks_submitted: number;
    tasks_failed: number;
    tasks_succeeded: number;
    tasks_downloaded: number;
  }> = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const akId = (cols[colIdx.ak_id] || "").trim();
    const customerName = (cols[colIdx.customer_name] || "").trim();
    const weekLabel = (cols[colIdx.week_label] || "").trim();

    if (!akId || !customerName || !weekLabel) {
      warnings.push(`第 ${i + 1} 行缺少必填标识字段，已自动跳过`);
      continue;
    }

    if (!parseIsoWeek(weekLabel)) {
      warnings.push(
        `第 ${i + 1} 行 (${akId}) 周次 "${weekLabel}" 非标准 ISO 周次格式（YYYY-Www），可能影响周环比与连续周计算`
      );
    }

    const bdName =
      colIdx.bd_name >= 0 && cols[colIdx.bd_name] ? cols[colIdx.bd_name].trim() : "未分配";
    const charsUsed = colIdx.chars_used >= 0 ? parseNonNegInt(cols[colIdx.chars_used]) : 0;
    const videoViews = colIdx.video_views >= 0 ? parseNonNegInt(cols[colIdx.video_views]) : 0;

    let failed = colIdx.tasks_failed >= 0 ? parseNonNegInt(cols[colIdx.tasks_failed]) : 0;
    let submitted =
      colIdx.tasks_submitted >= 0 ? parseNonNegInt(cols[colIdx.tasks_submitted]) : 0;
    let succeeded =
      colIdx.tasks_succeeded >= 0 ? parseNonNegInt(cols[colIdx.tasks_succeeded]) : 0;
    const downloaded =
      colIdx.tasks_downloaded >= 0 ? parseNonNegInt(cols[colIdx.tasks_downloaded]) : 0;

    // 自动补全与校验漏斗字段一致性
    if (submitted > 0 && succeeded === 0 && failed <= submitted) {
      succeeded = submitted - failed;
    } else if (submitted === 0 && (succeeded > 0 || failed > 0)) {
      submitted = succeeded + failed;
    } else if (submitted > 0 && failed > submitted) {
      warnings.push(
        `第 ${i + 1} 行 (${akId}/${weekLabel}) 失败数(${failed})大于发起数(${submitted})，已自动截断为 ${submitted}`
      );
      failed = submitted;
      succeeded = 0;
    } else if (submitted > 0 && failed + succeeded > submitted) {
      const correctedSubmitted = failed + succeeded;
      warnings.push(
        `第 ${i + 1} 行 (${akId}/${weekLabel}) 失败数(${failed})+成功数(${succeeded})超过发起数(${submitted})，已自动修正发起数为 ${correctedSubmitted}`
      );
      submitted = correctedSubmitted;
    }

    let safeDownloaded = downloaded;
    if (succeeded > 0 && downloaded > succeeded) {
      safeDownloaded = succeeded;
      warnings.push(
        `第 ${i + 1} 行 (${akId}/${weekLabel}) 下载数(${downloaded})大于成功数(${succeeded})，已自动截断为 ${succeeded}`
      );
    } else if (submitted > 0 && succeeded === 0 && downloaded > 0) {
      safeDownloaded = 0;
      warnings.push(
        `第 ${i + 1} 行 (${akId}/${weekLabel}) 成功数为 0 但下载数为 ${downloaded}，已自动修正为 0`
      );
    }

    parsedRows.push({
      ak_id: akId,
      customer_name: customerName,
      bd_name: bdName,
      week_label: weekLabel,
      chars_used: charsUsed,
      video_views: videoViews,
      tasks_submitted: submitted,
      tasks_failed: failed,
      tasks_succeeded: succeeded,
      tasks_downloaded: safeDownloaded,
    });
  }

  if (parsedRows.length === 0) {
    throw new Error("CSV 中未解析出任何有效数据行，请检查格式。");
  }

  const db = getDb();
  const upsertStmt = db.prepare(`
    INSERT INTO api_usage_weekly (
      ak_id, customer_name, bd_name, week_label,
      chars_used, video_views,
      tasks_submitted, tasks_failed, tasks_succeeded, tasks_downloaded
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ak_id, week_label) DO UPDATE SET
      customer_name = excluded.customer_name,
      bd_name = excluded.bd_name,
      chars_used = excluded.chars_used,
      video_views = excluded.video_views,
      tasks_submitted = excluded.tasks_submitted,
      tasks_failed = excluded.tasks_failed,
      tasks_succeeded = excluded.tasks_succeeded,
      tasks_downloaded = excluded.tasks_downloaded
  `);

  db.exec("BEGIN TRANSACTION;");
  try {
    if (mode === "replace") {
      db.exec("DELETE FROM api_usage_weekly;");
    }
    for (const r of parsedRows) {
      upsertStmt.run(
        r.ak_id,
        r.customer_name,
        r.bd_name,
        r.week_label,
        r.chars_used,
        r.video_views,
        r.tasks_submitted,
        r.tasks_failed,
        r.tasks_succeeded,
        r.tasks_downloaded
      );
    }
    db.exec("COMMIT;");
  } catch (err) {
    db.exec("ROLLBACK;");
    throw err;
  }

  const uniqueCustomers = new Set(parsedRows.map((r) => r.ak_id)).size;
  const weeks = Array.from(new Set(parsedRows.map((r) => r.week_label))).sort();

  return {
    importedRows: parsedRows.length,
    uniqueCustomers,
    weeks,
    mode,
    warnings: warnings.slice(0, 10),
  };
}
