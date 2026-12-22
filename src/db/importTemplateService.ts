import { getDb } from "./index.js";
import type { CanonicalField } from "./csvImporter.js";
import type { MultiTableJoinStrategy, MultiTableRole } from "./multiTableImporter.js";
import type { CustomMetricColumnConfig, EventPivotConfig } from "../types.js";

export interface ImportTableTemplateConfig {
  tableName: string;
  role: MultiTableRole;
  joinKeyColumn?: string;
  periodColumn?: string;
  defaultPeriod?: string;
  columnMapping?: Partial<Record<CanonicalField, string>>;
  customMetricColumns?: CustomMetricColumnConfig[];
  eventPivot?: EventPivotConfig;
}

export interface ImportTemplate {
  id: number;
  name: string;
  joinStrategy: MultiTableJoinStrategy;
  tables: ImportTableTemplateConfig[];
  updatedAt: string;
}

export function listImportTemplates(): ImportTemplate[] {
  const db = getDb();
  const rows = db
    .prepare("SELECT * FROM import_templates ORDER BY updated_at DESC, id DESC")
    .all() as unknown as Array<{
    id: number;
    name: string;
    join_strategy: string;
    tables_config_json: string;
    updated_at: string;
  }>;

  return rows.map((r) => {
    let tables: ImportTableTemplateConfig[] = [];
    try {
      const parsed = JSON.parse(r.tables_config_json);
      if (Array.isArray(parsed)) tables = parsed;
    } catch {
      tables = [];
    }
    return {
      id: r.id,
      name: r.name,
      joinStrategy: r.join_strategy === "inner" ? "inner" : "fact_left",
      tables,
      updatedAt: r.updated_at,
    };
  });
}

export function saveImportTemplate(input: {
  name: string;
  joinStrategy?: MultiTableJoinStrategy;
  tables: ImportTableTemplateConfig[];
}): ImportTemplate {
  const cleanName = String(input.name || "").trim().slice(0, 60);
  if (!cleanName) {
    throw new Error("模板名称不能为空");
  }
  if (!Array.isArray(input.tables) || input.tables.length === 0) {
    throw new Error("模板至少需要包含 1 张表的映射配置");
  }

  const joinStrategy: MultiTableJoinStrategy =
    input.joinStrategy === "inner" ? "inner" : "fact_left";
  const sanitizedTables: ImportTableTemplateConfig[] = input.tables.map((t) => ({
    tableName: String(t.tableName || "table.csv").trim(),
    role: t.role === "dimension" || t.role === "fact" ? t.role : "auto",
    joinKeyColumn: t.joinKeyColumn?.trim() || undefined,
    periodColumn: t.periodColumn?.trim() || undefined,
    defaultPeriod: t.defaultPeriod?.trim() || undefined,
    columnMapping: t.columnMapping || undefined,
    customMetricColumns:
      Array.isArray(t.customMetricColumns) && t.customMetricColumns.length > 0
        ? t.customMetricColumns
        : undefined,
    eventPivot: t.eventPivot?.enabled ? t.eventPivot : undefined,
  }));

  const db = getDb();
  const nowIso = new Date().toISOString();

  db.prepare(`
    INSERT INTO import_templates (name, join_strategy, tables_config_json, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      join_strategy = excluded.join_strategy,
      tables_config_json = excluded.tables_config_json,
      updated_at = excluded.updated_at
  `).run(cleanName, joinStrategy, JSON.stringify(sanitizedTables), nowIso);

  const saved = db
    .prepare("SELECT * FROM import_templates WHERE name = ?")
    .get(cleanName) as unknown as {
    id: number;
    name: string;
    join_strategy: string;
    tables_config_json: string;
    updated_at: string;
  };

  return {
    id: saved.id,
    name: saved.name,
    joinStrategy: saved.join_strategy === "inner" ? "inner" : "fact_left",
    tables: sanitizedTables,
    updatedAt: saved.updated_at,
  };
}

export function deleteImportTemplate(id: number): boolean {
  const db = getDb();
  const res = db.prepare("DELETE FROM import_templates WHERE id = ?").run(id);
  return Number(res.changes) > 0;
}
