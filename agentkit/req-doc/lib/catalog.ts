/**
 * 只读目录查询（指标 / 库表）：写需求前先对齐已有口径，查不到就登记待确认。
 *
 * 为什么要它：第 1 章 dataOwner、第 3 章指标口径、第 9 章源系统，以前只能靠用户口述，
 * 或者一律标「待确认」。后端已经有只读接口，复用与 diag/ana/dw 同一套凭据
 * （`DATAFORGE_API_HOST` / `DATAFORGE_AUTH_TOKEN`，由宿主在启动 sidecar 时注入）。
 *
 * 边界：
 * - **只读**：只走下面四个显式路径，没有别的出口；
 * - 不可达/无权限返回 status，**不抛错、不阻断写作**——需求文档该产出还是要产出；
 * - 返回体收窄（业务字段 + 截断），避免把技术细节灌进上下文，正文仍遵守 R15。
 */
import { DiagError, hasApiAccess, requestJson } from "../../task-diag/lib/http"

export type CatalogStatus = "ok" | "auth" | "not_found" | "bad_request" | "unavailable"

export type CatalogResult<T> = { status: CatalogStatus; data?: T; error?: string }

const TIMEOUT_MS = 8_000

/** 指标 VO（只保留写需求用得上的业务字段）。 */
export type IndicatorBrief = {
  id?: number
  code?: string
  name?: string
  projectCode?: string
  topic?: string
  businessDefinition?: string
  calcExpr?: string
  defaultFilter?: string
  businessOwner?: string
  techOwner?: string
  refreshDesc?: string
  updatedAt?: string
}

/** 库表检索候选（业务词命中，不是精确表名匹配）。 */
export type TableCandidate = {
  id?: number
  database?: string
  table?: string
  comment?: string
  layerCode?: string
  domainCode?: string
  score?: number
}

/** 表详情：只有注释与字段，没有 owner 字段（表级负责人仍需问用户）。 */
export type TableDetail = {
  id?: number
  databaseName?: string
  tableName?: string
  tableComment?: string
  tableType?: string
  rowCount?: number
  canRead?: boolean
  canWrite?: boolean
  columns?: { columnName?: string; columnType?: string; columnComment?: string }[]
}

function statusOf(error: unknown): CatalogStatus {
  if (!(error instanceof DiagError)) return "unavailable"
  const detail = error.detail as { status?: number; businessCode?: number } | undefined
  if (detail?.status === 401 || detail?.status === 403) return "auth"
  if (detail?.status === 404 || detail?.businessCode === 404) return "not_found"
  if (detail?.status === 400 || detail?.businessCode === 400) return "bad_request"
  return "unavailable"
}

async function call<T>(
  path: string,
  options: { method?: "GET" | "POST"; query?: Record<string, string | number | undefined>; body?: unknown } = {},
): Promise<CatalogResult<T>> {
  if (!hasApiAccess()) {
    return { status: "unavailable", error: "未注入 DATAFORGE_API_HOST，当前会话拿不到目录服务" }
  }
  try {
    return { status: "ok", data: await requestJson<T>(path, { ...options, timeoutMs: TIMEOUT_MS }) }
  } catch (error) {
    return {
      status: statusOf(error),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 指标检索：keyword 走名称/编码模糊匹配，topic/projectCode 用于缩小范围。 */
export function searchIndicators(params: {
  keyword?: string
  topic?: string
  projectCode?: string
}): Promise<CatalogResult<IndicatorBrief[]>> {
  return call<IndicatorBrief[]>("/api/metadata/indicators/filter", {
    query: { keyword: params.keyword, topic: params.topic, projectCode: params.projectCode },
  })
}

/** 指标详情：按 ID 精确取，带计算表达式与过滤条件。 */
export function indicatorDetail(id: number): Promise<CatalogResult<IndicatorBrief>> {
  return call<IndicatorBrief>(`/api/metadata/indicators/${id}`)
}

/** 业务词检索库表：给业务名词（如「订单」「退款」），不是给物理表名。 */
export async function searchTables(params: {
  keywords: string[]
  datasource?: string
  limit?: number
}): Promise<CatalogResult<TableCandidate[]>> {
  const result = await call<{ items?: (TableCandidate & { kind?: string })[] }>("/api/agent/retrieval/tables", {
    method: "POST",
    body: {
      keywords: [...new Set(params.keywords.filter(Boolean))],
      filters: params.datasource ? { datasources: [params.datasource] } : undefined,
      types: ["table"],
      limit: params.limit ?? 10,
    },
  })
  if (result.status !== "ok") return result
  const items = (result.data?.items ?? []).filter((item) => (item.kind ?? "table") === "table")
  return { status: "ok", data: items }
}

/** 表详情：表注释 + 字段注释。表级 owner 元数据里没有，别指望这里能拿到。 */
export function tableDetail(databaseName: string, tableName: string): Promise<CatalogResult<TableDetail>> {
  return call<TableDetail>("/api/metadata/agent/table-detail", { query: { databaseName, tableName } })
}
