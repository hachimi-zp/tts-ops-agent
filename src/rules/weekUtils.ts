const MS_PER_DAY = 86_400_000;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const ISO_WEEK_RE = /^(\d{4})-W(\d{2})$/;

export interface IsoWeekParts {
  year: number;
  week: number;
}

export interface IsoWeekRange {
  startUtcMs: number;
  endUtcMs: number;
}

/**
 * 将 UTC 时间戳格式化为 ISO-8601 周次（YYYY-Www）
 */
export function utcMsToIsoWeek(utcMs: number): string {
  const d = new Date(utcMs);
  const dow = d.getUTCDay() || 7; // Mon=1 .. Sun=7
  // 移至当周周四，周四所在的年份即 ISO 周年份
  d.setUTCDate(d.getUTCDate() + 4 - dow);
  const isoYear = d.getUTCFullYear();
  const yearStartMs = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.ceil(((d.getTime() - yearStartMs) / MS_PER_DAY + 1) / 7);
  return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

/**
 * 解析并校验标准 ISO-8601 周次字符串（支持 52/53 周合法性校验）
 */
export function parseIsoWeek(weekLabel: string): IsoWeekParts | null {
  const match = ISO_WEEK_RE.exec(weekLabel.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) return null;

  const range = computeUncheckedRange(year, week);
  if (utcMsToIsoWeek(range.startUtcMs) !== `${year}-W${String(week).padStart(2, "0")}`) {
    return null;
  }
  return { year, week };
}

function computeUncheckedRange(year: number, week: number): IsoWeekRange {
  // ISO 第 1 周必包含 1 月 4 日
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Dow = jan4.getUTCDay() || 7;
  const week1MondayMs = Date.UTC(year, 0, 4 - (jan4Dow - 1));
  const startUtcMs = week1MondayMs + (week - 1) * MS_PER_WEEK;
  const endUtcMs = startUtcMs + MS_PER_WEEK - 1;
  return { startUtcMs, endUtcMs };
}

/**
 * 获取指定 ISO 周次的 UTC 起止时间戳（周一 00:00:00.000Z ~ 周日 23:59:59.999Z）
 */
export function isoWeekToDateRange(weekLabel: string): IsoWeekRange | null {
  const parts = parseIsoWeek(weekLabel);
  if (!parts) return null;
  return computeUncheckedRange(parts.year, parts.week);
}

/**
 * ISO 周次精确加减（自动兼容 52 周与 53 周跨年，例如 2026-W52 + 2 => 2027-W01）
 */
export function addIsoWeeks(baseWeek: string, deltaWeeks: number): string {
  const range = isoWeekToDateRange(baseWeek);
  if (!range) return baseWeek;
  return utcMsToIsoWeek(range.startUtcMs + deltaWeeks * MS_PER_WEEK);
}

/**
 * 判断 currWeek 是否严格为 prevWeek 的下一周（防止缺周数据被误判为连续周）
 */
export function isNextIsoWeek(prevWeek: string, currWeek: string): boolean {
  const prevRange = isoWeekToDateRange(prevWeek);
  const currRange = isoWeekToDateRange(currWeek);
  if (!prevRange || !currRange) return false;
  return currRange.startUtcMs - prevRange.startUtcMs === MS_PER_WEEK;
}
