import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { getDb } from "../db/index.js";
import { evaluateEntities } from "../rules/healthClassifier.js";
import { getDomainProfile } from "../rules/domainProfileService.js";
import { getRuleThresholds, listSegmentPolicies } from "../rules/ruleConfigService.js";
import {
  getCustomMetricDefinitions,
  listCustomAlertRules,
} from "../rules/customMetricsService.js";
import { MemoryService, addWeeksToLabel } from "../agent/memoryService.js";
import { OPS_AGENT_TOOLS, executeOpsTool } from "../agent/tools.js";
import { buildOfflineHealthReport, buildOfflineOwnerScripts } from "../llm/client.js";
import type {
  EffectiveTier,
  InspectionResult,
  MemoryRuleRow,
  UsageRow,
} from "../types.js";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {
  name: "ai-ops-agent",
  version: "0.8.0",
};

const MCP_WRITE_TOOLS: McpToolDefinition[] = [
  {
    name: "add_memory_rule",
    description:
      "为指定主体写入跨周期业务记忆规则（宽限期防误杀 grace_period 或 Badcase/高失败干预复测观察 intervention_watch），直接持久化至本地 SQLite。",
    inputSchema: {
      type: "object",
      properties: {
        target_id: {
          type: "string",
          description: "目标主体唯一 ID 或名称（例如 'cust_009' 或 '灰犀牛批量搬运社'）",
        },
        rule_type: {
          type: "string",
          enum: ["grace_period", "intervention_watch"],
          description: "规则类型：grace_period=宽限防误杀，intervention_watch=干预复测观察",
        },
        reason: {
          type: "string",
          description: "业务备注或干预排查说明",
        },
        weeks: {
          type: "integer",
          description: "有效周数（默认 2 周；如已传 valid_until 则以 valid_until 为准）",
        },
        valid_until: {
          type: "string",
          description: "可选：明确截止周期（YYYY-Www）或日期（YYYY-MM-DD）",
        },
        created_by: {
          type: "string",
          description: "可选：录入人标识（默认 mcp_client）",
        },
      },
      required: ["target_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "trigger_inspection",
    description:
      "立即针对本地 SQLite 数据执行一次全链路健康度巡检，持久化巡检任务记录并返回汇总 KPI 与 Markdown 巡检周报。",
    inputSchema: {
      type: "object",
      properties: {
        target_period: {
          type: "string",
          description: "可选：指定巡检周期（如 2026-W10），留空则默认巡检最新周期",
        },
      },
      additionalProperties: false,
    },
  },
];

export function listMcpTools(): McpToolDefinition[] {
  const readTools: McpToolDefinition[] = [];
  for (const t of OPS_AGENT_TOOLS) {
    if (t.type !== "function") continue;
    readTools.push({
      name: t.function.name,
      description: t.function.description || "",
      inputSchema: (t.function.parameters as Record<string, unknown>) || {
        type: "object",
        properties: {},
      },
    });
  }
  return [...readTools, ...MCP_WRITE_TOOLS];
}

function loadLiveEvaluationContext(targetPeriod?: string) {
  const db = getDb();
  const usageRows = db
    .prepare("SELECT * FROM usage_metrics_weekly ORDER BY id ASC, period ASC")
    .all() as unknown as UsageRow[];
  const memoryRules = db
    .prepare("SELECT * FROM memory_rules WHERE is_active = 1 ORDER BY id DESC")
    .all() as unknown as MemoryRuleRow[];
  const thresholds = getRuleThresholds();
  const segmentPolicies = listSegmentPolicies();
  const customMetrics = getCustomMetricDefinitions();
  const customAlertRules = listCustomAlertRules(true);
  const domain = getDomainProfile();
  const { periodLabel, evaluations } = evaluateEntities(
    usageRows,
    memoryRules,
    targetPeriod,
    thresholds,
    domain,
    segmentPolicies,
    customAlertRules
  );
  return {
    periodLabel,
    evaluations,
    thresholds,
    segmentPolicies,
    customMetrics,
    customAlertRules,
    memoryRules,
    domain,
  };
}

function executeMcpTool(
  name: string,
  args: Record<string, unknown>
): { payload: Record<string, unknown>; isError?: boolean } {
  const readToolNames = new Set(
    OPS_AGENT_TOOLS.filter((t) => t.type === "function").map((t) =>
      t.type === "function" ? t.function.name : ""
    )
  );

  if (readToolNames.has(name)) {
    const ctx = loadLiveEvaluationContext();
    const res = executeOpsTool(name, args, {
      periodLabel: ctx.periodLabel,
      evaluations: ctx.evaluations,
      thresholds: ctx.thresholds,
      memoryRules: ctx.memoryRules,
      domain: ctx.domain,
    });
    if (name === "get_rule_thresholds") {
      return {
        payload: {
          ...res,
          segmentPolicies: ctx.segmentPolicies,
          customMetrics: ctx.customMetrics,
          customAlertRules: ctx.customAlertRules,
        },
      };
    }
    return { payload: res };
  }

  if (name === "add_memory_rule") {
    const rawTarget = String(args.target_id || "").trim();
    const reason = String(args.reason || "").trim();
    if (!rawTarget || !reason) {
      return {
        isError: true,
        payload: { ok: false, error: "参数 target_id 和 reason 不能为空" },
      };
    }

    const memory = new MemoryService();
    const known = memory.listKnownEntities();
    const matched =
      known.find((e) => e.id.toLowerCase() === rawTarget.toLowerCase()) ||
      known.find((e) => e.name === rawTarget);

    const targetId = matched?.id || rawTarget;
    const targetName = matched?.name || rawTarget;
    const ruleType =
      args.rule_type === "intervention_watch" ? "intervention_watch" : "grace_period";
    const latestPeriod = memory.getLatestPeriod();
    const weeksNum = Number(args.weeks);
    const weeks =
      Number.isFinite(weeksNum) && weeksNum >= 1 && weeksNum <= 24 ? Math.round(weeksNum) : 2;
    const validUntil =
      typeof args.valid_until === "string" && args.valid_until.trim()
        ? args.valid_until.trim()
        : addWeeksToLabel(latestPeriod, weeks);
    const createdBy =
      typeof args.created_by === "string" && args.created_by.trim()
        ? args.created_by.trim()
        : "mcp_client";

    const savedRule = memory.addRule({
      target_id: targetId,
      target_name: targetName,
      rule_type: ruleType,
      reason,
      valid_until: validUntil,
      created_by: createdBy,
    });

    return {
      payload: {
        ok: true,
        matchedKnownEntity: Boolean(matched),
        savedRule,
      },
    };
  }

  if (name === "trigger_inspection") {
    const targetPeriod =
      typeof args.target_period === "string" && args.target_period.trim()
        ? args.target_period.trim()
        : undefined;
    const ctx = loadLiveEvaluationContext(targetPeriod);
    const overview = executeOpsTool("get_overview_kpi", {}, {
      periodLabel: ctx.periodLabel,
      evaluations: ctx.evaluations,
      thresholds: ctx.thresholds,
      memoryRules: ctx.memoryRules,
      domain: ctx.domain,
    });

    const healthReportMarkdown = buildOfflineHealthReport(
      ctx.periodLabel,
      ctx.evaluations,
      ctx.thresholds,
      ctx.domain
    );
    const ownerScriptsMarkdown = buildOfflineOwnerScripts(
      ctx.periodLabel,
      ctx.evaluations,
      ctx.domain
    );

    const now = new Date();
    const nowIso = now.toISOString();
    const taskId = `task_mcp_${now
      .toISOString()
      .replace(/[-:T.Z]/g, "")
      .slice(0, 14)}_${crypto.randomBytes(3).toString("hex")}`;

    const summaryCounts = (overview.summaryCounts || {}) as Record<EffectiveTier, number>;
    const inspectionResult: InspectionResult = {
      taskId,
      periodLabel: ctx.periodLabel,
      generatedAt: nowIso,
      llmMode: "mock",
      model: "mcp-local-engine",
      domainProfile: ctx.domain,
      totalEntities: ctx.evaluations.length,
      totalUsage: Number(overview.totalUsage || 0),
      totalOutcome: Number(overview.totalOutcome || 0),
      totalSubmitted: Number(overview.totalSubmitted || 0),
      totalFailed: Number(overview.totalFailed || 0),
      totalSucceeded: Number(overview.totalSucceeded || 0),
      totalAdopted: Number(overview.totalAdopted || 0),
      overallFailureRate: Number(overview.overallFailureRatePct || 0),
      overallAdoptionRate: Number(overview.overallAdoptionRatePct || 0),
      summaryCounts,
      evaluations: ctx.evaluations,
      healthReportMarkdown,
      ownerScriptsMarkdown,
    };

    const db = getDb();
    db.prepare(`
      INSERT INTO tasks (id, task_type, payload, status, result_summary, created_at, updated_at)
      VALUES (?, 'weekly_health_audit', ?, 'completed', ?, ?, ?)
    `).run(
      taskId,
      JSON.stringify({ triggerSource: "mcp", targetPeriod: targetPeriod || null }),
      JSON.stringify(inspectionResult),
      nowIso,
      nowIso
    );

    return {
      payload: {
        ok: true,
        taskId,
        periodLabel: ctx.periodLabel,
        overview,
        healthReportMarkdown,
      },
    };
  }

  return {
    isError: true,
    payload: { ok: false, error: `未知的 MCP 工具：${name}` },
  };
}

/**
 * 处理单条 JSON-RPC 2.0 MCP 请求；若为无 id 的 notification 则返回 null
 */
export async function handleMcpRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  try {
    switch (req.method) {
      case "initialize": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: {},
            },
            serverInfo: SERVER_INFO,
          },
        };
      }

      case "notifications/initialized":
      case "notifications/cancelled": {
        return null;
      }

      case "ping": {
        return {
          jsonrpc: "2.0",
          id,
          result: {},
        };
      }

      case "tools/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: listMcpTools(),
          },
        };
      }

      case "tools/call": {
        const params = req.params || {};
        const name = String(params.name || "").trim();
        const rawArgs =
          params.arguments && typeof params.arguments === "object"
            ? (params.arguments as Record<string, unknown>)
            : {};

        if (!name) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Missing required parameter: name" },
          };
        }

        const { payload, isError } = executeMcpTool(name, rawArgs);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(payload, null, 2),
              },
            ],
            ...(isError ? { isError: true } : {}),
          },
        };
      }

      default: {
        if (isNotification) return null;
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Method not found: ${req.method}`,
          },
        };
      }
    }
  } catch (err) {
    if (isNotification) return null;
    const message = err instanceof Error ? err.message : String(err);
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: `Internal error: ${message}`,
      },
    };
  }
}

/**
 * 启动标准 MCP Stdio Server（行分隔 JSON-RPC 2.0，所有诊断日志定向至 stderr 以保持 stdout 洁净）
 */
export function startMcpStdioServer(): void {
  // 防止任何第三方或内部调试日志污染 stdout JSON-RPC 流
  console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(" ")}\n`);
  };
  console.info = console.log;

  // 预热 SQLite schema
  getDb();
  process.stderr.write(
    `[ai-ops-agent MCP] Stdio server ready (protocol ${PROTOCOL_VERSION}, tools=${listMcpTools().length})\n`
  );

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      return;
    }

    void handleMcpRequest(parsed).then((resp) => {
      if (resp) {
        process.stdout.write(`${JSON.stringify(resp)}\n`);
      }
    });
  });

  rl.on("close", () => {
    process.exit(0);
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  startMcpStdioServer();
}
