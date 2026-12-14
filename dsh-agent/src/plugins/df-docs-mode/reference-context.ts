/** docs 预检引用上下文：仓库 DDL 产物 + 已发布本体表、字段、维度与业务域。 */
import fs from "node:fs"
import path from "node:path"
import { buildTaskPackage } from "../../core/code/task-package"
import type { OntologyClient } from "../../core/gateway/client"
import type { PreflightReferenceContext } from "../../core/design-doc-model/preflight"
import { formatForeignKeySpec, parseEngineConstraints } from "../../core/protocol/ddl-constraints"
import type { VdsStore } from "../../core/vds/store"

/** 解析 CREATE TABLE 的列名（含 PARTITIONED BY 的分区列）。 */
export function ddlColumns(ddl: string): string[] {
  const columns = new Set<string>()
  const body = ddl.match(/CREATE\s+TABLE[^(]*\(([\s\S]*?)\n\)/i)?.[1] ?? ""
  for (const line of body.split("\n")) {
    if (line.trimStart().startsWith("--")) continue
    const name = line.match(/^\s+([a-z_][a-z0-9_]*)\s+[A-Za-z]/i)?.[1]
    if (name) columns.add(name.toLowerCase())
  }
  const partition = ddl.match(/PARTITIONED\s+BY\s*\(([^)]*)\)/i)?.[1] ?? ""
  for (const part of partition.split(",")) {
    const name = part.trim().match(/^([a-z_][a-z0-9_]*)/i)?.[1]
    if (name) columns.add(name.toLowerCase())
  }
  return [...columns]
}

/**
 * 解析建表语句里的约束声明：主键/外键/业务域/表类型。
 * 语义与引擎无关，写法按引擎（Hive TBLPROPERTIES / Doris PROPERTIES /
 * MySQL·PG 原生约束 + COMMENT JSON / ClickHouse ORDER BY + COMMENT）解析。
 */
export function ddlConstraints(engine: string, ddl: string) {
  const parsed = parseEngineConstraints(engine, ddl)
  return {
    ...(parsed.primaryKey.length ? { primaryKey: parsed.primaryKey.join(",") } : {}),
    ...(parsed.tableType ? { tableType: parsed.tableType } : {}),
    ...(parsed.businessDomains.length ? { businessDomains: parsed.businessDomains } : {}),
    ...(parsed.foreignKeys.length ? { foreignKeys: parsed.foreignKeys.map(formatForeignKeySpec) } : {}),
  }
}

/**
 * 仓库内 DDL 产物：表名清单 + 每张表的列清单。
 * 列清单用于字段级存在性校验（`qualityMappings.targetField` 必须真在表里）。
 */
export function scanDdl(root: string): {
  tables: string[]
  tableFields: Record<string, string[]>
  tableDdlProperties: Record<string, ReturnType<typeof ddlConstraints>>
} {
  const tableFields: Record<string, string[]> = {}
  const tableDdlProperties: Record<string, ReturnType<typeof ddlConstraints>> = {}
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(absolute, depth + 1); continue }
      if (!entry.name.endsWith(".ddl.sql")) continue
      const table = entry.name.slice(0, -".ddl.sql".length)
      const text = fs.readFileSync(absolute, "utf8")
      // 引擎取自路径 `ddl/<engine>/<layer>/<table>.ddl.sql`；取不到时按 hive 兜底
      const engine = path.basename(path.dirname(path.dirname(absolute))) || "hive"
      tableFields[table] = ddlColumns(text)
      tableDdlProperties[table] = ddlConstraints(engine, text)
    }
  }
  for (const name of ["ddl", "sql"]) walk(path.join(root, name), 0)
  return { tables: Object.keys(tableFields), tableFields, tableDdlProperties }
}

/** 已发布字段资产并进列清单：entityId 形如 table:<cluster>/<db>/<table>/<field>。 */
export function mergePublishedFields(
  base: Record<string, string[]>,
  fields: Array<{ entityId: string; payload?: unknown }>,
): Record<string, string[]> {
  const merged: Record<string, string[]> = { ...base }
  for (const field of fields) {
    const segments = String(field.entityId ?? "").split("/").filter(Boolean)
    if (segments.length < 2) continue
    const name = segments[segments.length - 1] ?? ""
    const table = segments[segments.length - 2] ?? ""
    if (!name || !table) continue
    const payload = (field.payload ?? {}) as Record<string, unknown>
    const column = String(payload["name"] ?? payload["field"] ?? payload["columnName"] ?? name).toLowerCase()
    const list = new Set(merged[table] ?? [])
    list.add(column)
    merged[table] = [...list]
  }
  return merged
}

export interface DocsReferenceContextDependencies {
  store: VdsStore
  client: OntologyClient
}

/** 预检 ground truth：已发布表/维度快照；后端不可达时返回 undefined（降级为模型内校验）。 */
export async function preflightReferenceContext(
  { store, client }: DocsReferenceContextDependencies,
  root: string,
  docPath: string,
): Promise<PreflightReferenceContext | undefined> {
  const artifacts = scanDdl(root)
  // 已注册业务域：DDL 的 business_domains 只能是清单内的值；后端不可达时降级为只校验非空。
  let registeredDomains: string[] = []
  try {
    const snapshot = await client.publishedAll({ entityType: "BusinessDomain", includePayload: true })
    registeredDomains = snapshot.list
      .map(row => String((row.payload as Record<string, unknown> | null | undefined)?.["code"] ?? (row.payload as Record<string, unknown> | null | undefined)?.["domainCode"] ?? "").trim())
      .filter(Boolean)
  } catch {
    registeredDomains = []
  }
  try {
    const pack = await buildTaskPackage(store, client, { task: `preflight ${docPath}`, workspaceRoot: root })
    return {
      publishedTables: pack.entities.tables
        .map(table => String((table.payload as Record<string, unknown> | null | undefined)?.["table"] ?? ""))
        .filter(Boolean),
      publishedDimensions: pack.entities.dimensions
        .map(dimension => String((dimension.payload as Record<string, unknown> | null | undefined)?.["name"] ?? dimension.entityId.split("/").at(-1) ?? ""))
        .filter(Boolean),
      artifactTables: artifacts.tables,
      tableDdlProperties: artifacts.tableDdlProperties,
      ...(registeredDomains.length ? { registeredDomains } : {}),
      // 本地 DDL 列 + 已发布 SourceField 合并：后端有字段资产时以更全的一份为准。
      tableFields: mergePublishedFields(artifacts.tableFields, pack.entities.fields),
    }
  } catch {
    return undefined
  }
}
