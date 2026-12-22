import { getDb } from "../db/index.js";
import type {
  CustomAlertRule,
  CustomMetricDefinition,
  CustomRuleCondition,
  CustomRuleOperator,
  MetricAggregation,
} from "../types.js";

export const MAX_CUSTOM_METRICS = 6;

const VALID_AGGREGATIONS = new Set<MetricAggregation>(["sum", "avg", "max"]);
const VALID_OPERATORS = new Set<CustomRuleOperator>([
  ">",
  "<",
  ">=",
  "<=",
  "==",
  "delta_up_pct",
  "delta_down_pct",
]);

function sanitizeMetricKey(raw: string): string {
  return String(raw || "").trim().slice(0, 40);
}

export function sanitizeCustomMetricDefinitions(
  items: Array<Partial<CustomMetricDefinition>> | null | undefined
): CustomMetricDefinition[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: CustomMetricDefinition[] = [];

  for (const item of items) {
    const key = sanitizeMetricKey(item.key || item.label || "");
    if (!key) continue;
    const norm = key.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);

    const agg: MetricAggregation = VALID_AGGREGATIONS.has(item.aggregation as MetricAggregation)
      ? (item.aggregation as MetricAggregation)
      : "sum";

    out.push({
      key,
      label: String(item.label || key).trim().slice(0, 40) || key,
      unit: String(item.unit || "").trim().slice(0, 16),
      aggregation: agg,
      showInTable: item.showInTable !== undefined ? Boolean(item.showInTable) : out.length < 3,
    });
    if (out.length >= MAX_CUSTOM_METRICS) break;
  }

  return out;
}

export function getCustomMetricDefinitions(): CustomMetricDefinition[] {
  const db = getDb();
  const row = db
    .prepare("SELECT config_json FROM custom_metric_settings WHERE id = 1")
    .get() as { config_json?: string } | undefined;

  if (!row?.config_json) return [];
  try {
    const parsed = JSON.parse(row.config_json);
    return sanitizeCustomMetricDefinitions(parsed);
  } catch {
    return [];
  }
}

export function saveCustomMetricDefinitions(
  items: Array<Partial<CustomMetricDefinition>>,
  mode: "replace" | "merge" = "replace"
): CustomMetricDefinition[] {
  const incoming = sanitizeCustomMetricDefinitions(items);
  let next: CustomMetricDefinition[];
  if (mode === "merge") {
    const existing = getCustomMetricDefinitions();
    const map = new Map<string, CustomMetricDefinition>();
    for (const m of existing) map.set(m.key.toLowerCase(), m);
    for (const m of incoming) map.set(m.key.toLowerCase(), m);
    next = sanitizeCustomMetricDefinitions(Array.from(map.values()));
  } else {
    next = incoming;
  }

  const db = getDb();
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO custom_metric_settings (id, config_json, updated_at)
    VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      config_json = excluded.config_json,
      updated_at = excluded.updated_at
  `).run(JSON.stringify(next), nowIso);

  return next;
}

export function clearCustomMetricDefinitions(): void {
  const db = getDb();
  db.prepare("DELETE FROM custom_metric_settings WHERE id = 1").run();
}

export function listCustomAlertRules(onlyActive = false): CustomAlertRule[] {
  const db = getDb();
  const rows = (
    onlyActive
      ? db.prepare("SELECT * FROM custom_alert_rules WHERE is_active = 1 ORDER BY id DESC").all()
      : db.prepare("SELECT * FROM custom_alert_rules ORDER BY id DESC").all()
  ) as unknown as Array<{
    id: number;
    name: string;
    severity: string;
    rule_json: string;
    is_active: number;
    created_at: string;
  }>;

  return rows
    .map((r) => {
      let conditions: CustomRuleCondition[] = [];
      let actionNote = "";
      try {
        const parsed = JSON.parse(r.rule_json) as {
          conditions?: CustomRuleCondition[];
          actionNote?: string;
        };
        if (Array.isArray(parsed.conditions)) conditions = parsed.conditions;
        if (typeof parsed.actionNote === "string") actionNote = parsed.actionNote;
      } catch {
        conditions = [];
      }
      const severity: CustomAlertRule["severity"] =
        r.severity === "critical" || r.severity === "info" ? r.severity : "warning";
      return {
        id: r.id,
        name: r.name,
        severity,
        conditions,
        actionNote,
        isActive: r.is_active === 1,
        createdAt: r.created_at,
      };
    })
    .filter((r) => r.conditions.length > 0);
}

export function createCustomAlertRule(input: {
  name: string;
  severity?: "critical" | "warning" | "info";
  conditions: CustomRuleCondition[];
  actionNote?: string;
}): CustomAlertRule {
  const name = String(input.name || "").trim().slice(0, 50);
  if (!name) {
    throw new Error("预警规则名称不能为空（例如：领券未用羊毛号、流量骤降预警）");
  }
  if (!Array.isArray(input.conditions) || input.conditions.length === 0 || input.conditions.length > 2) {
    throw new Error("请配置 1 到 2 个预警条件");
  }

  const sanitizedConds: CustomRuleCondition[] = input.conditions.map((c) => {
    const metricKey = sanitizeMetricKey(c.metricKey);
    if (!metricKey) {
      throw new Error("预警条件缺少指标名称");
    }
    const operator: CustomRuleOperator = VALID_OPERATORS.has(c.operator) ? c.operator : ">";
    const value = Number(c.value);
    if (!Number.isFinite(value)) {
      throw new Error(`指标「${metricKey}」的阈值必须是有效数字`);
    }
    return { metricKey, operator, value };
  });

  const severity: CustomAlertRule["severity"] =
    input.severity === "critical" || input.severity === "info" ? input.severity : "warning";
  const actionNote = String(input.actionNote || "").trim().slice(0, 160);
  const nowIso = new Date().toISOString();

  const db = getDb();
  const res = db
    .prepare(`
      INSERT INTO custom_alert_rules (name, severity, rule_json, is_active, created_at)
      VALUES (?, ?, ?, 1, ?)
    `)
    .run(name, severity, JSON.stringify({ conditions: sanitizedConds, actionNote }), nowIso);

  return {
    id: Number(res.lastInsertRowid),
    name,
    severity,
    conditions: sanitizedConds,
    actionNote,
    isActive: true,
    createdAt: nowIso,
  };
}

export function deleteCustomAlertRule(id: number): boolean {
  const db = getDb();
  const res = db.prepare("DELETE FROM custom_alert_rules WHERE id = ?").run(id);
  return Number(res.changes) > 0;
}

export function formatCustomOperatorLabel(op: CustomRuleOperator): string {
  switch (op) {
    case ">":
      return ">";
    case "<":
      return "<";
    case ">=":
      return "≥";
    case "<=":
      return "≤";
    case "==":
      return "=";
    case "delta_up_pct":
      return "周环比上涨 ≥";
    case "delta_down_pct":
      return "周环比下跌 ≥";
  }
}
