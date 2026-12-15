import { defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { sessionContextForAgent } from "../../sdk/session-context"
import type { AgentLike } from "../../sdk/execution"
import type { OntologyGateway } from "../df-ontology-gateway/index"
import { requireSessionDatasource } from "./datasource"
import { dataToolContext } from "./tool-deps"
import { ok } from "./presenters"

const ALLOWED_DATABASES = new Set(["olist_ods", "olist_dim", "olist_dwd", "olist_dws", "olist_ads"])

interface PhysicalColumn {
  name: string
  type?: string
  ordinal?: number
  partition?: boolean
}

interface PhysicalTable {
  database: string
  table: string
  columns: PhysicalColumn[]
}

interface CatalogPage {
  total?: number
  publishVersion?: number
  list?: Array<{
    entityId: string
    entityType: string
    payload?: Record<string, unknown> | null
  }>
}

const catalogCache = new Map<number, PhysicalTable[]>()

export function isSchemaOnlyExperiment(agent?: AgentLike): boolean {
  try {
    return sessionContextForAgent(agent)?.experimentArm === "schema_only"
  } catch {
    return false
  }
}

export function physicalIdentity(entity: { entityId: string; payload?: Record<string, unknown> | null }): { database: string; table: string; column?: string } | null {
  const payload = entity.payload ?? {}
  const fromPayload = {
    database: String(payload.db ?? payload.rawDb ?? ""),
    table: String(payload.table ?? payload.name ?? ""),
    column: String(payload.column ?? payload.name ?? ""),
  }
  // SourceField payload 只有 column/type；归属库表以稳定 assetId 为准：
  // table:hive/<db>/<table>/<column>
  const match = /^table:hive\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(entity.entityId)
  if (match) {
    return {
      database: fromPayload.database || decodeURIComponent(match[1]),
      table: match[2] ? decodeURIComponent(match[2]) : fromPayload.table,
      ...(match[3] ? { column: fromPayload.column || decodeURIComponent(match[3]) } : {}),
    }
  }
  if (fromPayload.database && fromPayload.table) return fromPayload
  return null
}

async function loadCatalog(client: OntologyGateway["client"], version: number): Promise<PhysicalTable[]> {
  const cached = catalogCache.get(version)
  if (cached) return cached
  const tables = new Map<string, PhysicalTable>()
  for (let offset = 0; ; offset += 100) {
    const page = await client.publishedAssets({
      entityType: "SourceEntity,SourceField",
      publishVersion: version,
      offset,
      limit: 100,
      includePayload: true,
    }) as CatalogPage
    for (const entity of page.list ?? []) {
      const payload = entity.payload ?? {}
      const identity = physicalIdentity(entity)
      if (!identity || !ALLOWED_DATABASES.has(identity.database)) continue
      const { database, table } = identity
      if (entity.entityType === "SourceEntity") {
        if (!table) continue
        const key = `${database}.${table}`
        if (!tables.has(key)) tables.set(key, { database, table, columns: [] })
      } else if (entity.entityType === "SourceField") {
        const column = identity.column ?? ""
        if (!table || !column) continue
        const key = `${database}.${table}`
        const entry = tables.get(key) ?? { database, table, columns: [] }
        if (!entry.columns.some(item => item.name === column)) {
          entry.columns.push({
            name: column,
            ...(typeof payload.type === "string" ? { type: payload.type } : {}),
            ...(typeof payload.ordinal === "number" ? { ordinal: payload.ordinal } : {}),
            ...(payload.isPartition === true ? { partition: true } : {}),
          })
        }
        tables.set(key, entry)
      }
    }
    if ((page.list ?? []).length < 100 || offset + 100 >= Number(page.total ?? 0)) break
  }
  const result = [...tables.values()]
    .map(table => ({ ...table, columns: table.columns.sort((a, b) => (a.ordinal ?? 9999) - (b.ordinal ?? 9999)) }))
    .sort((a, b) => `${a.database}.${a.table}`.localeCompare(`${b.database}.${b.table}`))
  if (result.length === 0) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "E_SCHEMA_BASELINE_EMPTY: 未读取到 olist 物理表目录")
  }
  catalogCache.set(version, result)
  return result
}

/** 实验基线的保守只读形状检查，不是数据库解析器或安全边界。 */
export function assertSingleReadOnlySelect(sql: string): void {
  const withoutLiterals = sql
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/`(?:``|[^`])*`/g, "``")
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim()
  if (!/^(?:select|with)\b/i.test(withoutLiterals)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_SCHEMA_ONLY_READ_ONLY: 仅允许单条 SELECT/WITH 查询")
  }
  if (withoutLiterals.replace(/;\s*$/, "").includes(";")) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_SCHEMA_ONLY_MULTI_STATEMENT: 仅允许单条 SQL")
  }
  const forbidden = /\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|call|dfs|load|export|import|msck|repair)\b/i
  if (forbidden.test(withoutLiterals.replace(/;\s*$/, ""))) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_SCHEMA_ONLY_READ_ONLY: 检测到写/管理语句关键字")
  }
}

export async function runSchemaOnlySql(config: Record<string, unknown> | undefined, sql: string, agent?: AgentLike) {
  const { gateway } = dataToolContext(config, agent)
  const selection = requireSessionDatasource(agent)
  assertSingleReadOnlySelect(sql)
  const execution = await gateway.client.executeSql({
    codeContent: sql,
    codeType: "sql",
    engineType: selection.engineType,
    datasources: [selection.name],
    remark: "data-agent-schema-only-ab",
  })
  return ok({
    mode: "schema_only",
    datasource: selection.name,
    engineType: selection.engineType,
    execution: execution.data ?? {},
    ...(execution.message ? { message: execution.message } : {}),
  })
}

export function createSchemaBaselineTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_schema_catalog",
      description: "受控 schema-only 实验：读取 olist 物理表、字段名与类型；不返回字段注释、指标、关系、清洗或质检规则。可按 database/table 过滤。",
      parameters: objSchema({ database: str, table: str }, []),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { gateway } = dataToolContext(config, exec.agent)
        const version = sessionContextForAgent(exec.agent)?.publishVersion
        if (typeof version !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_SCHEMA_BASELINE_VERSION_REQUIRED: 实验会话必须显式固定结构发布版")
        }
        let tables = await loadCatalog(gateway.client, version)
        const database = typeof args.database === "string" ? args.database.trim() : ""
        const tableFilter = typeof args.table === "string" ? args.table.trim() : ""
        if (database) {
          tables = tables.filter(table => table.database === database)
        }
        if (tableFilter) {
          const wanted = tableFilter.toLowerCase()
          tables = tables.filter(table => table.table.toLowerCase() === wanted || `${table.database}.${table.table}`.toLowerCase() === wanted)
        }
        return ok({ mode: "schema_only", publishVersion: version, tableCount: tables.length, tables })
      },
    }),
  ]
}
