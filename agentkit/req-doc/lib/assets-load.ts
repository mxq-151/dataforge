/**
 * 资源装载（assets-load，2026-11-27 检索优先读面）。
 *
 * 数据来源优先级：
 * 1. `assetIds`（run 重载）：S0 已钉定资源，只按 id 读详情，保证同一 run 内不漂移；
 * 2. `query` / `keywords`（新需求）：`POST /ontology/v1/retrieval/search` 按需求召回
 *    表/指标/清洗规则（L1 术语 + L2 文本 + deep 一跳关系），再按 assetId 读全，
 *    并从指标的 fromField、清洗规则的 appliesToField 扩展来源表；
 * 3. 旧路径（keyword / 全量）：`/assets` 的 SourceEntity 分页清单 + 本地
 *    cluster/db/keyword 过滤 + 逐表 `/assets?assetId` 读详情（字段按 hasField 逐资产读）。
 *
 * 任何缺失/截断都进 `issues` 显式暴露，不编造表、列、指标或口径。检索不可用时
 * 回退到旧路径并记 warning（不能因为检索层故障让写文档整体失败）。
 */
import {
  getAsset,
  getStateCurrent,
  listAssets,
  listBusinessDomains,
  listBusinessProcesses,
  listBusinessTerms,
  searchResources,
  type AssetDetailVO,
  type AssetSummaryVO,
  type BusinessDomainVO,
  type BusinessProcessVO,
  type BusinessTermSummaryVO,
  type JsonObject,
  type StateRevisionVO,
  type OntologyResult,
  type PageVO,
  type RetrievalSearchVO,
} from "../../shared/lib/ontology"
import {
  assetIdsOf,
  buildRetrievalTerms,
  fieldParentTables,
  pinnedRetrievalSummary,
  toRetrievalSummary,
  type RetrievalHit,
  type RetrievalRunSummary,
} from "./retrieval"

export type ModelIssueSeverity = "blocking" | "warning"

export type ModelIssue = {
  code: string
  severity: ModelIssueSeverity
  message: string
  assetIds?: string[]
}

export type FieldModel = {
  id: string
  column: string
  type?: string
  nullable?: boolean
  isPrimaryKey?: boolean
  isPartition?: boolean
  comment?: string
  ordinal?: number
  referencedTable?: string
  referencedColumn?: string
}

export type TableModel = {
  assetId: string
  cluster?: string
  db?: string
  name: string
  display: string
  comment?: string
  kind?: string
  state: string
  versionNo: number
  fields: FieldModel[]
}

export type ComputationModel = {
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  nullHandling?: string
  operands?: JsonObject
  raw?: JsonObject
}

export type MetricModel = {
  assetId: string
  code: string
  name: string
  caliber?: string
  unit?: string
  refresh?: string
  grain?: string
  timeField?: string
  sla?: string
  additivity?: string
  sourceTable?: string
  sourceFields: string[]
  computation: ComputationModel
  state: string
  versionNo: number
  payload: JsonObject
  relations: Record<string, string[]>
}

export type CleaningRuleModel = {
  assetId: string
  /** CleaningRule / CleaningVersion：检索只回 kind=cleaning，靠详情区分。 */
  entityType?: string
  state: string
  versionNo: number
  payload: JsonObject
}

export type TaskModel = {
  assetId: string
  state: string
  versionNo: number
  jobId?: JsonObject
  reads: string[]
  writes: string[]
  dependsOn: string[]
}

/** 本次装载的范围口径：pinned=按 id 重载，retrieval=需求检索，catalog=全量清单。 */
export type ModelScope = "pinned" | "retrieval" | "catalog"

export type ModelScopeFilters = {
  keyword?: string
  cluster?: string
  database?: string
  /** 用户需求原文（检索模式；只作证据与 run 追溯，不参与后续重载）。 */
  query?: string
  /** 实际送入检索的业务词。 */
  keywords?: string[]
  /** 钉定资源（检索成功后写入 run 状态，后续工具按 id 重载）。 */
  assetIds?: string[]
  scope?: ModelScope
}

export type OntologyModel = {
  modelVersion: number
  manifestHash?: string | null
  publishedAt?: string | null
  entryCount?: number | null
  /** 本次装载的过滤/检索条件（文档头与 handoff 展示用）。 */
  filters: ModelScopeFilters
  tables: TableModel[]
  tableTotal: number
  metrics: MetricModel[]
  metricTotal: number
  cleaningRules: CleaningRuleModel[]
  cleaningRuleTotal: number
  cleaningVersionTotal: number
  tasks: TaskModel[]
  taskTotal: number
  domains: BusinessDomainVO[]
  processes: BusinessProcessVO[]
  terms: BusinessTermSummaryVO[]
  /** 需求检索的命中/证据/缺口；旧路径为 undefined。 */
  retrieval?: RetrievalRunSummary
  issues: ModelIssue[]
  truncated: boolean
  loadedAt: string
}

export type LoadModelOptions = {
  /** 钉历史清单版本；缺省取 /state/current。 */
  modelVersion?: number
  /**
   * 表关键词过滤（旧路径，**本地匹配**）：assetId 全串子串、大小写不敏感、
   * 空格/逗号分隔多词 OR。检索模式下不参与召回，仅记 warning。
   */
  keyword?: string
  /** 集群过滤（旧路径 G5 服务端等值过滤）。 */
  cluster?: string
  /** 数据库过滤（旧路径 G5 服务端等值过滤）。 */
  database?: string
  /** 用户需求原文：检索相关表/指标/清洗规则。 */
  query?: string
  /** 显式检索词（业务词/英文词根，最多 8 个），优先于从 query 抽取。 */
  keywords?: string[]
  /** 钉定资源（run 重载）：只按 assetId 读详情，不再检索。 */
  assetIds?: string[]
  /** 检索深度：deep（缺省，加一跳关系）/ fast。 */
  retrievalMode?: "fast" | "deep"
  /** 检索条数（默认 50，后端上限 50）。 */
  retrievalLimit?: number
  /** 清单摘要拉取上限（默认 2000；旧路径用）。 */
  maxTables?: number
  /** 表详情拉取上限（默认 80）。 */
  maxTableDetails?: number
  /** 指标等其他资产上限。 */
  maxMetrics?: number
  maxDetailsPerType?: number
}

export type LoadModelResult =
  | { ok: true; model: OntologyModel }
  | { ok: false; code: string; message: string; retryable?: boolean }

const DEFAULT_MAX_TABLE_SUMMARIES = 2000
const DEFAULT_MAX_TABLE_DETAILS = 80
/** 未指定 keyword 且全库表数超过该值时记 E_SCOPE_WIDE，提示先确认范围。 */
const SCOPE_WIDE_THRESHOLD = 60
const DEFAULT_MAX_METRICS = 300
const DEFAULT_MAX_DETAILS = 50
const PAGE_SIZE = 500
const DEFAULT_RETRIEVAL_LIMIT = 50
/** 从指标/清洗关系扩展来源表的条数上限（避免检索 20 个指标带出 200 张表）。 */
const MAX_EXPANDED_TABLES = 20

/**
 * 本地关键词匹配：assetId 全串（cluster/db/table）子串、大小写不敏感、
 * 空格/逗号分隔多词 OR。服务端 keyword 只支持单值英文且大小写敏感
 * （实测中文与多值均 0 命中），因此过滤统一在本地做。
 */
function parseKeywords(raw?: string): string[] {
  if (!raw || raw.trim() === "") return []
  return [
    ...new Set(
      raw
        .split(/[\s,，]+/)
        .map((kw) => kw.trim().toLowerCase())
        .filter(Boolean),
    ),
  ]
}

function keywordMatches(assetId: string, keywords: string[]): boolean {
  if (keywords.length === 0) return true
  const haystack = assetId.toLowerCase()
  return keywords.some((kw) => haystack.includes(kw))
}

function str(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim() !== "") return value
  if (typeof value === "number") return String(value)
  return undefined
}

function obj(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {}
}

function arr(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : []
  return [...new Set(raw.map((item) => (typeof item === "string" ? item : "")).filter(Boolean))]
}

/** assetId 形如 `table:{cluster}/{catalog}/{db}/{table}`；段数不足时按能取到的算。 */
function parseTableAssetId(assetId: string): { cluster?: string; db?: string; name: string } {
  const body = assetId.includes(":") ? assetId.slice(assetId.indexOf(":") + 1) : assetId
  const segments = body.split("/").filter(Boolean)
  return {
    cluster: segments[0],
    db: segments.length >= 3 ? segments[segments.length - 2] : segments[1],
    name: segments[segments.length - 1] ?? assetId,
  }
}

function tableScopeMatches(assetId: string, cluster?: string, database?: string): boolean {
  const parsed = parseTableAssetId(assetId)
  if (cluster && parsed.cluster !== cluster) return false
  if (database && parsed.db !== database) return false
  return true
}

/**
 * 避免把表 id 自己（4 段）误截成不存在的父表。
 */
function parentTableAssetId(ref: string): string | undefined {
  if (!ref.startsWith("table:")) return undefined
  const body = ref.slice("table:".length)
  const segments = body.split("/").filter(Boolean)
  if (segments.length < 5) return undefined
  return `table:${segments.slice(0, -1).join("/")}`
}

/** 顺序化并发抓取：分批并行，任一失败收集后继续（详情缺一记 warning，不整体失败）。 */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<Array<{ item: T; index: number; value: R } | { item: T; index: number; error: string }>> {
  const results: Array<{ item: T; index: number; value: R } | { item: T; index: number; error: string }> = []
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      try {
        results[index] = { item: items[index], index, value: await worker(items[index], index) }
      } catch (error) {
        results[index] = { item: items[index], index, error: error instanceof Error ? error.message : String(error) }
      }
    }
  })
  await Promise.all(runners)
  return results.filter(Boolean)
}

async function pageAll<T>(
  fetchPage: (current: number, size: number) => Promise<OntologyResult<PageVO<T>>>,
  max: number,
): Promise<{ items: T[]; total: number } | { error: { code: string; message: string; retryable?: boolean } }> {
  const items: T[] = []
  let current = 1
  let total = 0
  for (;;) {
    const page = await fetchPage(current, PAGE_SIZE)
    if (page.status !== "ok") {
      return { error: { code: page.code, message: page.message, retryable: page.retryable } }
    }
    const records = Array.isArray(page.data.records) ? page.data.records : []
    total = typeof page.data.total === "number" ? page.data.total : items.length + records.length
    items.push(...records)
    if (items.length >= max) return { items: items.slice(0, max), total }
    if (records.length === 0 || items.length >= total) return { items, total }
    current += 1
  }
}

function fieldModel(row: { assetId: string; payload?: JsonObject | null }): FieldModel {
  const payload = obj(row.payload)
  return {
    id: row.assetId,
    column: str(payload.column) ?? str(payload.name) ?? row.assetId,
    type: str(payload.type) ?? str(payload.dataType),
    nullable: typeof payload.nullable === "boolean" ? payload.nullable : undefined,
    isPrimaryKey: payload.isPrimaryKey === true,
    isPartition: payload.isPartition === true,
    comment: str(payload.comment) ?? str(payload.description),
    ordinal: typeof payload.ordinal === "number" ? payload.ordinal : undefined,
    referencedTable: str(payload.referencedTable),
    referencedColumn: str(payload.referencedColumn),
  }
}

function computationOf(payload: JsonObject): ComputationModel {
  const raw = obj(payload.computation ?? payload.calculation)
  const kindRaw = str(raw.kind) ?? str(payload.agg)
  const kind: ComputationModel["kind"] =
    kindRaw === "agg" || kindRaw === "derived" || kindRaw === "expr"
      ? kindRaw
      : payload.agg
        ? "agg"
        : Object.keys(raw).length > 0
          ? "unknown"
          : "unknown"
  return {
    kind,
    agg: str(raw.fn) ?? str(payload.agg),
    formula: str(raw.formula) ?? str(payload.formula),
    nullHandling: str(raw.nullHandling),
    operands: Object.keys(obj(raw.operands)).length > 0 ? obj(raw.operands) : undefined,
    raw: Object.keys(raw).length > 0 ? raw : undefined,
  }
}

type TableDetailLike = {
  assetId: string
  versionNo: number
  state: string
  payload?: JsonObject | null
  fields: Array<{ assetId: string; payload?: JsonObject | null }>
}

function tableModelOf(detail: TableDetailLike): TableModel {
  const parsed = parseTableAssetId(detail.assetId)
  const payload = obj(detail.payload)
  return {
    assetId: detail.assetId,
    cluster: parsed.cluster,
    db: str(payload.database) ?? parsed.db,
    name: str(payload.table) ?? parsed.name,
    display: parsed.db ? `${parsed.db}.${parsed.name}` : parsed.name,
    comment: str(payload.comment) ?? str(payload.name),
    kind: str(payload.tableKind) ?? str(payload.kind),
    state: detail.state,
    versionNo: detail.versionNo,
    fields: (detail.fields ?? []).map(fieldModel),
  }
}

function metricModel(detail: AssetDetailVO): MetricModel {
  const payload = obj(detail.payload)
  const relations: Record<string, string[]> = {}
  for (const [name, raw] of Object.entries(obj(detail.relations))) {
    const values = (Array.isArray(raw) ? raw : [raw])
      .map((item) => (typeof item === "string" ? item : ""))
      .filter(Boolean)
    if (values.length > 0) relations[name] = values
  }
  const code = str(payload.code) ?? detail.assetId
  return {
    assetId: detail.assetId,
    code,
    name: str(payload.name) ?? code,
    caliber: str(payload.caliber) ?? str(payload.definition),
    unit: str(payload.unit),
    refresh: str(payload.refresh),
    grain: str(payload.grain) ?? str(payload.granularity),
    timeField: str(payload.timeField),
    sla: str(payload.sla),
    additivity: str(payload.additivity),
    sourceTable: str(payload.sourceTable),
    sourceFields: arr(payload.fields),
    computation: computationOf(payload),
    state: detail.state,
    versionNo: detail.versionNo,
    payload,
    relations,
  }
}

function cleaningModelOf(detail: AssetDetailVO): CleaningRuleModel {
  return {
    assetId: detail.assetId,
    entityType: detail.entityType,
    state: detail.state,
    versionNo: detail.versionNo,
    payload: obj(detail.payload),
  }
}

function taskModel(detail: AssetDetailVO): TaskModel {
  const payload = obj(detail.payload)
  const jobId = obj(payload.jobId)
  return {
    assetId: detail.assetId,
    state: detail.state,
    versionNo: detail.versionNo,
    jobId: Object.keys(jobId).length > 0 ? jobId : undefined,
    reads: arr(payload.reads),
    writes: arr(payload.writes),
    dependsOn: arr(payload.dependsOn),
  }
}

/** 按 assetId 读表详情（/assets?assetId + relations.hasField 逐字段读；调用方负责裁剪上限）。 */
async function fetchTableDetails(
  assetIds: string[],
  issues: ModelIssue[],
  failureCode = "E_TABLE_DETAIL_UNAVAILABLE",
  modelVersion?: number,
): Promise<TableModel[]> {
  if (assetIds.length === 0) return []
  const details = await mapWithConcurrency(assetIds, 6, async (assetId) => {
    const result = await getAsset(assetId, modelVersion)
    if (result.status !== "ok") {
      return Promise.reject(new Error(`${result.code}: ${result.message}`))
    }
    if (!result.data) return Promise.reject(new Error(`表 ${assetId} 详情为空`))
    const detail = result.data
    const inlineFields = Array.isArray(detail.fields) ? detail.fields : null
    let fieldRows: Array<{ assetId: string; payload?: JsonObject | null }> = []
    let failedFields = 0
    if (inlineFields) {
      // 新后端：表详情已内联 fields，一次请求完成表 + 字段读取。
      fieldRows = inlineFields
        .filter((field) => typeof field?.assetId === "string" && field.assetId.length > 0)
        .map((field) => ({ assetId: field.assetId, payload: field.payload ?? null }))
    } else {
      // 兼容旧后端：回退到 relations.hasField 逐字段点查。
      const hasField = obj(detail.relations).hasField
      const fieldIds = (Array.isArray(hasField) ? hasField : []).filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      )
      const fieldRowsResult = await mapWithConcurrency(fieldIds, 4, async (fieldId) => {
        const field = await getAsset(fieldId, modelVersion)
        if (field.status !== "ok") {
          return Promise.reject(new Error(`${field.code}: ${field.message}`))
        }
        if (!field.data) return Promise.reject(new Error(`字段 ${fieldId} 详情为空`))
        return { assetId: fieldId, payload: field.data.payload ?? null }
      })
      for (const row of fieldRowsResult) {
        if ("error" in row) {
          failedFields += 1
          continue
        }
        fieldRows.push(row.value)
      }
    }
    const fields: Array<{ assetId: string; payload?: JsonObject | null }> = fieldRows
    return {
      assetId,
      versionNo: detail.versionNo,
      state: detail.state,
      payload: detail.payload ?? null,
      fields,
      failedFields,
    }
  })
  const tables: TableModel[] = []
  for (const entry of details) {
    if ("error" in entry) {
      issues.push({
        code: failureCode,
        severity: "warning",
        message: `表 ${entry.item} 详情读取失败：${entry.error}`,
        assetIds: [entry.item],
      })
      continue
    }
    if (entry.value.failedFields > 0) {
      issues.push({
        code: "E_TABLE_FIELDS_PARTIAL",
        severity: "warning",
        message: `表 ${entry.value.assetId} 有 ${entry.value.failedFields} 个字段资产读取失败，字段清单可能不完整`,
        assetIds: [entry.value.assetId],
      })
    }
    tables.push(tableModelOf(entry.value))
  }
  return tables
}

async function fetchAssetDetails(
  assetIds: string[],
  issues: ModelIssue[],
  failureCode: string,
  modelVersion?: number,
): Promise<Map<string, AssetDetailVO>> {
  const details = new Map<string, AssetDetailVO>()
  if (assetIds.length === 0) return details
  const fetched = await mapWithConcurrency(assetIds, 6, async (assetId) => {
    const result = await getAsset(assetId, modelVersion)
    if (result.status !== "ok") {
      return Promise.reject(new Error(`${result.code}: ${result.message}`))
    }
    if (!result.data) return Promise.reject(new Error(`资产 ${assetId} 详情为空`))
    return result.data
  })
  for (const entry of fetched) {
    if ("error" in entry) {
      issues.push({
        code: failureCode,
        severity: "warning",
        message: `资产 ${entry.item} 详情读取失败：${entry.error}`,
        assetIds: [entry.item],
      })
      continue
    }
    details.set(entry.value.assetId, entry.value)
  }
  return details
}

/** 指标/清洗规则关系里的字段引用 → 所属表 id（去重，保持出现顺序）。 */
function reachableTableIds(details: AssetDetailVO[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const detail of details) {
    for (const relation of ["fromField", "appliesToField", "targetsField"]) {
      const raw = obj(detail.relations)[relation]
      const refs = Array.isArray(raw) ? raw : [raw]
      for (const ref of refs) {
        if (typeof ref !== "string") continue
        const parent = parentTableAssetId(ref)
        if (parent && !seen.has(parent)) {
          seen.add(parent)
          ids.push(parent)
        }
      }
    }
  }
  return ids
}

async function loadTypedAssets(
  entityType: string,
  modelVersion: number,
  max: number,
  detailLimit: number,
  issues: ModelIssue[],
): Promise<{ summaries: AssetSummaryVO[]; total: number; details: Map<string, AssetDetailVO> }> {
  const paged = await pageAll<AssetSummaryVO>(
    (current, size) =>
      listAssets({ entityType, scope: "published", modelVersion, current, size }),
    max,
  )
  if ("error" in paged) {
    throw Object.assign(new Error(paged.error.message), { code: paged.error.code, retryable: paged.error.retryable })
  }
  const details = new Map<string, AssetDetailVO>()
  const detailTargets = paged.items.slice(0, detailLimit)
  if (detailTargets.length > 0) {
    const fetched = await mapWithConcurrency(detailTargets, 6, async (summary) => {
      const result = await getAsset(summary.assetId, modelVersion)
      if (result.status !== "ok") {
        return Promise.reject(new Error(`${result.code}: ${result.message}`))
      }
      if (!result.data) return Promise.reject(new Error(`资产 ${summary.assetId} 详情为空`))
      return result.data
    })
    for (const entry of fetched) {
      if ("error" in entry) {
        issues.push({
          code: `E_DETAIL_UNAVAILABLE_${entityType.toUpperCase()}`,
          severity: "warning",
          message: `${entityType} ${entry.item.assetId} 详情读取失败：${entry.error}`,
          assetIds: [entry.item.assetId],
        })
        continue
      }
      // 同上：详情在 entry.value（item 只是清单摘要），存错会把 payload 全丢掉。
      details.set(entry.value.assetId, entry.value)
    }
  }
  return { summaries: paged.items, total: paged.total, details }
}

// ── 三条装载路径 ────────────────────────────────────────────────────

type ScopeData = {
  tables: TableModel[]
  metrics: MetricModel[]
  cleaningRules: CleaningRuleModel[]
  tableTotal: number
  metricTotal: number
  cleaningRuleTotal: number
  cleaningVersionTotal: number
  /** 钉定重载用：本次实际装载的资产 id（检索成功时写回 run 状态）。 */
  assetIds: string[]
  retrieval?: RetrievalRunSummary
}

function emptyScope(): ScopeData {
  return {
    tables: [],
    metrics: [],
    cleaningRules: [],
    tableTotal: 0,
    metricTotal: 0,
    cleaningRuleTotal: 0,
    cleaningVersionTotal: 0,
    assetIds: [],
  }
}

/** 旧路径：全量清单 + 本地关键词过滤（检索不可用/未给需求时的回退）。 */
async function loadCatalogScope(
  options: LoadModelOptions,
  modelVersion: number,
  issues: ModelIssue[],
): Promise<ScopeData> {
  const maxMetrics = options.maxMetrics ?? DEFAULT_MAX_METRICS
  const maxDetails = options.maxDetailsPerType ?? DEFAULT_MAX_DETAILS
  const maxSummaries = options.maxTables ?? DEFAULT_MAX_TABLE_SUMMARIES
  const maxTableDetails = options.maxTableDetails ?? DEFAULT_MAX_TABLE_DETAILS
  const keywords = parseKeywords(options.keyword)

  // 阶段 1：发布版 SourceEntity 摘要分页（/assets 无 cluster/db 过滤，统一本地过滤）。
  // 阶段 2：详情只拉 keyword 本地命中的表——逐表 /assets?assetId + 逐字段读是最贵的操作。
  const tablesPaged = await pageAll<AssetSummaryVO>(
    (current_, size) =>
      listAssets({
        entityType: "SourceEntity",
        scope: "published",
        modelVersion,
        current: current_,
        size,
      }),
    maxSummaries,
  )
  if ("error" in tablesPaged) {
    throw Object.assign(new Error(`读取库表清单失败：${tablesPaged.error.message}`), {
      code: tablesPaged.error.code,
      retryable: tablesPaged.error.retryable,
    })
  }
  const scannedTotal = tablesPaged.total
  const scopedSummaries = tablesPaged.items.filter((summary) =>
    tableScopeMatches(summary.assetId, options.cluster, options.database),
  )
  const tableTotalAll = scopedSummaries.length
  const matchedSummaries = scopedSummaries.filter((summary) => keywordMatches(summary.assetId, keywords))
  if (keywords.length > 0 && matchedSummaries.length === 0) {
    issues.push({
      code: "E_KEYWORD_NO_MATCH",
      severity: "blocking",
      message: `关键词「${options.keyword}」未命中任何库表（匹配规则：表名子串、大小写不敏感、多词空格分隔）。请改用英文表名词根（如 customer、store_sales）后重新装载。`,
    })
  }
  if (keywords.length > 0) {
    issues.push({
      code: "E_KEYWORD_FILTERED",
      severity: "warning",
      message: `库表按关键词 [${keywords.join(", ")}] 本地过滤：命中 ${matchedSummaries.length}/${tableTotalAll} 张，未命中的表不在本次装载范围，字段/指标引用不到时先检查是否被过滤。`,
    })
  } else if (tableTotalAll > SCOPE_WIDE_THRESHOLD && matchedSummaries.length > 0) {
    issues.push({
      code: "E_SCOPE_WIDE",
      severity: "warning",
      message: `未指定检索词且全库共 ${tableTotalAll} 张表，超出建议写作范围（>${SCOPE_WIDE_THRESHOLD}）。应把用户需求原文交给 req-model 做检索装载，或与用户确认范围后再写作。`,
    })
  }
  if (scannedTotal > tablesPaged.items.length) {
    issues.push({
      code: "E_TABLES_TRUNCATED",
      severity: "warning",
      message: `库表清单一共 ${scannedTotal} 张，摘要只扫描 ${tablesPaged.items.length} 张（上限 ${maxSummaries}）`,
    })
  }
  const detailTargets = matchedSummaries.slice(0, maxTableDetails)
  if (matchedSummaries.length > detailTargets.length) {
    issues.push({
      code: "E_TABLE_DETAILS_TRUNCATED",
      severity: "warning",
      message: `关键词命中 ${matchedSummaries.length} 张，表详情只装载前 ${detailTargets.length} 张（上限 ${maxTableDetails}）；请收窄关键词或提高上限。`,
    })
  }
  const tables = await fetchTableDetails(
    detailTargets.map((summary) => summary.assetId),
    issues,
    "E_TABLE_DETAIL_UNAVAILABLE",
    modelVersion,
  )
  tables.sort((a, b) => a.display.localeCompare(b.display))

  // ── 指标（G3 published + 逐个详情）───────────────────────────────
  const metricsLoaded = await loadTypedAssets("Metric", modelVersion, maxMetrics, maxMetrics, issues)
  if (metricsLoaded.total > metricsLoaded.summaries.length) {
    issues.push({
      code: "E_METRICS_TRUNCATED",
      severity: "warning",
      message: `指标清单共 ${metricsLoaded.total} 条，本次只装载 ${metricsLoaded.summaries.length} 条`,
    })
  }
  const metrics = metricsLoaded.summaries
    .map((summary) => metricsLoaded.details.get(summary.assetId))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(metricModel)
    .sort((a, b) => a.code.localeCompare(b.code))
  if (metrics.length < metricsLoaded.summaries.length) {
    issues.push({
      code: "E_METRIC_DETAILS_PARTIAL",
      severity: "warning",
      message: `${metricsLoaded.summaries.length - metrics.length} 条指标只有摘要没有详情（payload 缺失），相关口径以详情缺失处理`,
    })
  }

  // ── 清洗规则 / 清洗版本（摘要为主，详情限量）─────────────────────
  const cleaning = await loadTypedAssets("CleaningRule", modelVersion, maxDetails, maxDetails, issues)
  const cleaningVersions = await loadTypedAssets("CleaningVersion", modelVersion, maxDetails, 0, issues)
  const cleaningRules: CleaningRuleModel[] = cleaning.summaries.map((summary) => ({
    assetId: summary.assetId,
    entityType: "CleaningRule",
    state: summary.state,
    versionNo: summary.versionNo,
    payload: obj(cleaning.details.get(summary.assetId)?.payload),
  }))

  return {
    tables,
    metrics,
    cleaningRules,
    tableTotal: tableTotalAll,
    metricTotal: metricsLoaded.total,
    cleaningRuleTotal: cleaning.total,
    cleaningVersionTotal: cleaningVersions.total,
    assetIds: [],
  }
}

/** 需求检索路径：召回表/指标/清洗规则 → 按 id 读全 → 扩展指标与清洗的来源表。 */
async function loadRetrievalScope(
  options: LoadModelOptions,
  current: StateRevisionVO,
  modelVersion: number,
  issues: ModelIssue[],
): Promise<ScopeData> {
  const mode: "fast" | "deep" = options.retrievalMode === "fast" ? "fast" : "deep"
  const terms = buildRetrievalTerms(options.query, options.keywords)
  const maxTableDetails = options.maxTableDetails ?? DEFAULT_MAX_TABLE_DETAILS
  const maxMetrics = options.maxMetrics ?? DEFAULT_MAX_METRICS

  if (terms.length === 0) {
    issues.push({
      code: "E_RETRIEVAL_NO_TERMS",
      severity: "blocking",
      message: "未能从用户需求中提取检索词：请补充业务对象/指标名（如「支付订单」「复购率」），或显式给出 keywords。",
    })
    return emptyScope()
  }

  const result = await searchResources({
    keywords: terms,
    // field 参与召回：表注释常不含业务对象词（「门店渠道销售事实表」无「客户」），
    // 外键字段注释才有（「账单客户代理键（customer）」）；命中字段由 fieldParentTables 归并回父表。
    kinds: ["table", "metric", "cleaning", "field"],
    mode,
    limit: Math.max(1, Math.min(options.retrievalLimit ?? DEFAULT_RETRIEVAL_LIMIT, 50)),
    explain: true,
    ...(modelVersion === current.stateRevision ? { filters: { modelVersion } } : {}),
  })

  if (result.status !== "ok") {
    issues.push({
      code: "E_RETRIEVAL_UNAVAILABLE",
      severity: "warning",
      message: `本体统一检索不可用（${result.code}）：${result.message}；本次已回退到全量清单装载，范围可能不够聚焦。`,
    })
    const fallback = await loadCatalogScope(options, modelVersion, issues)
    fallback.retrieval = {
      ...pinnedRetrievalSummary(terms, countsOf(fallback)),
      status: "UNAVAILABLE",
      mode,
      next: ["索引恢复后可用同一需求重跑 req-model 以获得聚焦范围"],
    }
    return fallback
  }

  const vo: RetrievalSearchVO = result.data
  const summary = toRetrievalSummary(vo, terms, mode)

  if (options.keyword?.trim() || options.cluster?.trim() || options.database?.trim()) {
    issues.push({
      code: "E_RETRIEVAL_SCOPE_IGNORED",
      severity: "warning",
      message: "检索模式下 keyword / cluster / database 不参与召回（检索按业务词+结构过滤完成）；需要按集群/库收窄时请改用检索过滤或显式表名。",
    })
  }

  applyRetrievalStatusIssues(vo, summary, issues)

  const tableIds = assetIdsOf(vo, ["table"])
  const metricIds = assetIdsOf(vo, ["metric"])
  const cleaningIds = assetIdsOf(vo, ["cleaning"])
  // 字段命中归并：行为事实表的表注释不含对象词，靠外键字段注释（客户代理键等）带出。
  const fieldTableIds = fieldParentTables(vo)
  const recallTableIds = [...new Set([...tableIds, ...fieldTableIds])]

  if (recallTableIds.length === 0 && metricIds.length === 0 && cleaningIds.length === 0) {
    // `/agent/retrieval/*` 已下线：本体未建模只能如实报 NOT_FOUND，不做元数据兜底冒充。
    return { ...emptyScope(), retrieval: summary }
  }

  // ── 表：检索命中 + 字段归并 + 指标/清洗来源表扩展 ──────────────────────
  const tableTargets = recallTableIds.slice(0, maxTableDetails)
  if (recallTableIds.length > tableTargets.length) {
    issues.push({
      code: "E_TABLE_DETAILS_TRUNCATED",
      severity: "warning",
      message: `检索命中 ${recallTableIds.length} 张表（含字段命中归并 ${fieldTableIds.length} 张），表详情只装载前 ${tableTargets.length} 张（上限 ${maxTableDetails}）。`,
    })
  }
  const tables = await fetchTableDetails(tableTargets, issues, "E_TABLE_DETAIL_UNAVAILABLE", modelVersion)

  // ── 指标 / 清洗规则详情 ────────────────────────────────────────
  const metricTargets = metricIds.slice(0, maxMetrics)
  if (metricIds.length > metricTargets.length) {
    issues.push({
      code: "E_METRICS_TRUNCATED",
      severity: "warning",
      message: `检索命中 ${metricIds.length} 条指标，本次只装载 ${metricTargets.length} 条（上限 ${maxMetrics}）。`,
    })
  }
  const metricDetails = await fetchAssetDetails(metricTargets, issues, "E_METRIC_DETAIL_UNAVAILABLE", modelVersion)
  const metrics = metricTargets
    .map((id) => metricDetails.get(id))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(metricModel)
    .sort((a, b) => a.code.localeCompare(b.code))
  if (metrics.length < metricTargets.length) {
    issues.push({
      code: "E_METRIC_DETAILS_PARTIAL",
      severity: "warning",
      message: `${metricTargets.length - metrics.length} 条指标详情读取失败（payload 缺失），相关口径以详情缺失处理。`,
    })
  }

  const cleaningDetails = await fetchAssetDetails(cleaningIds, issues, "E_CLEANING_DETAIL_UNAVAILABLE", modelVersion)
  const cleaningRules = cleaningIds
    .map((id) => cleaningDetails.get(id))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(cleaningModelOf)
  const cleaningVersionTotal = cleaningRules.filter((rule) => rule.entityType === "CleaningVersion").length
  if (cleaningRules.length < cleaningIds.length) {
    issues.push({
      code: "E_CLEANING_DETAILS_PARTIAL",
      severity: "warning",
      message: `${cleaningIds.length - cleaningRules.length} 条清洗规则/版本详情读取失败，质量要求相关章节以缺口处理。`,
    })
  }

  // 指标/清洗的 fromField、appliesToField 指向的表往往不会被同一关键词召回，
  // 但它们是口径落地与清洗生效的位置——按关系补齐，文档才能自洽。
  const loadedTableIds = new Set(tables.map((table) => table.assetId))
  const expanded = reachableTableIds([...metricDetails.values(), ...cleaningDetails.values()]).filter(
    (id) => !loadedTableIds.has(id),
  )
  const expandedTargets = expanded.slice(0, MAX_EXPANDED_TABLES)
  if (expanded.length > expandedTargets.length) {
    issues.push({
      code: "E_TABLE_EXPANSION_TRUNCATED",
      severity: "warning",
      message: `指标/清洗规则关联的来源表还有 ${expanded.length - expandedTargets.length} 张未装载（扩展上限 ${MAX_EXPANDED_TABLES}），源表引用可能不完整。`,
    })
  }
  if (expandedTargets.length > 0) {
    const expandedTables = await fetchTableDetails(
      expandedTargets,
      issues,
      "E_TABLE_DETAIL_UNAVAILABLE",
      modelVersion,
    )
    tables.push(...expandedTables)
  }
  tables.sort((a, b) => a.display.localeCompare(b.display))

  return {
    tables,
    metrics,
    cleaningRules,
    tableTotal: recallTableIds.length + expandedTargets.length,
    metricTotal: metricIds.length,
    cleaningRuleTotal: cleaningIds.length,
    cleaningVersionTotal,
    assetIds: [
      ...tables.map((table) => table.assetId),
      ...metrics.map((metric) => metric.assetId),
      ...cleaningRules.map((rule) => rule.assetId),
    ],
    retrieval: summary,
  }
}

/** 钉定重载：S0 已决定范围，这里只按 id 读全（不重新检索，避免同一 run 漂移）。 */
async function loadPinnedScope(
  assetIds: string[],
  options: LoadModelOptions,
  issues: ModelIssue[],
): Promise<ScopeData> {
  const tableIds = assetIds.filter((id) => id.startsWith("table:"))
  const metricIds = assetIds.filter((id) => id.startsWith("metric:"))
  const otherIds = assetIds.filter((id) => !id.startsWith("table:") && !id.startsWith("metric:"))

  const tables = await fetchTableDetails(tableIds, issues, "E_TABLE_DETAIL_UNAVAILABLE", options.modelVersion)
  tables.sort((a, b) => a.display.localeCompare(b.display))
  const metricDetails = await fetchAssetDetails(metricIds, issues, "E_METRIC_DETAIL_UNAVAILABLE", options.modelVersion)
  const metrics = metricIds
    .map((id) => metricDetails.get(id))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(metricModel)
    .sort((a, b) => a.code.localeCompare(b.code))

  const otherDetails = await fetchAssetDetails(otherIds, issues, "E_ASSET_DETAIL_UNAVAILABLE", options.modelVersion)
  const cleaningRules: CleaningRuleModel[] = []
  for (const id of otherIds) {
    const detail = otherDetails.get(id)
    if (!detail) continue
    if (detail.entityType === "CleaningRule" || detail.entityType === "CleaningVersion") {
      cleaningRules.push(cleaningModelOf(detail))
    }
  }
  if (otherIds.length > cleaningRules.length) {
    issues.push({
      code: "E_ASSET_TYPE_UNEXPECTED",
      severity: "warning",
      message: `${otherIds.length - cleaningRules.length} 个钉定资产不是清洗规则/版本，已忽略（本次只重载表/指标/清洗）。`,
    })
  }

  const terms = options.keywords ?? []
  return {
    tables,
    metrics,
    cleaningRules,
    tableTotal: tableIds.length,
    metricTotal: metricIds.length,
    cleaningRuleTotal: cleaningRules.length,
    cleaningVersionTotal: cleaningRules.filter((rule) => rule.entityType === "CleaningVersion").length,
    assetIds,
    retrieval: pinnedRetrievalSummary(terms, {
      table: tables.length,
      metric: metrics.length,
      cleaning: cleaningRules.length,
    }),
  }
}

function countsOf(scope: ScopeData): Record<string, number> {
  return {
    table: scope.tables.length,
    metric: scope.metrics.length,
    cleaning: scope.cleaningRules.length,
  }
}

/** 五态 → issues：状态必须显式暴露，不能把 AMBIGUOUS/NOT_FOUND 当成功静默处理。 */
function applyRetrievalStatusIssues(
  vo: RetrievalSearchVO,
  summary: RetrievalRunSummary,
  issues: ModelIssue[],
): void {
  if (vo.status === "AMBIGUOUS") {
    const names = (vo.candidates ?? [])
      .slice(0, 5)
      .map((item) => item.displayName || item.assetId)
      .join("、")
    issues.push({
      code: "E_RETRIEVAL_AMBIGUOUS",
      severity: "warning",
      message: `检索命中多个同分候选，范围未收敛：${names || "见 retrieval.candidates"}。写文档前应向用户确认目标对象（或在第 9 章登记口径歧义）。`,
    })
  }
  if (vo.status === "PARTIAL") {
    const gaps = summary.gaps.length > 0 ? summary.gaps.join("、") : "命中项存在缺口"
    issues.push({
      code: "E_RETRIEVAL_PARTIAL",
      severity: "warning",
      message: `检索结果不完整（${gaps}）；相关章节必须按缺口转述，不得补全。`,
    })
  }
  if (vo.status === "UNMAPPED") {
    issues.push({
      code: "E_RETRIEVAL_UNMAPPED",
      severity: "warning",
      message: "本体未建模该业务对象（UNMAPPED）；只能按用户需求写「拟新增」，不得写成已有资产。",
    })
  }
  if (vo.status === "NOT_FOUND") {
    const tried = summary.terms.length > 0 ? summary.terms.join("、") : "无"
    const next = summary.next.length > 0 ? summary.next.join("；") : "请补充业务词后重试"
    issues.push({
      code: "E_RETRIEVAL_NOT_FOUND",
      severity: "blocking",
      message: `本体检索未找到与需求相关的表/指标/清洗规则（检索词：${tried}）。${next}。禁止臆造库表名与指标。`,
    })
    return
  }
  if (vo.relaxed && vo.relaxed.length > 0) {
    issues.push({
      code: "E_RETRIEVAL_RELAXED",
      severity: "warning",
      message: `检索放宽了结构过滤（${vo.relaxed.join("、")}）才命中；范围可能包含其他环境/分层/业务域的资产，需在文档中说明。`,
    })
  }
  if (vo.stale) {
    issues.push({
      code: "E_RETRIEVAL_INDEX_STALE",
      severity: "warning",
      message: "检索索引落后于当前状态修订（stale=true），命中可能不是最新发布清单；关键资产请用 req-context/req-query 复核。",
    })
  }
  if (vo.truncated || vo.scanCapped) {
    issues.push({
      code: "E_RETRIEVAL_TRUNCATED",
      severity: "warning",
      message: `检索结果被截断（truncated=${Boolean(vo.truncated)}，scanCapped=${Boolean(vo.scanCapped)}）；请收窄业务词或提高 retrievalLimit 后重试。`,
    })
  }
}

/**
 * 装载本体模型。model/current 不可达或整类读取失败时返回失败分支；
 * 局部截断/详情缺失只记 issues，不阻断（partial 允许产出，但必须转述）。
 */
export async function loadModel(options: LoadModelOptions = {}): Promise<LoadModelResult> {
  const maxDetails = options.maxDetailsPerType ?? DEFAULT_MAX_DETAILS
  const issues: ModelIssue[] = []

  const currentResult = await getStateCurrent()
  if (currentResult.status !== "ok") {
    return {
      ok: false,
      code: currentResult.code || "E_MODEL_UNAVAILABLE",
      message: `读取当前状态修订失败：${currentResult.message}。请确认后端可用且已在平台发布过状态修订。`,
      retryable: currentResult.retryable,
    }
  }
  if (!currentResult.data) {
    return {
      ok: false,
      code: "E_MODEL_EMPTY",
      message: "读取当前状态修订返回空数据：请先补录库表/指标并在平台发布状态修订以固化清单。",
      retryable: true,
    }
  }
  const current: StateRevisionVO = currentResult.data
  const modelVersion = options.modelVersion ?? current.stateRevision
  if (!modelVersion || modelVersion <= 0) {
    return {
      ok: false,
      code: "E_MODEL_EMPTY",
      message: "后端还没有任何状态修订：请先补录库表/指标并在平台发布状态修订以固化清单。",
      retryable: false,
    }
  }
  if (options.modelVersion && options.modelVersion !== current.stateRevision) {
    issues.push({
      code: "E_PINNED_HISTORY",
      severity: "warning",
      message: `钉定历史清单 modelVersion=${options.modelVersion}（当前 ${current.stateRevision}）；库表详情不支持历史版本，字段按 readHead 返回。`,
    })
  }

  const assetIds = (options.assetIds ?? []).map((id) => id.trim()).filter(Boolean)
  const wantsRetrieval = Boolean(options.query?.trim() || options.keywords?.length)
  const historyPin = Boolean(options.modelVersion && options.modelVersion !== current.stateRevision)

  let scope: ScopeData
  try {
    if (assetIds.length > 0) {
      scope = await loadPinnedScope(assetIds, options, issues)
    } else if (wantsRetrieval && historyPin) {
      issues.push({
        code: "E_RETRIEVAL_VERSION_UNSUPPORTED",
        severity: "warning",
        message: `历史状态修订 ${options.modelVersion} 没有检索索引（P0 只索引当前版本 ${current.stateRevision}）；本次按全量清单装载。`,
      })
      scope = await loadCatalogScope(options, modelVersion, issues)
    } else if (wantsRetrieval) {
      scope = await loadRetrievalScope(options, current, modelVersion, issues)
    } else {
      scope = await loadCatalogScope(options, modelVersion, issues)
    }
  } catch (error) {
    const detail = error as { code?: string; retryable?: boolean }
    return {
      ok: false,
      code: detail.code ?? "E_MODEL_UNAVAILABLE",
      message: error instanceof Error ? error.message : String(error),
      retryable: detail.retryable ?? true,
    }
  }

  const { tables, metrics, cleaningRules, retrieval } = scope

  // 装载 sanity 自检（2026-11-27）：命中表 100% 无字段是异常比例——正常项目即使
  // 元数据不全也极少全军覆没。此前 E_TABLE_NO_FIELD ×24 实为解析 bug，却因「降级
  // 不阻断」被当成平台数据缺失写进了整份文档。此告警提示先排查装载/接口，再决定
  // 是否按「数据缺失」写作。
  if (tables.length > 0 && tables.every((table) => table.fields.length === 0)) {
    issues.push({
      code: "E_TABLE_FIELDS_ALL_EMPTY",
      severity: "warning",
      message: `本次装载的 ${tables.length} 张表全部没有字段信息——异常比例，疑似表详情接口异常或平台侧未登记字段（而非过滤/关键词问题）。请先用平台「库表信息」页面或 req-query 抽查 1-2 张表核实：若平台有字段，应排查装载链路而不是按「数据缺失」写作。`,
    })
  }

  // ── 数据任务（全局拓扑，检索不覆盖；用于第 5 章时效对齐）─────────
  const tasksLoaded = await loadTypedAssets("DataTask", modelVersion, maxDetails, maxDetails, issues)
  const tasks = tasksLoaded.summaries
    .map((summary) => tasksLoaded.details.get(summary.assetId))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(taskModel)

  // ── G2 业务元数据（域/过程/术语）────────────────────────────────
  const domainsPaged = await pageAll<BusinessDomainVO>(
    (current_, size) => listBusinessDomains({ current: current_, size }),
    200,
  )
  if ("error" in domainsPaged) {
    issues.push({
      code: "E_DOMAINS_UNAVAILABLE",
      severity: "warning",
      message: `业务域读取失败（${domainsPaged.error.code}）：${domainsPaged.error.message}`,
    })
  }
  const processesPaged = await pageAll<BusinessProcessVO>(
    (current_, size) => listBusinessProcesses({ current: current_, size }),
    200,
  )
  if ("error" in processesPaged) {
    issues.push({
      code: "E_PROCESSES_UNAVAILABLE",
      severity: "warning",
      message: `业务过程读取失败（${processesPaged.error.code}）：${processesPaged.error.message}`,
    })
  }
  const termsPaged = await pageAll<BusinessTermSummaryVO>(
    (current_, size) => listBusinessTerms({ current: current_, size }),
    200,
  )
  if ("error" in termsPaged) {
    issues.push({
      code: "E_TERMS_UNAVAILABLE",
      severity: "warning",
      message: `业务术语读取失败（${termsPaged.error.code}）：${termsPaged.error.message}`,
    })
  }

  if (tables.length === 0 && metrics.length === 0 && !issues.some((issue) => issue.severity === "blocking")) {
    issues.push({
      code: "E_MODEL_EMPTY_SCOPE",
      severity: "blocking",
      message: "装载结果没有任何库表与指标：无法产出需求文档。请确认过滤条件，或先在平台补齐本体资产（SourceEntity/字段）。",
    })
  }

  const scopeKind: ModelScope =
    assetIds.length > 0 ? "pinned" : scope.retrieval && scope.retrieval.status !== "UNAVAILABLE" ? "retrieval" : "catalog"

  return {
    ok: true,
    model: {
      modelVersion,
      manifestHash: current.manifestHash,
      publishedAt: null,
      entryCount: current.entryCount,
      filters: {
        keyword: options.keyword?.trim() || undefined,
        cluster: options.cluster?.trim() || undefined,
        database: options.database?.trim() || undefined,
        query: options.query?.trim() || undefined,
        keywords: options.keywords?.length ? [...options.keywords] : undefined,
        // 只有检索真正收敛时才钉 assetId；回退/历史版本的旧路径保留 keyword 重放，
        // 避免把「全量清单里已装载的那一小部分」误当成完整范围。
        assetIds: scopeKind === "retrieval" || scopeKind === "pinned" ? scope.assetIds : undefined,
        scope: scopeKind,
      },
      tables,
      tableTotal: scope.tableTotal,
      metrics,
      metricTotal: scope.metricTotal,
      cleaningRules,
      cleaningRuleTotal: scope.cleaningRuleTotal,
      cleaningVersionTotal: scope.cleaningVersionTotal,
      tasks,
      taskTotal: tasksLoaded.total,
      domains: "items" in domainsPaged ? domainsPaged.items : [],
      processes: "items" in processesPaged ? processesPaged.items : [],
      terms: "items" in termsPaged ? termsPaged.items : [],
      ...(retrieval ? { retrieval } : {}),
      issues,
      truncated: issues.some((issue) => issue.code.endsWith("_TRUNCATED")),
      loadedAt: new Date().toISOString(),
    },
  }
}

/** 证据/报告用的稳定摘要（不含 payload，避免证据文件过大）。 */
export function modelSummary(model: OntologyModel): JsonObject {
  return {
    modelVersion: model.modelVersion,
    manifestHash: model.manifestHash ?? null,
    publishedAt: model.publishedAt ?? null,
    entryCount: model.entryCount ?? null,
    filters: model.filters ?? {},
    scope: model.filters?.scope ?? "catalog",
    tableTotal: model.tableTotal,
    tablesLoaded: model.tables.length,
    metricTotal: model.metricTotal,
    metricsLoaded: model.metrics.length,
    cleaningRuleTotal: model.cleaningRuleTotal,
    cleaningVersionTotal: model.cleaningVersionTotal,
    taskTotal: model.taskTotal,
    domains: model.domains.length,
    processes: model.processes.length,
    terms: model.terms.length,
    retrieval: model.retrieval ?? null,
    truncated: model.truncated,
    loadedAt: model.loadedAt,
    issues: model.issues,
  }
}

export function modelBlockers(model: OntologyModel): string[] {
  return model.issues.filter((issue) => issue.severity === "blocking").map((issue) => `${issue.code}: ${issue.message}`)
}

export function modelWarnings(model: OntologyModel): string[] {
  return model.issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.code}: ${issue.message}`)
}

export type { RetrievalHit, RetrievalRunSummary }
