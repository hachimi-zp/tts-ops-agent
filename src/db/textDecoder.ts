import fs from "node:fs";

export type DetectedTextEncoding = "utf-8" | "gb18030";

export interface DecodedTextResult {
  text: string;
  encoding: DetectedTextEncoding;
}

/**
 * 智能解码字节流：优先严格 UTF-8（含 BOM 识别），遇到非法 UTF-8 字节自动降级 GB18030（覆盖 GBK/GB2312），
 * 解决国内 Windows Excel 导出 CSV 中文乱码问题。
 */
export function decodeTextBuffer(input: Buffer | Uint8Array): DecodedTextResult {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

  // 检测 UTF-8 BOM
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(3));
    return { text, encoding: "utf-8" };
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { text, encoding: "utf-8" };
  } catch {
    const text = new TextDecoder("gb18030", { fatal: false }).decode(bytes);
    return { text, encoding: "gb18030" };
  }
}

export function readCsvFileSmart(filePath: string): DecodedTextResult {
  const raw = fs.readFileSync(filePath);
  return decodeTextBuffer(raw);
}
