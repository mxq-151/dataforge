/**
 * 只读目录查询（指标 / 库表）：写需求前先对齐已有口径，查不到就登记待确认。
 *
 * 为什么要它：第 1 章 dataOwner、第 3 章指标口径、第 9 章源系统，以前只能靠用户口述，
 * 或者一律标「待确认」。后端已经有只读接口，复用与 diag/ana/dw 同一套凭据
 * （`DATAFORGE_API_HOST` / `DATAFORGE_AUTH_TOKEN`，由宿主在启动 sidecar 时注入）。
 *
 * 边界：
 * - **只读**：只走下面显式路径，没有别的出口；
 * - 不可达/无权限返回 status，**不抛错、不阻断写作**——需求文档该产出还是要产出；
 * - 返回体收窄（业务字段 + 截断），避免把技术细节灌进上下文，正文仍遵守 R15。
 */
import { HttpError, hasApiAccess, requestJson } from "../../shared/lib/http"

export type CatalogStatus =
  | "ok"
  | "unauthenticated"
  | "forbidden"
  /** 兼容值：历史落盘数据里未区分 401/403 的认证类失败。 */
  | "auth"
  | "not_found"
  | "bad_request"
  | "conflict"
  | "unavailable"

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
  /** 物理表名；部分接口放在 name，部分放在 table，消费方需两者兼容。 */
  name?: string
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
  // 共享层已经按 unauthenticated/forbidden/not_found/conflict/bad_request/unavailable 分类，
  // 这里不再重复解析 status/businessCode。
  return error instanceof HttpError ? error.kind : "unavailable"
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
  return call<TableDetail>("/api/agent/retrieval/table-detail", { query: { databaseName, tableName } })
}

// ── 资产目录（资产详情页同源只读接口）────────────────────────────────────
/** 统一检索命中：table 的 id 可直接用于 table/{id}；column 必须取 tableMetadataId。 */
export type AssetSearchHit = {
  assetType?: "table" | "column" | "indicator" | string
  id?: number
  tableMetadataId?: number
  title?: string
  subtitle?: string
  matchedText?: string
  ownerName?: string
  layerCode?: string
  domainCode?: string
}

export type AssetSearchResult = {
  tables?: AssetSearchHit[]
  columns?: AssetSearchHit[]
  indicators?: AssetSearchHit[]
  total?: number
}

export type AssetColumn = {
  id?: number
  columnName?: string
  columnType?: string
  columnComment?: string
  businessDesc?: string
  isPartition?: boolean
  isPrimaryKey?: boolean
  nullable?: boolean
  securityLevel?: string
}

export type AssetTableDetail = {
  id?: number
  datasourceId?: number | null
  datasourceName?: string
  storageEngine?: string
  databaseName?: string
  tableName?: string
  tableType?: string
  tableComment?: string
  description?: string
  businessOwner?: string
  techOwner?: string
  topic?: string
  visibility?: string
  layerCode?: string
  domainCode?: string
  rowCount?: number | null
  sizeBytes?: number | null
  partitionColumns?: string[]
  lastModifyTime?: string
  syncTime?: string
  columns?: AssetColumn[]
}

export type AssetIndicator = {
  id?: number
  code?: string
  name?: string
  topic?: string
  businessOwner?: string
  fieldName?: string
}

export type AssetQualitySummary = {
  ruleCount?: number
  enabledRuleCount?: number
  lastRunStatus?: string
  lastRunTime?: string
  errorCount?: number
  failCount?: number
  problemRuleCount?: number
}

export type AssetPreview = {
  columns?: string[]
  rows?: Array<Array<string | number | boolean | null>>
}

/** 资产统一检索：服务端已按权限过滤。env 只对表/字段生效，且按库名后缀解析。 */
export function assetSearch(params: {
  keyword: string
  types?: ("table" | "column" | "indicator")[]
  size?: number
  env?: string
  layerCode?: string
  domainCode?: string
}): Promise<CatalogResult<AssetSearchResult>> {
  return call<AssetSearchResult>("/api/asset/search", {
    query: {
      keyword: params.keyword,
      types: params.types?.length ? params.types.join(",") : "table,indicator",
      current: 1,
      size: params.size ?? 10,
      env: params.env,
      layerCode: params.layerCode,
      domainCode: params.domainCode,
    },
  })
}

/** 表详情聚合：基础信息 + 字段 + 分区 + 负责人。 */
export function assetTableDetail(id: number): Promise<CatalogResult<AssetTableDetail>> {
  return call<AssetTableDetail>(`/api/asset/table/${id}`)
}

/** 表关联指标：当前指标表可能为 0 行，空数组属正常。 */
export function assetTableIndicators(id: number): Promise<CatalogResult<AssetIndicator[]>> {
  return call<AssetIndicator[]>(`/api/asset/table/${id}/indicators`)
}

/** 表质量摘要：当前质检规则表可能为 0 行，空摘要属正常。 */
export function assetTableQuality(id: number): Promise<CatalogResult<AssetQualitySummary>> {
  return call<AssetQualitySummary>(`/api/asset/table/${id}/quality`)
}

/** 数据预览：服务端过列权限与脱敏；依赖 Kyuubi 实际执行，失败会返回业务错误。 */
export function assetTablePreview(id: number, params: { limit?: number; partition?: string } = {}): Promise<CatalogResult<AssetPreview>> {
  return call<AssetPreview>(`/api/asset/table/${id}/preview`, {
    query: { limit: params.limit ?? 20, partition: params.partition },
  })
}
