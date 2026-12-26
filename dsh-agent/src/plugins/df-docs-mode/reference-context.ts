/** docs 预检引用上下文：仓库 DDL 产物 + 已发布语义规约表、字段、维度与业务域。 */
import fs from "node:fs"
import path from "node:path"
import { normalizeValueDomainName } from "@dataforge/contracts"
import { buildTaskPackage } from "../../core/code/task-package"
import type { SemspecClient, SemspecEntityVO } from "../../core/gateway/client"
import type {
  CanonicalFieldsConfig,
  PreflightReferenceContext,
  PublishedSourceFieldInfo,
  PublishedValueDomainInfo,
} from "../../core/design-doc-model/preflight"
import { formatForeignKeySpec, parseEngineConstraints } from "../../core/protocol/ddl-constraints"
import type { VdsStore } from "../../core/vds/store"

/** 提取 CREATE TABLE 的列定义括号正文（支持单行/多行、引号内括号不配对）。 */
function createTableBody(ddl: string): string {
  const header = /CREATE\s+(?:EXTERNAL\s+)?TABLE\b[^(]*\(/i.exec(ddl)
  if (!header) return ""
  const start = (header.index ?? 0) + header[0].length
  let depth = 1
  let quote = ""
  for (let i = start; i < ddl.length; i += 1) {
    const ch = ddl[i]!
    if (quote) {
      if (ch === quote) {
        if (ddl[i + 1] === quote) {
          i += 1
          continue
        }
        quote = ""
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch
      continue
    }
    if (ch === "(") depth += 1
    else if (ch === ")") {
      depth -= 1
      if (depth === 0) return ddl.slice(start, i)
    }
  }
  return ""
}

const DDL_CONSTRAINT_LINE = /^(?:PRIMARY\s+KEY|UNIQUE(?:\s+(?:KEY|INDEX))?|FOREIGN\s+KEY|CONSTRAINT|KEY\s*\(|INDEX\s*\(|FULLTEXT\s+KEY|SPATIAL\s+KEY|CHECK\s*\(|WATERMARK\s+FOR|PERIOD\s+FOR)\b/i

/** 解析 CREATE TABLE 的列名（支持各引擎反引号/双引号列名，含 PARTITIONED BY 的分区列）。 */
export function ddlColumns(ddl: string): string[] {
  const columns = new Set<string>()
  const body = createTableBody(ddl)
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim().replace(/,$/, "")
    if (!line || line.startsWith("--") || line.startsWith("/*")) continue
    if (DDL_CONSTRAINT_LINE.test(line)) continue
    const name = line.match(/^[`"\[]?([a-z_][a-z0-9_]*)[`"\]]?\s+[A-Za-z]/i)?.[1]
    if (name) columns.add(name.toLowerCase())
  }
  const partition = ddl.match(/PARTITIONED\s+BY\s*\(([^)]*)\)/i)?.[1] ?? ""
  for (const part of partition.split(",")) {
    const name = part.trim().match(/^[`"\[]?([a-z_][a-z0-9_]*)/i)?.[1]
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
 * 仓库内 DDL 产物：表名清单 + 每张表的列清单 + 每张表声明的真实数据库名。
 * 列清单用于字段级存在性校验（`qualityMappings.targetField` 必须真在表里）。
 */
export function scanDdl(root: string): {
  tables: string[]
  tableFields: Record<string, string[]>
  tableDdlProperties: Record<string, ReturnType<typeof ddlConstraints>>
  tableDatabases: Record<string, string>
} {
  const tableFields: Record<string, string[]> = {}
  const tableDdlProperties: Record<string, ReturnType<typeof ddlConstraints>> = {}
  const tableDatabases: Record<string, string> = {}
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
      if (!/\.sql$/i.test(entry.name)) continue
      const text = fs.readFileSync(absolute, "utf8")
      // 引擎取自路径 `ddl/<engine>/...` 或 `sql/<engine>/...`；取不到时按 hive 兜底。
      const segments = path.relative(root, absolute).split(path.sep)
      const engineSegment = segments.length >= 3 && ["ddl", "sql"].includes(segments[0] ?? "") ? segments[1] : ""
      const engine = engineSegment && /^[a-z0-9_-]+$/i.test(engineSegment) ? engineSegment.toLowerCase() : "hive"
      const createRe = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?\.[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/gi
      const matches = [...text.matchAll(createRe)]
      if (matches.length > 0) {
        // 兼容旧式单文件多表 DDL（如 ddl/<engine>/<域>_<层>.sql 与 olist_ods.sql）；新规范为一表一文件 ddl/<engine>/<库名>/<表名>.sql。
        for (let index = 0; index < matches.length; index += 1) {
          const match = matches[index]!
          const start = match.index ?? 0
          const end = matches[index + 1]?.index ?? text.length
          const statement = text.slice(start, end)
          const database = String(match[1] ?? "").toLowerCase()
          const table = String(match[2] ?? "").toLowerCase()
          if (!table) continue
          tableFields[table] = ddlColumns(statement)
          tableDdlProperties[table] = ddlConstraints(engine, statement)
          if (database) tableDatabases[table] = database
        }
        continue
      }
      if (!entry.name.endsWith(".ddl.sql")) continue
      // 兼容旧式单表 DDL（CREATE TABLE 未写库前缀，表名取文件名）。
      const table = entry.name.slice(0, -".ddl.sql".length).toLowerCase()
      tableFields[table] = ddlColumns(text)
      tableDdlProperties[table] = ddlConstraints(engine, text)
    }
  }
  for (const name of ["ddl", "sql"]) walk(path.join(root, name), 0)
  return { tables: Object.keys(tableFields), tableFields, tableDdlProperties, tableDatabases }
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
  client: SemspecClient
  /**
   * canonical_fields 配置快照（维度概念 → 标准字段清单）。
   * 显式注入覆盖（测试/部署配置）；缺省时调用后端 `GET /semspec/ask-data/canonical-fields`。
   */
  canonicalFields?: CanonicalFieldsConfig
}

function relationText(value: unknown): string {
  if (Array.isArray(value)) {
    return String(value.find(item => typeof item === 'string' && item.trim()) ?? "").trim()
  }
  return typeof value === "string" ? value.trim() : ""
}

function sourceFieldInfoOf(field: SemspecEntityVO): PublishedSourceFieldInfo | undefined {
  const payload = (field.payload ?? {}) as Record<string, unknown>
  const relations = (field.relations ?? {}) as Record<string, unknown>
  const rawConstraints = payload["constraints"] && typeof payload["constraints"] === "object"
    ? payload["constraints"] as Record<string, unknown>
    : undefined
  const constraints = rawConstraints
    ? {
        ...(rawConstraints["physical"] && typeof rawConstraints["physical"] === "object"
          ? { physical: rawConstraints["physical"] as Record<string, unknown> }
          : {}),
        ...(rawConstraints["declared"] && typeof rawConstraints["declared"] === "object"
          ? { declared: rawConstraints["declared"] as Record<string, unknown> }
          : {}),
      }
    : undefined
  const type = String(payload["type"] ?? payload["columnType"] ?? "").trim()
  const name = String(payload["name"] ?? "").trim()
  const remark = String(payload["remark"] ?? payload["comment"] ?? "").trim()
  const aliases = Array.isArray(payload["aliases"])
    ? payload["aliases"].map(value => String(value ?? "").trim()).filter(Boolean)
    : []
  const parentField = relationText(relations["parentField"])
  const usesValueDomain = relationText(relations["usesValueDomain"])
  const inlineValueDomain = Boolean(payload["valueDomain"] && typeof payload["valueDomain"] === "object")
  if (!type && !constraints && !parentField && !usesValueDomain && !inlineValueDomain
    && !name && !remark && aliases.length === 0) return undefined
  return {
    ...(name ? { name } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(remark ? { remark } : {}),
    ...(type ? { type } : {}),
    ...(constraints && (constraints.physical || constraints.declared) ? { constraints } : {}),
    ...(parentField ? { parentField } : {}),
    ...(usesValueDomain ? { usesValueDomain } : {}),
    ...(inlineValueDomain ? { inlineValueDomain: true } : {}),
  }
}

/** 预检 ground truth：已发布表/字段/值域快照；后端不可达时返回 undefined（降级为模型内校验）。 */
export async function preflightReferenceContext(
  { store, client, canonicalFields: injectedCanonicalFields }: DocsReferenceContextDependencies,
  root: string,
  docPath: string,
): Promise<PreflightReferenceContext | undefined> {
  const artifacts = scanDdl(root)
  // 维度标准字段配置：优先使用显式注入（测试/部署配置），否则调用后端 canonical-fields 接口；
  // 接口不可用或返回非法时不伪造空配置，交由 preflight 报 canonical-fields-unavailable 阻断。
  let canonicalFields = injectedCanonicalFields
  if (!canonicalFields) {
    try {
      const config = await client.canonicalFields()
      canonicalFields = { dimensions: config.dimensions }
    } catch {
      canonicalFields = undefined
    }
  }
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
    const sourceFields: Record<string, PublishedSourceFieldInfo> = {}
    for (const field of pack.entities.fields) {
      const entityId = String(field.entityId ?? "").trim()
      if (!entityId) continue
      const info = sourceFieldInfoOf(field)
      if (info) sourceFields[entityId] = info
      else sourceFields[entityId] = {}
    }
    const publishedValueDomains: Record<string, PublishedValueDomainInfo> = {}
    const tableDatabases: Record<string, string> = { ...artifacts.tableDatabases }
    for (const table of pack.entities.tables) {
      const payload = (table.payload ?? {}) as Record<string, unknown>
      const tableName = String(payload["table"] ?? "").trim().toLowerCase()
      const database = String(payload["db"] ?? payload["database"] ?? "").trim().toLowerCase()
      if (tableName && database) tableDatabases[tableName] = database
    }
    try {
      const snapshot = await client.publishedAll({
        entityType: "ValueDomain",
        includePayload: true,
        ...(pack.baseline?.publishVersion ? { publishVersion: pack.baseline.publishVersion } : {}),
      })
      for (const row of snapshot.list) {
        const payload = (row.payload ?? {}) as Record<string, unknown>
        const rawName = String(payload["name"] ?? row.entityId.replace(/^valuedomain:/i, "") ?? "").trim()
        if (!rawName) continue
        publishedValueDomains[normalizeValueDomainName(rawName)] = {
          name: rawName,
          ...(typeof payload["label"] === "string" ? { label: payload["label"] } : {}),
          ...(typeof payload["valueType"] === "string" ? { valueType: payload["valueType"] } : {}),
          ...(Array.isArray(payload["values"]) ? { values: payload["values"] } : {}),
        }
      }
    } catch {
      // 值域快照不可用时不阻断，仅跳过已发布值域冲突校验。
    }
    return {
      // 维度标准字段配置：来自显式注入或后端 `GET /semspec/ask-data/canonical-fields`；
      // 接口不可用/返回非法时不注入 canonicalFields，preflight 报 canonical-fields-unavailable 并阻断定稿。
      ...(canonicalFields ? { canonicalFields } : {}),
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
      sourceFields,
      tableDatabases,
      ...(Object.keys(publishedValueDomains).length ? { publishedValueDomains } : {}),
    }
  } catch {
    // 后端发布快照不可达：若已拿到 canonical_fields 配置（注入或 canonical-fields 接口），
    // 仍返回最小上下文让 preflight 完成标准字段校验；其余引用真实性校验按无 ground truth 降级。
    return canonicalFields ? { canonicalFields } : undefined
  }
}
