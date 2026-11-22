/**
 * 只读元数据访问（设计文档 3.1A / 5.1 / 5.3）。
 *
 * 复用 DataForge 后端已有的只读接口：
 * - GET /api/metadata/table/columns?databaseName=&tableName=
 * - GET /api/metadata/agent/table-detail?databaseName=&tableName=
 * - GET /api/metadata/tables
 * 认证经 DATAFORGE_AUTH_TOKEN 注入；宿主经 DATAFORGE_API_HOST 注入。
 * 不可达/无权限不是“通过”，而是 unverified（M01/M03），由 Gate 决定是否 --force。
 */
import { CATALOG_LAYER_ENGINE, CODES, LIMITS, splitFqn } from "./constants"
import type { Contract, Finding } from "./schema"

export type MetaStatus = "ok" | "auth" | "not_found" | "bad_request" | "unavailable"

export type MetaResult<T> = {
  status: MetaStatus
  data?: T
  error?: string
  url?: string
}

export type MetaColumn = {
  columnName: string
  columnType?: string
  columnComment?: string
  isPartition?: number | boolean
  isPrimaryKey?: number | boolean
  nullable?: number | boolean
}

function baseUrl(): string | null {
  const host = process.env.DATAFORGE_API_HOST?.trim()
  if (!host) return null
  return host.replace(/\/$/, "")
}

export function metadataAvailable(): boolean {
  return Boolean(baseUrl())
}

async function request<T>(path: string, params: Record<string, string>): Promise<MetaResult<T>> {
  const base = baseUrl()
  if (!base) {
    return { status: "unavailable", error: "DATAFORGE_API_HOST 未设置" }
  }
  const url = new URL(`${base}${path}`)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIMITS.apiTimeoutMs)
  try {
    const headers: Record<string, string> = { Accept: "application/json" }
    if (process.env.DATAFORGE_AUTH_TOKEN) headers.Authorization = `Bearer ${process.env.DATAFORGE_AUTH_TOKEN}`
    const response = await fetch(url, { headers, signal: controller.signal })
    if (response.status === 401 || response.status === 403) {
      return { status: "auth", error: `HTTP ${response.status}`, url: url.toString() }
    }
    if (response.status === 404) return { status: "not_found", error: "HTTP 404", url: url.toString() }
    if (response.status === 400) return { status: "bad_request", error: "HTTP 400", url: url.toString() }
    if (!response.ok) return { status: "unavailable", error: `HTTP ${response.status}`, url: url.toString() }
    const payload = (await response.json()) as { code?: number; msg?: string; data?: T }
    if (payload && typeof payload.code === "number" && payload.code !== 200) {
      return { status: "unavailable", error: payload.msg ?? `code=${payload.code}`, url: url.toString(), data: payload.data }
    }
    return { status: "ok", data: payload?.data, url: url.toString() }
  } catch (error) {
    return { status: "unavailable", error: (error as Error).message, url: url.toString() }
  } finally {
    clearTimeout(timer)
  }
}

export function fetchTableColumns(databaseName: string, tableName: string): Promise<MetaResult<MetaColumn[]>> {
  return request<MetaColumn[]>("/api/metadata/table/columns", { databaseName, tableName })
}

export function fetchTableDetail(databaseName: string, tableName: string): Promise<MetaResult<Record<string, unknown>>> {
  return request<Record<string, unknown>>("/api/metadata/agent/table-detail", { databaseName, tableName })
}

export function fetchTables(params: { datasourceId?: string; databaseName?: string; tableName?: string }): Promise<MetaResult<unknown>> {
  return request("/api/metadata/tables", { current: "1", size: "50", ...params })
}

/** catalog + database -> 主引擎 / 数据源（3.1A 唯一真源）。 */
export function engineOf(fqn: string): string | null {
  const parts = splitFqn(fqn)
  if (!parts) return null
  return CATALOG_LAYER_ENGINE[parts.database]?.primary ?? null
}

export function datasourceOf(fqn: string): string | null {
  const parts = splitFqn(fqn)
  if (!parts) return null
  return CATALOG_LAYER_ENGINE[parts.database]?.datasource ?? null
}

export function replicaOf(fqn: string): string | null {
  const parts = splitFqn(fqn)
  if (!parts) return null
  return CATALOG_LAYER_ENGINE[parts.database]?.replica ?? null
}

export type SourceVerification = {
  checked: number
  unverified: string[]
  missing: string[]
  mismatch: string[]
}

/**
 * 校验契约 sources 指向的真实表/字段是否存在。
 * 不可达时返回 unverified 清单，不把它当失败。
 */
export async function verifyContractSources(contract: Contract): Promise<{ findings: Finding[]; result: SourceVerification }> {
  const findings: Finding[] = []
  const result: SourceVerification = { checked: 0, unverified: [], missing: [], mismatch: [] }
  const sources = new Set<string>()
  for (const table of contract.tables) for (const source of table.sources) sources.add(source)

  for (const source of sources) {
    const parts = splitFqn(source)
    if (!parts) continue
    result.checked += 1
    const response = await fetchTableColumns(parts.database, parts.table)
    if (response.status === "unavailable" || response.status === "auth") {
      result.unverified.push(source)
      findings.push({
        level: "warning",
        code: response.status === "auth" ? CODES.METADATA_AUTH : CODES.METADATA_UNAVAILABLE,
        rule: "metadata 不可用",
        msg: `无法校验 source ${source}：${response.error ?? response.status}`,
      })
      continue
    }
    if (response.status === "not_found" || !response.data || response.data.length === 0) {
      result.missing.push(source)
      findings.push({
        level: "blocker",
        code: CODES.METADATA_NOT_FOUND,
        rule: "source 存在性",
        msg: `source ${source} 在元数据中不存在`,
      })
      continue
    }
    const names = new Set(response.data.map((column) => column.columnName))
    const expected = contract.tables
      .filter((table) => table.fqn === source)
      .flatMap((table) => table.columns.map((column) => column.fqn.split(".").pop() as string))
    for (const name of expected) {
      if (!names.has(name)) {
        result.mismatch.push(`${source}.${name}`)
        findings.push({
          level: "warning",
          code: CODES.METADATA_NOT_FOUND,
          rule: "字段存在性",
          msg: `契约声明 ${source}.${name}，但元数据列里没有（可能是本系统待产出表）`,
        })
      }
    }
  }
  return { findings, result }
}

export async function probeMetadata(): Promise<{ available: boolean; status: MetaStatus; error?: string }> {
  if (!metadataAvailable()) return { available: false, status: "unavailable", error: "DATAFORGE_API_HOST 未设置" }
  const response = await fetchTables({})
  return { available: response.status === "ok", status: response.status, error: response.error }
}
