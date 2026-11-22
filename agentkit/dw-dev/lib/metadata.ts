/**
 * 只读元数据访问（设计文档 3.1A / 5.1 / 5.3）。
 *
 * 复用 DataForge 后端已有的只读接口：
 * - GET /api/metadata/table/columns?databaseName=&tableName=
 * - GET /api/agent/retrieval/table-detail?databaseName=&tableName=
 * - GET /api/metadata/tables
 * 认证经 DATAFORGE_AUTH_TOKEN 注入；宿主经 DATAFORGE_API_HOST 注入。
 * 不可达/无权限不是“通过”，而是 unverified（M01/M03），由 Gate 决定是否 --force。
 */
import { HttpError, isAuthFailure, requestJson } from "../../shared/lib/http"
import { CATALOG_LAYER_ENGINE, CODES, LIMITS, splitFqn } from "./constants"
import type { Contract, Finding } from "./schema"

export type MetaStatus =
  | "ok"
  | "unauthenticated"
  | "forbidden"
  /** 兼容值：历史落盘数据里未区分 401/403 的认证类失败。 */
  | "auth"
  | "not_found"
  | "conflict"
  | "bad_request"
  | "unavailable"

export type MetaResult<T> = {
  status: MetaStatus
  data?: T
  error?: string
  /** 失败时的 M 段错误码，便于 Gate/报告直接使用。 */
  code?: string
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
  if (!baseUrl()) {
    return { status: "unavailable", error: "DATAFORGE_API_HOST 未设置" }
  }
  try {
    const data = await requestJson<T>(path, {
      method: "GET",
      query: params,
      timeoutMs: LIMITS.apiTimeoutMs,
    })
    return { status: "ok", data, url: `${baseUrl()}${path}` }
  } catch (error) {
    return mapFailure(error, `${baseUrl()}${path}`)
  }
}

/** 共享层的分类原样保留，M 段只做错误码映射，不再把 401/404 混成 unavailable。 */
export function mapFailure(error: unknown, url?: string): MetaResult<never> {
  if (error instanceof HttpError) {
    const code =
      isAuthFailure(error.kind)
        ? CODES.METADATA_AUTH
        : error.kind === "not_found"
          ? CODES.METADATA_NOT_FOUND
          : error.kind === "conflict"
            ? CODES.METADATA_CONFLICT
            : error.kind === "bad_request"
              ? CODES.METADATA_BAD_REQUEST
              : CODES.METADATA_UNAVAILABLE
    return { status: error.kind, error: error.message, code, url }
  }
  return {
    status: "unavailable",
    error: error instanceof Error ? error.message : String(error),
    code: CODES.METADATA_UNAVAILABLE,
    url,
  }
}

export function fetchTableColumns(databaseName: string, tableName: string): Promise<MetaResult<MetaColumn[]>> {
  return request<MetaColumn[]>("/api/metadata/table/columns", { databaseName, tableName })
}

export function fetchTableDetail(databaseName: string, tableName: string): Promise<MetaResult<Record<string, unknown>>> {
  return request<Record<string, unknown>>("/api/agent/retrieval/table-detail", { databaseName, tableName })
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
    const authish = response.status === "auth" || response.status === "unauthenticated" || response.status === "forbidden"
    if (["unavailable", "auth", "unauthenticated", "forbidden", "conflict", "bad_request"].includes(response.status)) {
      result.unverified.push(source)
      findings.push({
        level: "warning",
        code:
          response.code ??
          (authish
            ? CODES.METADATA_AUTH
            : response.status === "conflict"
              ? CODES.METADATA_CONFLICT
              : response.status === "bad_request"
                ? CODES.METADATA_BAD_REQUEST
                : CODES.METADATA_UNAVAILABLE),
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
