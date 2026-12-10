import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";

dotenv.config();

function resolveDefaultDbPath(): string {
  if (process.env.DB_PATH && process.env.DB_PATH.trim().length > 0) {
    return path.resolve(process.cwd(), process.env.DB_PATH.trim());
  }
  const canonicalPath = path.resolve(process.cwd(), "./data/ops_agent.db");
  const legacyPath = path.resolve(process.cwd(), "./data/tts_ops.db");
  if (!fs.existsSync(canonicalPath) && fs.existsSync(legacyPath)) {
    return legacyPath;
  }
  return canonicalPath;
}

export const config = {
  apiBase: process.env.API_BASE || "https://api.openai.com/v1",
  apiKey: process.env.API_KEY || "",
  model: process.env.MODEL || "gpt-4o-mini",
  dbPath: resolveDefaultDbPath(),
  port: Number(process.env.PORT || 3789),
  feishuWebhookUrl: process.env.FEISHU_WEBHOOK_URL || "",
  feishuVerificationToken: process.env.FEISHU_VERIFICATION_TOKEN || "",
};
