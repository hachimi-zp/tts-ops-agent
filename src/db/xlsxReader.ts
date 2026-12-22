import fs from "node:fs";
import zlib from "node:zlib";

export interface XlsxSheetData {
  name: string;
  rows: string[][];
  csvText: string;
}

const MAX_ZIP_ENTRY_BYTES = 30 * 1024 * 1024;
const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function decodeXmlEntities(str: string): string {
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
  return rows
    .filter((r) => r.some((cell) => cell.trim().length > 0))
    .map((r) => r.map(escapeCsvCell).join(","))
    .join("\n");
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  return idx - 1;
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
  // Excel 1900 日期系统基准（含 1900 闰年兼容偏移）：1899-12-30 UTC
  const utcMs = Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000;
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * 轻量零依赖 ZIP 读取器（解析 EOCD + Central Directory + Local Header）
 */
function unzipEntries(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22) {
    throw new Error("无效的 .xlsx 文件（文件头不完整）。");
  }
  // 校验 ZIP 签名 PK\x03\x04 或 PK\x05\x06
  if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(
      "文件不是有效的 .xlsx（OOXML）格式。若为旧版 .xls（Excel 97-2003 二进制格式），请先在 Excel 中另存为 .xlsx 或 .csv 后再导入。"
    );
  }

  // 从文件尾向前回溯查找 EOCD 签名 0x06054b50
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
  const entries = new Map<string, Buffer>();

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
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`.xlsx 内部文件 ${fileName} 解压后超过 30MB 安全上限`);
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      continue;
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      entries.set(fileName, rawSlice);
    } else if (method === 8) {
      entries.set(fileName, zlib.inflateRawSync(rawSlice));
    }
  }

  return entries;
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

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    let combined = "";
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) {
      combined += decodeXmlEntities(tm[1]);
    }
    strings.push(combined);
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

function parseWorksheetRows(
  sheetXml: string,
  sharedStrings: string[],
  dateStyleIndices: Set<number>
): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;

  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowContent = rm[1];
    const rowCells: string[] = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm: RegExpExecArray | null;
    let fallbackColIdx = 0;

    while ((cm = cellRe.exec(rowContent)) !== null) {
      const attrs = parseXmlAttributes(cm[1]);
      const body = cm[2] || "";
      const refMatch = /^([A-Za-z]+)\d+$/.exec(attrs.r || "");
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : fallbackColIdx;
      fallbackColIdx = colIdx + 1;

      while (rowCells.length <= colIdx) {
        rowCells.push("");
      }

      const cellType = attrs.t || "";
      let value = "";

      if (cellType === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(body)) !== null) {
          value += decodeXmlEntities(tm[1]);
        }
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        if (cellType === "s") {
          const ssIdx = Number(rawV);
          value = Number.isFinite(ssIdx) ? sharedStrings[ssIdx] ?? "" : "";
        } else if (cellType === "b") {
          value = rawV === "1" ? "TRUE" : "FALSE";
        } else if (cellType === "str" || cellType === "e") {
          value = rawV;
        } else {
          // 数值或 Excel 序列日期
          const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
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

      rowCells[colIdx] = value.trim();
    }

    if (rowCells.some((c) => c.length > 0)) {
      rows.push(rowCells);
    }
  }

  return rows;
}

/**
 * 解析 .xlsx Buffer，提取全部 Sheet 名称、二维单元格与标准 CSV 文本（零外部依赖）
 */
export function parseXlsxBuffer(buffer: Buffer): XlsxSheetData[] {
  const entries = unzipEntries(buffer);
  const workbookBuf = entries.get("xl/workbook.xml");
  if (!workbookBuf) {
    throw new Error("无效的 .xlsx 文件：缺少 xl/workbook.xml");
  }

  const workbookXml = workbookBuf.toString("utf8");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8") || "";
  const sharedStringsXml = entries.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  const stylesXml = entries.get("xl/styles.xml")?.toString("utf8") || "";

  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];
  const dateStyleIndices = stylesXml ? parseDateStyleIndices(stylesXml) : new Set<number>();

  // 解析 rId -> target 路径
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

  const sheets: XlsxSheetData[] = [];
  const sheetRe = /<sheet\b([^>]*?)\/>/g;
  let sm: RegExpExecArray | null;
  let autoIdx = 1;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(sm[1]);
    const sheetName = attrs.name || `Sheet${autoIdx}`;
    const rId = attrs["r:id"] || "";
    const sheetPath = relMap.get(rId) || `xl/worksheets/sheet${autoIdx}.xml`;
    autoIdx++;

    const sheetBuf = entries.get(sheetPath);
    if (!sheetBuf) continue;
    const rows = parseWorksheetRows(sheetBuf.toString("utf8"), sharedStrings, dateStyleIndices);
    sheets.push({
      name: sheetName,
      rows,
      csvText: rowsToCsv(rows),
    });
  }

  if (sheets.length === 0) {
    throw new Error(".xlsx 文件中未解析到任何有效工作表（Sheet）。");
  }

  return sheets;
}

export function readXlsxFile(filePath: string): XlsxSheetData[] {
  const buf = fs.readFileSync(filePath);
  return parseXlsxBuffer(buf);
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
