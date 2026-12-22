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

export interface NormalizedPeriod {
  period: string;
  convertedFromDate: boolean;
  isValidIsoWeek: boolean;
}

function buildValidUtcDateMs(year: number, month: number, day: number): number | null {
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

/**
 * 将周期字段标准化为 ISO 周次（YYYY-Www）：
 * - 已是 YYYY-Www / YYYY-Ww 直接规范补零；
 * - 支持自然日期（YYYY-MM-DD、YYYY/M/D、YYYY.M.D、YYYY年M月D日、YYYYMMDD、ISO 时间戳）自动归桶至对应 ISO 周。
 */
export function normalizePeriodLabel(rawPeriod: string): NormalizedPeriod {
  const trimmed = String(rawPeriod || "").trim();
  if (!trimmed) {
    return { period: "", convertedFromDate: false, isValidIsoWeek: false };
  }

  // 1. 标准或单数字 ISO 周次（如 2026-W10 或 2026-W5）
  const looseWeek = /^(\d{4})-?W(\d{1,2})$/i.exec(trimmed);
  if (looseWeek) {
    const formatted = `${looseWeek[1]}-W${looseWeek[2].padStart(2, "0")}`;
    if (parseIsoWeek(formatted)) {
      return { period: formatted, convertedFromDate: false, isValidIsoWeek: true };
    }
  }

  // 2. 分隔符日期（含可选时间部分）：2026-03-08 / 2026/3/8 / 2026.03.08 / 2026年3月8日
  const sepDate =
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[T\s].*)?$/.exec(trimmed);
  if (sepDate) {
    const ms = buildValidUtcDateMs(Number(sepDate[1]), Number(sepDate[2]), Number(sepDate[3]));
    if (ms !== null) {
      return {
        period: utcMsToIsoWeek(ms),
        convertedFromDate: true,
        isValidIsoWeek: true,
      };
    }
  }

  // 3. 8 位紧凑日期：20260308
  const compactDate = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (compactDate) {
    const ms = buildValidUtcDateMs(
      Number(compactDate[1]),
      Number(compactDate[2]),
      Number(compactDate[3])
    );
    if (ms !== null) {
      return {
        period: utcMsToIsoWeek(ms),
        convertedFromDate: true,
        isValidIsoWeek: true,
      };
    }
  }

  return { period: trimmed, convertedFromDate: false, isValidIsoWeek: false };
}

/**
 * 从文件名或 Sheet 名中智能推断默认统计周期（如 机构明细_20261124-1003.xlsx -> 2026-W48，2026-11-23.xlsx -> 2026-W48）
 */
export function inferPeriodFromFileName(fileName: string): string | null {
  const raw = String(fileName || "").trim();
  if (!raw) return null;

  // 1. 显式 ISO 周次（如 2026-W48 或 2026W48）
  const weekMatch = /(\d{4})-?W(\d{1,2})/i.exec(raw);
  if (weekMatch) {
    const norm = normalizePeriodLabel(`${weekMatch[1]}-W${weekMatch[2]}`);
    if (norm.isValidIsoWeek) return norm.period;
  }

  // 2. 分隔符日期（如 2026-11-23 / 2026_11_23 / 2026.11.23 / 2026年11月23日）
  const sepMatch = /(20\d{2})[-_.年](\d{1,2})[-_.月](\d{1,2})/.exec(raw);
  if (sepMatch) {
    const norm = normalizePeriodLabel(`${sepMatch[1]}-${sepMatch[2]}-${sepMatch[3]}`);
    if (norm.isValidIsoWeek) return norm.period;
  }

  // 3. 8 位紧凑日期（如 20261124）
  const compactMatch = /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/.exec(raw);
  if (compactMatch) {
    const norm = normalizePeriodLabel(`${compactMatch[1]}${compactMatch[2]}${compactMatch[3]}`);
    if (norm.isValidIsoWeek) return norm.period;
  }

  return null;
}
