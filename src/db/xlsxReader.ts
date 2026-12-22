import fs from "node:fs";
import zlib from "node:zlib";

export interface XlsxSheetData {
  name: string;
  rows: string[][];
  csvText: string;
}

export interface XlsxSheetMeta {
  name: string;
  targetPath: string;
  uncompressedBytes: number;
}

export interface ParseXlsxOptions {
  /** 仅解析指定名称的 Sheet（精确匹配），留空解析全部 */
  sheetNames?: string[];
  /** 每个 Sheet 最多解析的行数（含表头，留空解析全部行） */
  maxRows?: number;
}

interface ZipEntryMeta {
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const MAX_ZIP_ENTRY_BYTES = 150 * 1024 * 1024; // 支持超大生产报表（单 Sheet XML 最大 150MB）
const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function decodeXmlEntities(str: string): string {
  if (!str || !str.includes("&")) return str;
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

function rowsToCsv(rows: string[][]): string {
  const lines: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let hasContent = false;
    for (let j = 0; j < r.length; j++) {
      if (r[j].trim().length > 0) {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) continue;
    lines.push(r.map(escapeCsvCell).join(","));
  }
  return lines.join("\n");
}

function indexToColLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function excelSerialToIsoDate(serial: number): string {
  const utcMs = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * 轻量零依赖 ZIP 延迟索引器：仅扫描 Central Directory，不提前解压无关文件（如 pivotCache/drawings）
 */
function indexZipEntries(buf: Buffer): Map<string, ZipEntryMeta> {
  if (buf.length < 22) {
    throw new Error("无效的 .xlsx 文件（文件头不完整）。");
  }
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(
      "文件不是有效的 .xlsx（OOXML）格式。若为旧版 .xls（Excel 97-2003 二进制格式），请先在 Excel 中另存为 .xlsx 或 .csv 后再导入。"
    );
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("无法解析 .xlsx ZIP 索引（未找到 EOCD）。");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const index = new Map<string, ZipEntryMeta>();

  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      break;
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const fileName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith("/")) continue;
    index.set(fileName, {
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return index;
}

function inflateZipEntry(
  buf: Buffer,
  index: Map<string, ZipEntryMeta>,
  fileName: string
): Buffer | null {
  const meta = index.get(fileName);
  if (!meta) return null;
  if (meta.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
    throw new Error(
      `.xlsx 内部文件 ${fileName} 解压后（${(meta.uncompressedSize / 1024 / 1024).toFixed(1)}MB）超过 150MB 安全上限`
    );
  }
  const lh = meta.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) {
    return null;
  }
  const localNameLen = buf.readUInt16LE(lh + 26);
  const localExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const rawSlice = buf.subarray(dataStart, dataStart + meta.compressedSize);

  if (meta.method === 0) return rawSlice;
  if (meta.method === 8) return zlib.inflateRawSync(rawSlice);
  return null;
}

function parseXmlAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

/**
 * 线性 indexOf 快速解析 sharedStrings.xml（10 万级字符串 <100ms）
 */
function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let pos = 0;
  while (true) {
    const siStart = xml.indexOf("<si", pos);
    if (siStart === -1) break;
    const siGt = xml.indexOf(">", siStart);
    if (siGt === -1) break;
    if (xml[siGt - 1] === "/") {
      strings.push("");
      pos = siGt + 1;
      continue;
    }
    const siEnd = xml.indexOf("</si>", siGt);
    if (siEnd === -1) break;
    const inner = xml.slice(siGt + 1, siEnd);

    let combined = "";
    let tPos = 0;
    while (true) {
      const tStart = inner.indexOf("<t", tPos);
      if (tStart === -1) break;
      const nextCh = inner[tStart + 2];
      if (nextCh !== ">" && nextCh !== " " && nextCh !== "/") {
        tPos = tStart + 2;
        continue;
      }
      const tGt = inner.indexOf(">", tStart);
      if (tGt === -1) break;
      if (inner[tGt - 1] === "/") {
        tPos = tGt + 1;
        continue;
      }
      const tEnd = inner.indexOf("</t>", tGt);
      if (tEnd === -1) break;
      combined += decodeXmlEntities(inner.slice(tGt + 1, tEnd));
      tPos = tEnd + 4;
    }

    strings.push(combined);
    pos = siEnd + 5;
  }
  return strings;
}

function parseDateStyleIndices(stylesXml: string): Set<number> {
  const customDateFmtIds = new Set<number>();
  const numFmtRe = /<numFmt\b([^>]*?)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = numFmtRe.exec(stylesXml)) !== null) {
    const attrs = parseXmlAttributes(m[1]);
    const id = Number(attrs.numFmtId);
    const code = (attrs.formatCode || "").toLowerCase();
    if (Number.isFinite(id) && /(yyyy|yy).*?(mm|m).*?(dd|d)/.test(code)) {
      customDateFmtIds.add(id);
    }
  }

  const dateStyleIndices = new Set<number>();
  const cellXfsMatch = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(stylesXml);
  if (cellXfsMatch) {
    const xfRe = /<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g;
    let idx = 0;
    let xm: RegExpExecArray | null;
    while ((xm = xfRe.exec(cellXfsMatch[1])) !== null) {
      const attrs = parseXmlAttributes(xm[1]);
      const fmtId = Number(attrs.numFmtId);
      if (BUILTIN_DATE_FMT_IDS.has(fmtId) || customDateFmtIds.has(fmtId)) {
        dateStyleIndices.add(idx);
      }
      idx++;
    }
  }
  return dateStyleIndices;
}

function extractInlineAttr(attr: string, keyPrefix: string): string {
  const idx = attr.indexOf(keyPrefix);
  if (idx === -1) return "";
  const start = idx + keyPrefix.length;
  const end = attr.indexOf('"', start);
  return end === -1 ? "" : attr.slice(start, end);
}

/**
 * 线性 indexOf 高性能工作表解析器（5 万+ 行 / 30MB XML 仅约 200ms）
 */
function parseWorksheetRows(
  sheetXml: string,
  sharedStrings: string[],
  dateStyleIndices: Set<number>,
  maxRows?: number
): string[][] {
  const rows: string[][] = [];
  let rPos = 0;

  while (true) {
    if (maxRows && rows.length >= maxRows) break;
    const rs = sheetXml.indexOf("<row", rPos);
    if (rs === -1) break;
    const afterRow = sheetXml[rs + 4];
    if (afterRow !== " " && afterRow !== ">" && afterRow !== "/") {
      rPos = rs + 4;
      continue;
    }
    const rGt = sheetXml.indexOf(">", rs);
    if (rGt === -1) break;
    if (sheetXml[rGt - 1] === "/") {
      rPos = rGt + 1;
      continue;
    }
    const re = sheetXml.indexOf("</row>", rGt);
    if (re === -1) break;

    const rowCells: string[] = [];
    let cPos = rGt + 1;
    let fallbackColIdx = 0;

    while (cPos < re) {
      const cs = sheetXml.indexOf("<c", cPos);
      if (cs === -1 || cs >= re) break;
      const afterC = sheetXml[cs + 2];
      if (afterC !== " " && afterC !== ">" && afterC !== "/") {
        cPos = cs + 2;
        continue;
      }
      const cGt = sheetXml.indexOf(">", cs);
      if (cGt === -1 || cGt > re) break;
      const selfClose = sheetXml[cGt - 1] === "/";
      const attr = sheetXml.slice(cs + 2, selfClose ? cGt - 1 : cGt);

      let body = "";
      if (selfClose) {
        cPos = cGt + 1;
      } else {
        const ce = sheetXml.indexOf("</c>", cGt);
        if (ce === -1 || ce > re) break;
        body = sheetXml.slice(cGt + 1, ce);
        cPos = ce + 4;
      }

      // 快速提取列索引 r="AB12"
      let colIdx = fallbackColIdx;
      const rVal = extractInlineAttr(attr, 'r="');
      if (rVal) {
        let colNum = 0;
        for (let i = 0; i < rVal.length; i++) {
          const ch = rVal.charCodeAt(i);
          if (ch >= 65 && ch <= 90) {
            colNum = colNum * 26 + (ch - 64);
          } else if (ch >= 97 && ch <= 122) {
            colNum = colNum * 26 + (ch - 96);
          } else {
            break;
          }
        }
        if (colNum > 0) colIdx = colNum - 1;
      }
      fallbackColIdx = colIdx + 1;

      while (rowCells.length <= colIdx) {
        rowCells.push("");
      }

      if (!body) continue;

      const cellType = extractInlineAttr(attr, 't="');
      let value = "";

      if (cellType === "inlineStr") {
        let tPos = 0;
        while (true) {
          const ts = body.indexOf("<t", tPos);
          if (ts === -1) break;
          const tGt = body.indexOf(">", ts);
          if (tGt === -1) break;
          const te = body.indexOf("</t>", tGt);
          if (te === -1) break;
          value += decodeXmlEntities(body.slice(tGt + 1, te));
          tPos = te + 4;
        }
      } else {
        const vs = body.indexOf("<v");
        if (vs !== -1) {
          const vGt = body.indexOf(">", vs);
          const ve = vGt !== -1 ? body.indexOf("</v>", vGt) : -1;
          if (vGt !== -1 && ve !== -1) {
            const rawV = decodeXmlEntities(body.slice(vGt + 1, ve));
            if (cellType === "s") {
              const ssIdx = Number(rawV);
              value = Number.isFinite(ssIdx) ? sharedStrings[ssIdx] ?? "" : "";
            } else if (cellType === "b") {
              value = rawV === "1" ? "TRUE" : "FALSE";
            } else if (cellType === "str" || cellType === "e") {
              value = rawV;
            } else {
              const sVal = extractInlineAttr(attr, 's="');
              const styleIdx = sVal ? Number(sVal) : -1;
              const numVal = Number(rawV);
              if (
                rawV !== "" &&
                Number.isFinite(numVal) &&
                dateStyleIndices.has(styleIdx) &&
                numVal >= 25_569 &&
                numVal <= 73_050
              ) {
                value = excelSerialToIsoDate(numVal);
              } else {
                value = rawV;
              }
            }
          }
        }
      }

      rowCells[colIdx] = value.trim();
    }

    if (rowCells.some((c) => c.length > 0)) {
      rows.push(rowCells);
    }
    rPos = re + 6;
  }

  return rows;
}

function resolveWorkbookSheets(
  buffer: Buffer,
  zipIndex: Map<string, ZipEntryMeta>
): XlsxSheetMeta[] {
  const workbookBuf = inflateZipEntry(buffer, zipIndex, "xl/workbook.xml");
  if (!workbookBuf) {
    throw new Error("无效的 .xlsx 文件：缺少 xl/workbook.xml");
  }

  const workbookXml = workbookBuf.toString("utf8");
  const relsXml = inflateZipEntry(buffer, zipIndex, "xl/_rels/workbook.xml.rels")?.toString("utf8") || "";

  const relMap = new Map<string, string>();
  const relRe = /<Relationship\b([^>]*?)\/>/g;
  let relM: RegExpExecArray | null;
  while ((relM = relRe.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(relM[1]);
    if (attrs.Id && attrs.Target) {
      let target = attrs.Target.replace(/^\/+/, "");
      if (!target.startsWith("xl/")) {
        target = `xl/${target.replace(/^xl\//, "")}`;
      }
      relMap.set(attrs.Id, target);
    }
  }

  const metas: XlsxSheetMeta[] = [];
  const sheetRe = /<sheet\b([^>]*?)\/>/g;
  let sm: RegExpExecArray | null;
  let autoIdx = 1;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(sm[1]);
    const name = attrs.name || `Sheet${autoIdx}`;
    const rId = attrs["r:id"] || "";
    const targetPath = relMap.get(rId) || `xl/worksheets/sheet${autoIdx}.xml`;
    autoIdx++;

    const entry = zipIndex.get(targetPath);
    if (!entry) continue;
    metas.push({
      name,
      targetPath,
      uncompressedBytes: entry.uncompressedSize,
    });
  }

  return metas;
}

/**
 * 极速列出 .xlsx 全部 Sheet 元信息（不解压工作表内容与共享字符串，<10ms）
 */
export function listXlsxSheetMetas(buffer: Buffer): XlsxSheetMeta[] {
  const zipIndex = indexZipEntries(buffer);
  return resolveWorkbookSheets(buffer, zipIndex);
}

/**
 * 解析 .xlsx Buffer，提取指定或全部 Sheet 的二维单元格与标准 CSV 文本（延迟解压 + 零外部依赖）
 */
export function parseXlsxBuffer(
  buffer: Buffer,
  options?: ParseXlsxOptions
): XlsxSheetData[] {
  const zipIndex = indexZipEntries(buffer);
  const allMetas = resolveWorkbookSheets(buffer, zipIndex);

  const filterSet =
    options?.sheetNames && options.sheetNames.length > 0
      ? new Set(options.sheetNames)
      : null;
  const targetMetas = filterSet
    ? allMetas.filter((m) => filterSet.has(m.name))
    : allMetas;

  if (targetMetas.length === 0) {
    if (filterSet) {
      throw new Error(
        `未找到指定 Sheet（${Array.from(filterSet).join(", ")}），可选 Sheet：${allMetas
          .map((m) => m.name)
          .join(", ")}`
      );
    }
    throw new Error(".xlsx 文件中未解析到任何有效工作表（Sheet）。");
  }

  const sharedStringsXml =
    inflateZipEntry(buffer, zipIndex, "xl/sharedStrings.xml")?.toString("utf8") || "";
  const stylesXml =
    inflateZipEntry(buffer, zipIndex, "xl/styles.xml")?.toString("utf8") || "";

  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];
  const dateStyleIndices = stylesXml ? parseDateStyleIndices(stylesXml) : new Set<number>();

  const sheets: XlsxSheetData[] = [];
  for (const meta of targetMetas) {
    const sheetBuf = inflateZipEntry(buffer, zipIndex, meta.targetPath);
    if (!sheetBuf) continue;
    const rows = parseWorksheetRows(
      sheetBuf.toString("utf8"),
      sharedStrings,
      dateStyleIndices,
      options?.maxRows
    );
    sheets.push({
      name: meta.name,
      rows,
      csvText: rowsToCsv(rows),
    });
  }

  if (sheets.length === 0) {
    throw new Error(".xlsx 文件中未解析到任何有效工作表（Sheet）。");
  }

  return sheets;
}

export function readXlsxFile(filePath: string, options?: ParseXlsxOptions): XlsxSheetData[] {
  const buf = fs.readFileSync(filePath);
  return parseXlsxBuffer(buf, options);
}

// =========================================================================
// 轻量零依赖 .xlsx 构建器（主要用于测试及本地多 Sheet 样例导出）
// =========================================================================

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(files: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const compressed = zlib.deflateRawSync(file.content);
    const fileCrc = crc32(file.content);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(file.content.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(file.content.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function buildMinimalXlsxBuffer(
  sheets: Array<{ name: string; rows: Array<Array<string | number>> }>
): Buffer {
  const sharedStrings: string[] = [];
  const ssIndexMap = new Map<string, number>();

  const getSsIdx = (str: string): number => {
    const existing = ssIndexMap.get(str);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(str);
    ssIndexMap.set(str, idx);
    return idx;
  };

  const sheetFiles: Array<{ name: string; content: Buffer }> = [];
  const wbSheetsXml: string[] = [];
  const wbRelsXml: string[] = [];

  sheets.forEach((sheet, idx) => {
    const sheetNum = idx + 1;
    const rId = `rId${sheetNum}`;
    wbSheetsXml.push(
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${sheetNum}" r:id="${rId}"/>`
    );
    wbRelsXml.push(
      `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`
    );

    const rowsXml = sheet.rows
      .map((row, rIdx) => {
        const rowNum = rIdx + 1;
        const cellsXml = row
          .map((val, cIdx) => {
            const ref = `${indexToColLetters(cIdx)}${rowNum}`;
            if (typeof val === "number") {
              return `<c r="${ref}"><v>${val}</v></c>`;
            }
            const ssIdx = getSsIdx(String(val));
            return `<c r="${ref}" t="s"><v>${ssIdx}</v></c>`;
          })
          .join("");
        return `<row r="${rowNum}">${cellsXml}</row>`;
      })
      .join("");

    const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`;
    sheetFiles.push({
      name: `xl/worksheets/sheet${sheetNum}.xml`,
      content: Buffer.from(sheetXml, "utf8"),
    });
  });

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${wbSheetsXml.join("")}</sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRelsXml.join("")}<Relationship Id="rIdSS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  const ssXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStrings
    .map((s) => `<si><t>${escapeXml(s)}</t></si>`)
    .join("")}</sst>`;

  return buildZipBuffer([
    { name: "xl/workbook.xml", content: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", content: Buffer.from(relsXml, "utf8") },
    { name: "xl/sharedStrings.xml", content: Buffer.from(ssXml, "utf8") },
    ...sheetFiles,
  ]);
}
