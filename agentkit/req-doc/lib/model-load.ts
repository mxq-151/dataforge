/**
 * 本体模型装载（2026-11-26 改版读面）。
 *
 * 生成管线（snapshots/generations）已下线，数据来源改为生命周期清单：
 * 1. `GET /model/current` 钉 modelVersion（显式 modelVersion 优先，可读历史清单）；
 * 2. G5 `/tables` 分页拉库表清单 + 逐表详情（字段/PK/FK，详情按 readHead，不支持历史版本）；
 * 3. G3 `/assets` 按 entityType=Metric/CleaningRule/CleaningVersion/DataTask 读发布版，
 *    Metric 逐个取详情（口径/计算契约），其余只留摘要 + 少量详情；
 * 4. G2 `/business-domains` `/business-processes` `/business-terms` 分页读业务元数据。
 *
 * 任何缺失/截断都进 `issues` 显式暴露，不编造表、列、指标或口径。
 * 注意：本模块没有 projectKey 概念——新模型接口是全局单例，域归属靠 G2 业务域
 * 与对话确认做软映射，不再有 SubjectDomain/contains 结构关联。
 */
import {
  getAsset,
  getModelCurrent,
  getTableDetail,
  listAssets,
  listBusinessDomains,
  listBusinessProcesses,
  listBusinessTerms,
  listTables,
  type AssetDetailVO,
  type AssetSummaryVO,
  type BusinessDomainVO,
  type BusinessProcessVO,
  type BusinessTermSummaryVO,
  type JsonObject,
  type ModelVersionVO,
  type OntologyResult,
  type PageVO,
} from "../../shared/lib/ontology"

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

export type OntologyModel = {
  modelVersion: number
  manifestHash?: string | null
  publishedAt?: string | null
  entryCount?: number | null
  /** 本次装载的过滤条件（keyword 为本地匹配原词；文档头与 handoff 展示用）。 */
  filters: { keyword?: string; cluster?: string; database?: string }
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
  issues: ModelIssue[]
  truncated: boolean
  loadedAt: string
}

export type LoadModelOptions = {
  /** 钉历史清单版本；缺省取 /model/current。 */
  modelVersion?: number
  /**
   * 表关键词过滤（**本地匹配**，不走服务端）：assetId 全串子串、大小写不敏感、
   * 空格/逗号分隔多词 OR（如 `customer household income`）。清单摘要全量拉取
   * （便宜），表字段详情只拉命中表（贵）——生产全库上千张时靠它控制成本。
   */
  keyword?: string
  /** 集群过滤（G5 服务端等值过滤）。 */
  cluster?: string
  /** 数据库过滤（G5 服务端等值过滤）。 */
  database?: string
  /** 清单摘要拉取上限（默认 2000；摘要便宜，一般不用调）。 */
  maxTables?: number
  /** 表详情拉取上限（默认 80；命中表更多时记 E_TABLE_DETAILS_TRUNCATED）。 */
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
      if (result.status !== "ok" || !result.data) {
        return Promise.reject(new Error(`${result.code}: ${result.message}`))
      }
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

/**
 * 装载本体模型。model/current 不可达或整个类型面读取失败时返回失败分支；
 * 局部截断/详情缺失只记 issues，不阻断（partial 允许产出，但必须转述）。
 */
export async function loadModel(options: LoadModelOptions = {}): Promise<LoadModelResult> {
  const maxMetrics = options.maxMetrics ?? DEFAULT_MAX_METRICS
  const maxDetails = options.maxDetailsPerType ?? DEFAULT_MAX_DETAILS
  const issues: ModelIssue[] = []

  const currentResult = await getModelCurrent()
  if (currentResult.status !== "ok" || !currentResult.data) {
    return {
      ok: false,
      code: currentResult.code || "E_MODEL_UNAVAILABLE",
      message: `读取当前模型版本失败：${currentResult.message}。请确认后端可用且已发布过模型（POST /model/publish）。`,
      retryable: currentResult.retryable,
    }
  }
  const current: ModelVersionVO = currentResult.data
  const modelVersion = options.modelVersion ?? current.modelVersion
  if (!modelVersion || modelVersion <= 0) {
    return {
      ok: false,
      code: "E_MODEL_EMPTY",
      message: "后端还没有任何模型版本：请先补录库表/指标并 POST /ontology/v1/model/publish 固化清单。",
      retryable: false,
    }
  }
  if (options.modelVersion && options.modelVersion !== current.modelVersion) {
    issues.push({
      code: "E_PINNED_HISTORY",
      severity: "warning",
      message: `钉定历史清单 modelVersion=${options.modelVersion}（当前 ${current.modelVersion}）；库表详情不支持历史版本，字段按 readHead 返回。`,
    })
  }

  // ── 库表（G5：两阶段装载）────────────────────────────────────────
  // 阶段 1：清单摘要全量拉取（cluster/database 仍走服务端等值过滤；keyword 不传服务端）。
  // 阶段 2：详情只拉 keyword 本地命中的表——逐表详情是最贵的操作（生产全库上千张
  // 时全量拉详情会把装载拖垮），必须按需。
  const maxSummaries = options.maxTables ?? DEFAULT_MAX_TABLE_SUMMARIES
  const maxTableDetails = options.maxTableDetails ?? DEFAULT_MAX_TABLE_DETAILS
  const keywords = parseKeywords(options.keyword)
  const tablesPaged = await pageAll<AssetSummaryVO>(
    (current_, size) =>
      listTables({ current: current_, size, cluster: options.cluster, database: options.database }),
    maxSummaries,
  )
  if ("error" in tablesPaged) {
    return {
      ok: false,
      code: tablesPaged.error.code,
      message: `读取库表清单失败：${tablesPaged.error.message}`,
      retryable: tablesPaged.error.retryable,
    }
  }
  const tableTotalAll = tablesPaged.total
  const matchedSummaries = tablesPaged.items.filter((summary) => keywordMatches(summary.assetId, keywords))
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
      message: `未指定 keyword 且全库共 ${tableTotalAll} 张表，超出建议写作范围（>${SCOPE_WIDE_THRESHOLD}）。应从用户需求提取英文表名词根（空格分隔多词，如 customer household）重新装载，或与用户确认范围后再写作。`,
    })
  }
  if (tableTotalAll > tablesPaged.items.length) {
    issues.push({
      code: "E_TABLES_TRUNCATED",
      severity: "warning",
      message: `库表清单共 ${tableTotalAll} 张，摘要只拉取 ${tablesPaged.items.length} 张（上限 ${maxSummaries}）`,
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
  const tables: TableModel[] = []
  if (detailTargets.length > 0) {
    // mapWithConcurrency 返回 { item: 清单摘要, value: 表详情 }：payload/fields 只在 value 上，
    // 误读 item 会导致所有表 fields 恒为空（2026-11-27 修复的 E_TABLE_NO_FIELD ×N 根因）。
    const details = await mapWithConcurrency(detailTargets, 6, async (summary) => {
      const result = await getTableDetail(summary.assetId)
      if (result.status !== "ok" || !result.data) {
        return Promise.reject(new Error(`${result.code}: ${result.message}`))
      }
      return result.data
    })
    for (const entry of details) {
      if ("error" in entry) {
        issues.push({
          code: "E_TABLE_DETAIL_UNAVAILABLE",
          severity: "warning",
          message: `表 ${entry.item.assetId} 详情读取失败：${entry.error}`,
          assetIds: [entry.item.assetId],
        })
        continue
      }
      const detail = entry.value
      const parsed = parseTableAssetId(detail.assetId)
      const payload = obj(detail.payload)
      tables.push({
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
      })
    }
  }
  // 装载 sanity 自检（2026-11-27）：命中表 100% 无字段是异常比例——正常项目即使
  // 元数据不全也极少全军覆没。本次 E_TABLE_NO_FIELD ×24 实为解析 bug，却因「降级
  // 不阻断」被当成平台数据缺失写进了整份文档。此告警提示先排查装载/接口，再决定
  // 是否按「数据缺失」写作。
  if (detailTargets.length > 0 && tables.length > 0 && tables.every((table) => table.fields.length === 0)) {
    issues.push({
      code: "E_TABLE_FIELDS_ALL_EMPTY",
      severity: "warning",
      message: `本次装载的 ${tables.length} 张表全部没有字段信息——异常比例，疑似表详情接口异常或平台侧未登记字段（而非过滤/关键词问题）。请先用平台「库表信息」页面或 req-query 抽查 1-2 张表核实：若平台有字段，应排查装载链路而不是按「数据缺失」写作。`,
    })
  }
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
  // 无详情的摘要也要出现在计数里（issue 提示哪条读不到）
  if (metrics.length < metricsLoaded.summaries.length) {
    issues.push({
      code: "E_METRIC_DETAILS_PARTIAL",
      severity: "warning",
      message: `${metricsLoaded.summaries.length - metrics.length} 条指标只有摘要没有详情（payload 缺失），相关口径以详情缺失处理`,
    })
  }

  // ── 清洗规则 / 清洗版本 / 数据任务（摘要为主，详情限量）──────────
  const cleaning = await loadTypedAssets("CleaningRule", modelVersion, maxDetails, maxDetails, issues)
  const cleaningVersions = await loadTypedAssets("CleaningVersion", modelVersion, maxDetails, 0, issues)
  const tasksLoaded = await loadTypedAssets("DataTask", modelVersion, maxDetails, maxDetails, issues)
  const cleaningRules: CleaningRuleModel[] = cleaning.summaries.map((summary) => ({
    assetId: summary.assetId,
    state: summary.state,
    versionNo: summary.versionNo,
    payload: obj(cleaning.details.get(summary.assetId)?.payload),
  }))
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

  if (tables.length === 0 && metrics.length === 0) {
    issues.push({
      code: "E_MODEL_EMPTY_SCOPE",
      severity: "blocking",
      message: "装载结果没有任何库表与指标：无法产出需求文档。请确认过滤条件或先补录数据（POST /tables）。",
    })
  }

  return {
    ok: true,
    model: {
      modelVersion,
      manifestHash: current.manifestHash,
      publishedAt: current.publishedAt,
      entryCount: current.entryCount,
      filters: {
        keyword: options.keyword?.trim() || undefined,
        cluster: options.cluster?.trim() || undefined,
        database: options.database?.trim() || undefined,
      },
      tables,
      tableTotal: tableTotalAll,
      metrics,
      metricTotal: metricsLoaded.total,
      cleaningRules,
      cleaningRuleTotal: cleaning.total,
      cleaningVersionTotal: cleaningVersions.total,
      tasks,
      taskTotal: tasksLoaded.total,
      domains: "items" in domainsPaged ? domainsPaged.items : [],
      processes: "items" in processesPaged ? processesPaged.items : [],
      terms: "items" in termsPaged ? termsPaged.items : [],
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
