import dotenv from "dotenv";
import path from "node:path";

dotenv.config();

export const config = {
  apiBase: process.env.API_BASE || "https://api.openai.com/v1",
  apiKey: process.env.API_KEY || "",
  model: process.env.MODEL || "gpt-4o-mini",
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH || "./data/tts_ops.db"),
  port: Number(process.env.PORT || 3789),
  feishuWebhookUrl: process.env.FEISHU_WEBHOOK_URL || "",
  feishuVerificationToken: process.env.FEISHU_VERIFICATION_TOKEN || "",
};
