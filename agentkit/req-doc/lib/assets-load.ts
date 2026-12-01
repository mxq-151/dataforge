/**
 * 资源装载（assets-load，2026-12-01 对齐后端本体词表 v1.22）。
 *
 * 数据来源优先级：
 * 1. `assetIds`（run 重载）：S0 已钉定资源，只按 id 读详情，保证同一 run 内不漂移；
 * 2. `query` / `keywords`（新需求）：`POST /ontology/v2/retrieval/search` 按需求召回
 *    已发布资产（hits 含 entityType/assetVersion），再按 assetId 读全，
 *    并从指标的 fromField、清洗规则的 appliesToField 扩展来源表；
 * 3. 旧路径（keyword / 全量）：`/v2/assets` 的 SourceEntity 分页清单 + 本地
 *    cluster/db/keyword 过滤 + 逐表 `/v2/assets?assetId` 读详情（字段按 hasField 逐资产读）。
 *
 * 版本口径（2026-11-30）：首次装载解析一次发布版，此后所有读请求显式携带同一个
 * publishVersion；本模块只接受内部传入的钉定版本，不自己解析「当前版本」，也绝不切换版本。
 * 钉定版本被服务端回收（只保留最近 10 个发布版）时返回 E_PINNED_VERSION_EXPIRED，
 * 由工具层提示用户新建 run。
 *
 * 模型口径（词表 v1.22）：SourceEntity/SourceField/Metric/Dimension/AnalyticScene/
 * BusinessGoal/BusinessEntity/BusinessRelation/LineageEdge/QualityRule/AcceptanceItem/
 * DeliveryObject/OpenQuestion/CleaningRule/CleaningVersion/DataTask/BusinessDomain/
 * BusinessTerm；关系的权威来源是 `relations`，payload 只承载展示字段。资产内容按
 * `{ payload, relations }` 双包解析（`assets_info.asset_payload` 的存储形态），旧平铺
 * 形态只作兼容。任何缺失/截断都进 `issues` 显式暴露，不编造。
 */
import {
  getAsset,
  listAssets,
  listBusinessDomains,
  listBusinessTerms,
  searchResources,
  type AssetDetailVO,
  type AssetSummaryVO,
  type BusinessDomainVO,
  type BusinessTermSummaryVO,
  type JsonObject,
  type OntologyResult,
  type PageVO,
  type SearchResultVO,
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
import {
  PINNED_VERSION_EXPIRED,
  VERSION_EXPIRED_MESSAGE,
  resolveCurrentPinnedVersion,
  sanitizeVersionText,
  verifyPinnedVersion,
  type PinnedVersionInfo,
} from "./version"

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
  sensitivityLevel?: string
  comment?: string
  ordinal?: number
  referencedTable?: string
  referencedColumn?: string
}

/** v1.17 SourceEntity.payload.foreignKeys 的逐条声明（权威外键，含证据字段）。 */
export type ForeignKeyModel = {
  name?: string
  fields: string[]
  refTable?: string
  refFields: string[]
  source?: string
  confidence?: string
  enforced?: boolean
}

export type TableModel = {
  assetId: string
  cluster?: string
  db?: string
  name: string
  display: string
  comment?: string
  kind?: string
  layerCode?: string
  sensitivityLevel?: string
  uniquenessEvidence?: string
  keyFields: string[]
  foreignKeys: ForeignKeyModel[]
  /** 业务域码：payload.businessDomains（展示冗余）+ relations.belongsToBusinessDomain（v1.17 一等关系）。 */
  businessDomains: string[]
  state: string
  assetVersion: number
  fields: FieldModel[]
}

export type ComputationModel = {
  kind: "agg" | "derived" | "expr" | "unknown"
  agg?: string
  formula?: string
  nullHandling?: string
  operands?: JsonObject
  joinPath?: JsonObject
  raw?: JsonObject
}

export type MetricModel = {
  assetId: string
  code: string
  name: string
  caliber?: string
  unit?: string
  refresh?: string
  /** 指标类型：payload.indicatorKind（v1.22 新增 atomic/derived/composite）。 */
  indicatorKind?: string
  /** payload.grain 为历史字段，v1.17 无该形状；有则展示，无则空。 */
  grain?: string
  /** 时间字段：payload.timeBinding.eventTimeField（v1.22 起 timeField 关系已收敛到 payload）。 */
  timeField?: string
  additivity?: string
  direction?: string
  sourceTable?: string
  /** 来源列名（relations.fromField 或 payload.fields）。 */
  sourceFields: string[]
  /** 来源字段资产 id（relations.fromField）。 */
  sourceFieldIds: string[]
  /** 维度资产 id：relations.sliceableBy（v1.22 起 hasDimension 已下线）。 */
  dimensionIds: string[]
  /** 清洗版本资产 id：relations.usesCleaning。 */
  cleaningVersionIds: string[]
  computation: ComputationModel
  state: string
  assetVersion: number
  payload: JsonObject
  relations: Record<string, string[]>
}

export type CleaningRuleModel = {
  assetId: string
  /** CleaningRule / CleaningVersion：检索只回 kind=cleaning，靠详情区分。 */
  entityType?: string
  state: string
  assetVersion: number
  /** CleaningRule：ruleCode / action / phase / executionOrder / idempotency / target。 */
  ruleCode?: string
  action?: string
  phase?: string
  executionOrder?: number
  idempotency?: string
  target?: string
  /** CleaningVersion：sourceTable / rulesetCode / cleaningVersion / scope / materialization / outputTable / jobRef。 */
  sourceTable?: string
  rulesetCode?: string
  cleaningVersion?: string
  scope?: string
  materialization?: string
  outputTable?: string
  jobRef?: string
  /** 作用字段 / 引用自定义动作（relations）。 */
  targetsFieldIds: string[]
  customActionIds: string[]
  payload: JsonObject
  relations: Record<string, string[]>
}

export type TaskModel = {
  assetId: string
  state: string
  assetVersion: number
  /** DataTask payload：{jobName, namespace}；供渲染与交付映射沿用 jobId 形状。 */
  jobId?: JsonObject
  taskType?: string
  codeUri?: string
  description?: string
  reads: string[]
  writes: string[]
  dependsOn: string[]
}

/**
 * 治理类实体（v1.17 词表里除库表/指标/清洗/任务外的业务资产）的通用装载形态。
 * payload/relations 原样保留，视图层按实体类型取字段，不在装载层臆造业务含义。
 */
export type NarrativeAssetModel = {
  assetId: string
  entityType: string
  name?: string
  state: string
  assetVersion: number
  payload: JsonObject
  relations: Record<string, string[]>
}

export type NarrativeBucket = {
  items: NarrativeAssetModel[]
  total: number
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
  /**
   * 本 run 固定的发布版号：**只用于内部读取与 run 状态钉定**，
   * 禁止写入工具返回、文档、审查报告或 handoff（不得暴露给 LLM）。
   */
  publishVersion: number
  contentHash?: string | null
  publishedAt?: string | null
  assetCount?: number | null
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
  tasksTotal: number
  dimensions: NarrativeBucket
  analyticScenes: NarrativeBucket
  businessGoals: NarrativeBucket
  businessEntities: NarrativeBucket
  businessRelations: NarrativeBucket
  lineageEdges: NarrativeBucket
  qualityRules: NarrativeBucket
  acceptanceItems: NarrativeBucket
  deliveryObjects: NarrativeBucket
  openQuestions: NarrativeBucket
  domains: BusinessDomainVO[]
  terms: BusinessTermSummaryVO[]
  /** 需求检索的命中/证据/缺口；旧路径为 undefined。 */
  retrieval?: RetrievalRunSummary
  issues: ModelIssue[]
  truncated: boolean
  loadedAt: string
}

export type LoadModelOptions = {
  /**
   * 本 run 已钉定的发布版（内部参数，只由 onto-retrieve/access 层传入）。
   * 缺省表示「建 run」：解析一次当前成功发布版；给定则绝不重新解析、绝不切换。
   */
  publishVersion?: number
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

/** relations 取值统一成 string[]（后端可能是单值或数组）。 */
function relationValues(relations: JsonObject | undefined, key: string): string[] {
  const value = obj(relations)[key]
  const list = Array.isArray(value) ? value : [value]
  return list.filter((item): item is string => typeof item === "string" && item.length > 0)
}

/** 资产 id → 末段（字段 assetId 形如 table:{...}/{table}/{column}）。 */
function assetTail(assetId: string): string {
  const body = assetId.includes(":") ? assetId.slice(assetId.indexOf(":") + 1) : assetId
  const segments = body.split("/").filter(Boolean)
  return segments[segments.length - 1] ?? assetId
}

/** 业务域关系值 bdomain:{code} → code。 */
function stripDomainRef(value: string): string {
  return value.startsWith("bdomain:") ? value.slice("bdomain:".length) : value
}

/**
 * 资产内容解包（后端 2026-11 改版后的权威形态）：
 * `assets_info.asset_payload` 的根是 `{ payload: {...}, relations: {...} }`，
 * 业务字段在内层 payload、关系在内层 relations。旧数据/测试夹具可能是平铺 payload，
 * 这里做兼容：内层 payload 非空则用它，relations 同理（detail.relations 作兜底）。
 */
function contentOf(source: { payload?: JsonObject | null; relations?: JsonObject | null }): {
  payload: JsonObject
  relations: JsonObject
} {
  const root = obj(source.payload)
  const inner = obj(root.payload)
  const payload = Object.keys(inner).length > 0 ? inner : root
  const rootRelations = obj(root.relations)
  const relations = Object.keys(rootRelations).length > 0 ? rootRelations : obj(source.relations)
  return { payload, relations }
}

function fieldModel(row: { assetId: string; payload?: JsonObject | null }): FieldModel {
  const payload = contentOf(row).payload
  return {
    id: row.assetId,
    column: str(payload.column) ?? str(payload.name) ?? row.assetId,
    type: str(payload.type) ?? str(payload.dataType),
    nullable: typeof payload.nullable === "boolean" ? payload.nullable : undefined,
    isPrimaryKey: payload.isPrimaryKey === true,
    isPartition: payload.isPartition === true,
    sensitivityLevel: str(payload.sensitivityLevel),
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
    // v1.17：agg 的算子键是 fn；payload.agg 是历史别名。
    agg: str(raw.fn) ?? str(raw.agg) ?? str(payload.agg),
    formula: str(raw.formula) ?? str(payload.formula),
    nullHandling: str(raw.nullHandling),
    operands: Object.keys(obj(raw.operands)).length > 0 ? obj(raw.operands) : undefined,
    joinPath: Object.keys(obj(raw.joinPath)).length > 0 ? obj(raw.joinPath) : undefined,
    raw: Object.keys(raw).length > 0 ? raw : undefined,
  }
}

/** v1.17 SourceEntity.payload.foreignKeys → 结构化外键（无效条目跳过）。 */
function foreignKeysOf(payload: JsonObject): ForeignKeyModel[] {
  const raw = Array.isArray(payload.foreignKeys) ? payload.foreignKeys : []
  const out: ForeignKeyModel[] = []
  for (const item of raw) {
    const node = obj(item)
    const refTable = str(node.refTable)
    if (!refTable) continue
    out.push({
      name: str(node.name),
      fields: arr(node.fields),
      refTable,
      refFields: arr(node.refFields),
      source: str(node.source),
      confidence: str(node.confidence),
      enforced: typeof node.enforced === "boolean" ? node.enforced : undefined,
    })
  }
  return out
}

type TableDetailLike = {
  assetId: string
  assetVersion: number
  state: string
  payload?: JsonObject | null
  relations?: JsonObject | null
  fields: Array<{ assetId: string; payload?: JsonObject | null }>
}

function tableModelOf(detail: TableDetailLike): TableModel {
  const parsed = parseTableAssetId(detail.assetId)
  const content = contentOf(detail)
  const payload = content.payload
  const db = str(payload.db) ?? str(payload.database) ?? parsed.db
  const table = str(payload.table) ?? parsed.name
  const domainValues = [
    ...arr(payload.businessDomains),
    ...relationValues(content.relations, "belongsToBusinessDomain").map(stripDomainRef),
  ]
  return {
    assetId: detail.assetId,
    cluster: str(payload.rawCluster) ?? parsed.cluster,
    db,
    name: table,
    display: db ? `${db}.${table}` : table,
    comment: str(payload.comment) ?? str(payload.name),
    kind: str(payload.tableKind) ?? str(payload.kind),
    layerCode: str(payload.layerCode),
    sensitivityLevel: str(payload.sensitivityLevel),
    uniquenessEvidence: str(payload.uniquenessEvidence),
    keyFields: arr(payload.keyFields).length > 0 ? arr(payload.keyFields) : arr(payload.pkColumns),
    foreignKeys: foreignKeysOf(payload),
    businessDomains: [...new Set(domainValues.filter(Boolean))].sort(),
    state: detail.state,
    assetVersion: detail.assetVersion,
    fields: (detail.fields ?? []).map(fieldModel),
  }
}

/** relations 归一：只保留非空字符串值。 */
function relationMap(relations: JsonObject | null | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [name, raw] of Object.entries(obj(relations))) {
    const values = relationValues({ [name]: raw }, name)
    if (values.length > 0) out[name] = values
  }
  return out
}

function metricModel(detail: AssetDetailVO): MetricModel {
  const content = contentOf(detail)
  const payload = content.payload
  const relations = relationMap(content.relations)
  const code = str(payload.code) ?? detail.assetId
  const fromFields = relations.fromField ?? []
  // payload.fields 是历史字段（列名）；来源列由 relations.fromField 指向字段资产。
  const sourceFields =
    fromFields.length > 0 ? fromFields.map(assetTail) : arr(payload.fields)
  // v1.22：timeField 关系已下线，时间字段权威表示收敛到 payload.timeBinding。
  const timeBinding = obj(payload.timeBinding)
  const eventTimeField = str(timeBinding.eventTimeField)
  return {
    assetId: detail.assetId,
    code,
    name: str(payload.name) ?? code,
    caliber: str(payload.caliber) ?? str(payload.definition),
    unit: str(payload.unit),
    refresh: str(payload.refresh),
    indicatorKind: str(payload.indicatorKind),
    grain: str(payload.grain) ?? str(payload.granularity),
    timeField: eventTimeField ? assetTail(eventTimeField) : str(payload.timeField),
    additivity: str(payload.additivity),
    direction: str(payload.direction),
    sourceTable: str(payload.sourceTable),
    sourceFields: [...new Set(sourceFields)],
    sourceFieldIds: fromFields,
    dimensionIds: [...new Set(relations.sliceableBy ?? [])],
    cleaningVersionIds: relations.usesCleaning ?? [],
    computation: computationOf(payload),
    state: detail.state,
    assetVersion: detail.assetVersion,
    payload,
    relations,
  }
}

function cleaningModelOf(detail: AssetDetailVO): CleaningRuleModel {
  const content = contentOf(detail)
  const payload = content.payload
  const relations = relationMap(content.relations)
  return {
    assetId: detail.assetId,
    entityType: detail.entityType,
    state: detail.state,
    assetVersion: detail.assetVersion,
    ruleCode: str(payload.ruleCode),
    action: str(payload.action),
    phase: str(payload.phase),
    executionOrder: typeof payload.executionOrder === "number" ? payload.executionOrder : undefined,
    idempotency: str(payload.idempotency),
    target: str(payload.target),
    sourceTable: str(payload.sourceTable),
    rulesetCode: str(payload.rulesetCode),
    cleaningVersion: str(payload.cleaningVersion),
    scope: str(payload.scope),
    materialization: str(payload.materialization),
    outputTable: str(payload.outputTable),
    jobRef: str(payload.jobRef),
    targetsFieldIds: [...(relations.targetsField ?? []), ...(relations.appliesToField ?? [])],
    customActionIds: relations.refersCustomAction ?? [],
    payload,
    relations,
  }
}

/**
 * v1.17 DataTask：jobName/namespace 在 payload，reads/writes/dependsOn 是关系；
 * 历史 payload.reads/writes 只作兜底（旧数据）。jobId 兼容对象保留给交付映射。
 */
function taskModel(detail: AssetDetailVO): TaskModel {
  const content = contentOf(detail)
  const payload = content.payload
  const relations = relationMap(content.relations)
  const jobName = str(payload.jobName)
  const namespace = str(payload.namespace)
  const jobId = jobName || namespace ? { namespace: namespace ?? "", jobName: jobName ?? "" } : undefined
  return {
    assetId: detail.assetId,
    state: detail.state,
    assetVersion: detail.assetVersion,
    jobId,
    taskType: str(payload.taskType),
    codeUri: str(payload.codeUri),
    description: str(payload.description),
    reads: relations.reads?.length ? relations.reads : arr(payload.reads),
    writes: relations.writes?.length ? relations.writes : arr(payload.writes),
    dependsOn: relations.dependsOn?.length ? relations.dependsOn : arr(payload.dependsOn),
  }
}

/** 治理类实体：payload/relations 原样保留，名称按实体类型取常用字段。 */
function narrativeModel(detail: AssetDetailVO): NarrativeAssetModel {
  const content = contentOf(detail)
  const payload = content.payload
  return {
    assetId: detail.assetId,
    entityType: detail.entityType,
    name:
      str(payload.name) ??
      str(payload.canonicalName) ??
      str(payload.code) ??
      str(payload.entityCode) ??
      str(payload.relationCode) ??
      str(payload.lineageCode) ??
      str(payload.ruleCode) ??
      str(payload.criterion) ??
      undefined,
    state: detail.state,
    assetVersion: detail.assetVersion,
    payload,
    relations: relationMap(content.relations),
  }
}

/** 按 assetId 读表详情（/assets?assetId + relations.hasField 逐字段读；调用方负责裁剪上限）。 */
async function fetchTableDetails(
  assetIds: string[],
  issues: ModelIssue[],
  failureCode = "E_TABLE_DETAIL_UNAVAILABLE",
  publishVersion?: number,
): Promise<TableModel[]> {
  if (assetIds.length === 0) return []
  const details = await mapWithConcurrency(assetIds, 6, async (assetId) => {
    const result = await getAsset(assetId, publishVersion)
    if (result.status !== "ok") {
      return Promise.reject(new Error(`${result.code}: ${sanitizeVersionText(result.message)}`))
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
        const field = await getAsset(fieldId, publishVersion)
        if (field.status !== "ok") {
          return Promise.reject(new Error(`${field.code}: ${sanitizeVersionText(field.message)}`))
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
      assetVersion: detail.assetVersion,
      state: detail.state,
      payload: detail.payload ?? null,
      relations: detail.relations ?? null,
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
  publishVersion?: number,
): Promise<Map<string, AssetDetailVO>> {
  const details = new Map<string, AssetDetailVO>()
  if (assetIds.length === 0) return details
  const fetched = await mapWithConcurrency(assetIds, 6, async (assetId) => {
    const result = await getAsset(assetId, publishVersion)
    if (result.status !== "ok") {
      return Promise.reject(new Error(`${result.code}: ${sanitizeVersionText(result.message)}`))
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
  publishVersion: number,
  max: number,
  detailLimit: number,
  issues: ModelIssue[],
): Promise<{ summaries: AssetSummaryVO[]; total: number; details: Map<string, AssetDetailVO> }> {
  const paged = await pageAll<AssetSummaryVO>(
    (current, size) =>
      listAssets({ entityType, scope: "published", publishVersion, current, size }),
    max,
  )
  if ("error" in paged) {
    throw Object.assign(new Error(sanitizeVersionText(paged.error.message)), {
      code: paged.error.code,
      retryable: paged.error.retryable,
    })
  }
  const details = new Map<string, AssetDetailVO>()
  const detailTargets = paged.items.slice(0, detailLimit)
  if (detailTargets.length > 0) {
    const fetched = await mapWithConcurrency(detailTargets, 6, async (summary) => {
      const result = await getAsset(summary.assetId, publishVersion)
      if (result.status !== "ok") {
        return Promise.reject(new Error(`${result.code}: ${sanitizeVersionText(result.message)}`))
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
  publishVersion: number,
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
        publishVersion,
        current: current_,
        size,
      }),
    maxSummaries,
  )
  if ("error" in tablesPaged) {
    throw Object.assign(new Error(`读取库表清单失败：${sanitizeVersionText(tablesPaged.error.message)}`), {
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
      message: `未指定检索词且全库共 ${tableTotalAll} 张表，超出建议写作范围（>${SCOPE_WIDE_THRESHOLD}）。应把用户需求原文交给 onto-retrieve 做检索装载，或与用户确认范围后再写作。`,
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
    publishVersion,
  )
  tables.sort((a, b) => a.display.localeCompare(b.display))

  // ── 指标（G3 published + 逐个详情）───────────────────────────────
  const metricsLoaded = await loadTypedAssets("Metric", publishVersion, maxMetrics, maxMetrics, issues)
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

  // ── 清洗规则 / 清洗版本（详情限量；规则与版本都要进第 7 章）────────
  const cleaning = await loadTypedAssets("CleaningRule", publishVersion, maxDetails, maxDetails, issues)
  const cleaningVersions = await loadTypedAssets("CleaningVersion", publishVersion, maxDetails, maxDetails, issues)
  const cleaningRules: CleaningRuleModel[] = [
    ...cleaning.summaries
      .map((summary) => cleaning.details.get(summary.assetId))
      .filter((detail): detail is AssetDetailVO => Boolean(detail))
      .map(cleaningModelOf),
    ...cleaningVersions.summaries
      .map((summary) => cleaningVersions.details.get(summary.assetId))
      .filter((detail): detail is AssetDetailVO => Boolean(detail))
      .map(cleaningModelOf),
  ]
  const cleaningLoaded = cleaningRules.length
  const cleaningExpected = cleaning.summaries.length + cleaningVersions.summaries.length
  if (cleaningLoaded < cleaningExpected) {
    issues.push({
      code: "E_CLEANING_DETAILS_PARTIAL",
      severity: "warning",
      message: `${cleaningExpected - cleaningLoaded} 条清洗规则/版本详情读取失败，第 7 章质量要求以缺口处理。`,
    })
  }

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
  publishVersion: number,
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

  // v2 检索只接受单条 query：把归一后的业务词用空格拼起来（后端自行 AND→OR 降级）。
  // 不限定 entityType，让表/字段/指标/清洗规则一起参与召回；字段命中由 fieldParentTables 归并回父表。
  const result = await searchResources({
    query: terms.join(" "),
    publishVersion,
    limit: Math.max(1, Math.min(options.retrievalLimit ?? DEFAULT_RETRIEVAL_LIMIT, 50)),
  })

  if (result.status !== "ok") {
    issues.push({
      code: "E_RETRIEVAL_UNAVAILABLE",
      severity: "warning",
      message: `本体统一检索不可用（${result.code}）：${result.message}；本次已回退到全量清单装载，范围可能不够聚焦。`,
    })
    const fallback = await loadCatalogScope(options, publishVersion, issues)
    fallback.retrieval = {
      ...pinnedRetrievalSummary(terms, countsOf(fallback)),
      status: "UNAVAILABLE",
      mode,
      next: ["索引恢复后可用同一需求重跑 onto-retrieve 以获得聚焦范围"],
    }
    return fallback
  }

  const vo: SearchResultVO = result.data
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
  const tables = await fetchTableDetails(tableTargets, issues, "E_TABLE_DETAIL_UNAVAILABLE", publishVersion)

  // ── 指标 / 清洗规则详情 ────────────────────────────────────────
  const metricTargets = metricIds.slice(0, maxMetrics)
  if (metricIds.length > metricTargets.length) {
    issues.push({
      code: "E_METRICS_TRUNCATED",
      severity: "warning",
      message: `检索命中 ${metricIds.length} 条指标，本次只装载 ${metricTargets.length} 条（上限 ${maxMetrics}）。`,
    })
  }
  const metricDetails = await fetchAssetDetails(metricTargets, issues, "E_METRIC_DETAIL_UNAVAILABLE", publishVersion)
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

  const cleaningDetails = await fetchAssetDetails(cleaningIds, issues, "E_CLEANING_DETAIL_UNAVAILABLE", publishVersion)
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
      publishVersion,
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
  publishVersion: number,
  issues: ModelIssue[],
): Promise<ScopeData> {
  const tableIds = assetIds.filter((id) => id.startsWith("table:"))
  const metricIds = assetIds.filter((id) => id.startsWith("metric:"))
  const otherIds = assetIds.filter((id) => !id.startsWith("table:") && !id.startsWith("metric:"))

  const tables = await fetchTableDetails(tableIds, issues, "E_TABLE_DETAIL_UNAVAILABLE", publishVersion)
  tables.sort((a, b) => a.display.localeCompare(b.display))
  const metricDetails = await fetchAssetDetails(metricIds, issues, "E_METRIC_DETAIL_UNAVAILABLE", publishVersion)
  const metrics = metricIds
    .map((id) => metricDetails.get(id))
    .filter((detail): detail is AssetDetailVO => Boolean(detail))
    .map(metricModel)
    .sort((a, b) => a.code.localeCompare(b.code))

  const otherDetails = await fetchAssetDetails(otherIds, issues, "E_ASSET_DETAIL_UNAVAILABLE", publishVersion)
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

/** 命中/未命中 → issues：状态必须显式暴露，不能把 NOT_FOUND 当成功静默处理。 */
function applyRetrievalStatusIssues(
  vo: SearchResultVO,
  summary: RetrievalRunSummary,
  issues: ModelIssue[],
): void {
  if (summary.status === "NOT_FOUND") {
    const tried = summary.terms.length > 0 ? summary.terms.join("、") : "无"
    const next = summary.next.length > 0 ? summary.next.join("；") : "请补充业务词后重试"
    issues.push({
      code: "E_RETRIEVAL_NOT_FOUND",
      severity: "blocking",
      message: `本体检索未找到与需求相关的表/指标/清洗规则（检索词：${tried}）。${next}。禁止臆造库表名与指标。`,
    })
    return
  }
  if (vo.relaxed) {
    issues.push({
      code: "E_RETRIEVAL_RELAXED",
      severity: "warning",
      message: "AND 检索无结果，已降级为 OR 召回才命中；范围可能包含弱相关资产，需在文档中说明。",
    })
  }
  if (summary.truncated) {
    issues.push({
      code: "E_RETRIEVAL_TRUNCATED",
      severity: "warning",
      message: `检索命中 ${vo.hits.length} 条，摘要只保留前 ${summary.items.length} 条；请收窄业务词或提高 retrievalLimit 后重试。`,
    })
  }
}

// ── 治理类实体（v1.22 词表）────────────────────────────────────────

/** 治理类实体清单：章节 1/2/3/4/6/7/8/9 的事实来源。 */
const NARRATIVE_TYPES = [
  { entityType: "BusinessGoal", key: "businessGoals", label: "业务目标" },
  { entityType: "AnalyticScene", key: "analyticScenes", label: "可分析场景" },
  { entityType: "BusinessEntity", key: "businessEntities", label: "业务实体" },
  { entityType: "BusinessRelation", key: "businessRelations", label: "业务关系" },
  { entityType: "LineageEdge", key: "lineageEdges", label: "血缘边" },
  { entityType: "Dimension", key: "dimensions", label: "维度" },
  { entityType: "QualityRule", key: "qualityRules", label: "质量规则" },
  { entityType: "AcceptanceItem", key: "acceptanceItems", label: "验收项" },
  { entityType: "DeliveryObject", key: "deliveryObjects", label: "交付对象" },
  { entityType: "OpenQuestion", key: "openQuestions", label: "待确认问题" },
] as const

type NarrativeKey = (typeof NARRATIVE_TYPES)[number]["key"]
type NarrativeBuckets = Record<NarrativeKey, NarrativeBucket>

/** 治理类资产的清单/详情上限：这些是全局治理事实，过多时截断并显式告警。 */
const NARRATIVE_LIST_LIMIT = 200
const NARRATIVE_DETAIL_LIMIT = 80

/**
 * 治理类实体按发布版缓存：发布版快照不可变，同一 run 内多次工具调用（context/render/validate/finalize）
 * 不必重复拉取 7 类清单与详情。键含 publishVersion，绝不跨版本复用。
 */
const narrativeCache = new Map<string, { items: NarrativeAssetModel[]; total: number }>()

function emptyNarrativeBuckets(): NarrativeBuckets {
  return {
    businessGoals: { items: [], total: 0 },
    analyticScenes: { items: [], total: 0 },
    businessEntities: { items: [], total: 0 },
    businessRelations: { items: [], total: 0 },
    lineageEdges: { items: [], total: 0 },
    dimensions: { items: [], total: 0 },
    qualityRules: { items: [], total: 0 },
    acceptanceItems: { items: [], total: 0 },
    deliveryObjects: { items: [], total: 0 },
    openQuestions: { items: [], total: 0 },
  }
}

/**
 * 治理类实体按「固定发布版的 published 清单」装载。
 * 与检索范围解耦：这些实体描述的是业务目标/场景/维度/质量/交付/验收等全局事实，
 * 不随一次检索的命中集合收缩；版本固定即可保证同一 run 内稳定。
 */
async function loadNarrativeBuckets(
  publishVersion: number,
  issues: ModelIssue[],
): Promise<NarrativeBuckets> {
  const buckets = emptyNarrativeBuckets()
  const loaded = await Promise.all(
    NARRATIVE_TYPES.map(async (def) => {
      const cacheKey = `${publishVersion}:${def.entityType}`
      const cached = narrativeCache.get(cacheKey)
      if (cached) return { def, result: { summaries: [] as AssetSummaryVO[], details: new Map(), total: cached.total }, cached }
      try {
        const result = await loadTypedAssets(
          def.entityType,
          publishVersion,
          NARRATIVE_LIST_LIMIT,
          NARRATIVE_DETAIL_LIMIT,
          issues,
        )
        return { def, result, cached: undefined }
      } catch (error) {
        issues.push({
          code: "E_NARRATIVE_UNAVAILABLE",
          severity: "warning",
          message: `${def.label}（${def.entityType}）读取失败：${sanitizeVersionText(
            error instanceof Error ? error.message : String(error),
          )}；相关章节以缺口处理。`,
        })
        return null
      }
    }),
  )
  for (const entry of loaded) {
    if (!entry) continue
    const { def, result, cached } = entry
    const items = cached
      ? cached.items
      : result.summaries
          .map((summary) => result.details.get(summary.assetId))
          .filter((detail): detail is AssetDetailVO => Boolean(detail))
          .map(narrativeModel)
    const total = cached ? cached.total : result.total
    buckets[def.key] = { items, total }
    // 只缓存完整装载：详情缺失/清单截断时每次重试，避免把一次瞬时失败固化到整个 run。
    const complete = !cached && items.length === result.summaries.length && total === result.summaries.length
    if (complete) {
      narrativeCache.set(`${publishVersion}:${def.entityType}`, { items, total })
    }
    if (cached) continue
    if (result.total > result.summaries.length) {
      issues.push({
        code: "E_NARRATIVE_TRUNCATED",
        severity: "warning",
        message: `${def.label}共 ${result.total} 条，清单只扫描 ${result.summaries.length} 条（上限 ${NARRATIVE_LIST_LIMIT}），相关章节可能不完整。`,
      })
    } else if (items.length < result.summaries.length) {
      issues.push({
        code: "E_NARRATIVE_DETAILS_PARTIAL",
        severity: "warning",
        message: `${def.label}有 ${result.summaries.length - items.length} 条详情读取失败，相关章节以缺口处理。`,
      })
    }
  }
  return buckets
}

/**
 * 装载本体模型。发布版解析失败或整类读取失败时返回失败分支；
 * 局部截断/详情缺失只记 issues，不阻断（partial 允许产出，但必须转述）。
 *
 * 版本口径：给定 `publishVersion` 时只校验该版本仍可读，**不再解析当前版本**；
 * 缺省时才解析一次当前版本（建 run）。版本被回收时返回 E_PINNED_VERSION_EXPIRED。
 */
export async function loadModel(options: LoadModelOptions = {}): Promise<LoadModelResult> {
  const maxDetails = options.maxDetailsPerType ?? DEFAULT_MAX_DETAILS
  const issues: ModelIssue[] = []

  const version =
    options.publishVersion !== undefined
      ? await verifyPinnedVersion(options.publishVersion)
      : await resolveCurrentPinnedVersion()
  if (!version.ok) {
    return {
      ok: false,
      code: version.code,
      message: version.message,
      retryable: version.retryable ?? false,
    }
  }
  const pinned: PinnedVersionInfo = version.info
  const publishVersion = pinned.publishVersion

  const assetIds = (options.assetIds ?? []).map((id) => id.trim()).filter(Boolean)
  const wantsRetrieval = Boolean(options.query?.trim() || options.keywords?.length)

  let scope: ScopeData
  try {
    if (assetIds.length > 0) {
      scope = await loadPinnedScope(assetIds, options, publishVersion, issues)
    } else if (wantsRetrieval) {
      scope = await loadRetrievalScope(options, publishVersion, issues)
    } else {
      scope = await loadCatalogScope(options, publishVersion, issues)
    }
  } catch (error) {
    const detail = error as { code?: string; retryable?: boolean }
    return {
      ok: false,
      code: detail.code ?? "E_MODEL_UNAVAILABLE",
      message: sanitizeVersionText(error instanceof Error ? error.message : String(error)),
      retryable: detail.retryable ?? true,
    }
  }

  const { tables, metrics, cleaningRules, retrieval } = scope

  // 钉定资产全部不在该发布版：版本历史已被服务端回收，不能拿空清单继续写文档。
  const nothingLoaded = tables.length === 0 && metrics.length === 0 && cleaningRules.length === 0
  const pinnedAssetGone = issues.some((issue) =>
    /E_ASSET_NOT_IN_VERSION|E_PUBLISH_VERSION_NOT_FOUND/.test(issue.message),
  )
  if (assetIds.length > 0 && nothingLoaded && pinnedAssetGone) {
    return { ok: false, code: PINNED_VERSION_EXPIRED, message: VERSION_EXPIRED_MESSAGE, retryable: false }
  }

  // 装载 sanity 自检（2026-11-27）：命中表 100% 无字段是异常比例——正常项目即使
  // 元数据不全也极少全军覆没。此前 E_TABLE_NO_FIELD ×24 实为解析 bug，却因「降级
  // 不阻断」被当成平台数据缺失写进了整份文档。此告警提示先排查装载/接口，再决定
  // 是否按「数据缺失」写作。
  if (tables.length > 0 && tables.every((table) => table.fields.length === 0)) {
    issues.push({
      code: "E_TABLE_FIELDS_ALL_EMPTY",
      severity: "warning",
      message: `本次装载的 ${tables.length} 张表全部没有字段信息——异常比例，疑似表详情接口异常或平台侧未登记字段（而非过滤/关键词问题）。请先用平台「库表信息」页面或 onto-graph-check 抽查 1-2 张表核实：若平台有字段，应排查装载链路而不是按「数据缺失」写作。`,
    })
  }

  // ── 数据任务（全局拓扑，检索不覆盖；用于第 5 章时效对齐）─────────
  let tasks: TaskModel[] = []
  let tasksTotal = 0
  try {
    const tasksLoaded = await loadTypedAssets("DataTask", publishVersion, maxDetails, maxDetails, issues)
    tasksTotal = tasksLoaded.total
    tasks = tasksLoaded.summaries
      .map((summary) => tasksLoaded.details.get(summary.assetId))
      .filter((detail): detail is AssetDetailVO => Boolean(detail))
      .map(taskModel)
  } catch (error) {
    issues.push({
      code: "E_TASKS_UNAVAILABLE",
      severity: "warning",
      message: `数据任务（DataTask）读取失败：${sanitizeVersionText(
        error instanceof Error ? error.message : String(error),
      )}；第 5 章时效对齐缺少任务拓扑。`,
    })
  }

  // ── 治理类实体（业务目标/场景/实体/关系/血缘/维度/质量/验收/交付/问题）──
  const narratives = await loadNarrativeBuckets(publishVersion, issues)

  // ── G2 业务元数据（域/术语）：同样按固定发布版快照读，不读当前头 ──
  const domainsPaged = await pageAll<BusinessDomainVO>(
    (current_, size) => listBusinessDomains({ current: current_, size, publishVersion }),
    200,
  )
  if ("error" in domainsPaged) {
    issues.push({
      code: "E_DOMAINS_UNAVAILABLE",
      severity: "warning",
      message: `业务域读取失败（${domainsPaged.error.code}）：${sanitizeVersionText(domainsPaged.error.message)}`,
    })
  }
  const termsPaged = await pageAll<BusinessTermSummaryVO>(
    (current_, size) => listBusinessTerms({ current: current_, size, publishVersion }),
    200,
  )
  if ("error" in termsPaged) {
    issues.push({
      code: "E_TERMS_UNAVAILABLE",
      severity: "warning",
      message: `业务术语读取失败（${termsPaged.error.code}）：${sanitizeVersionText(termsPaged.error.message)}`,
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
      publishVersion,
      contentHash: pinned.contentHash ?? null,
      publishedAt: pinned.publishedAt ?? null,
      assetCount: pinned.assetCount ?? null,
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
      tasksTotal,
      ...narratives,
      domains: "items" in domainsPaged ? domainsPaged.items : [],
      terms: "items" in termsPaged ? termsPaged.items : [],
      ...(retrieval ? { retrieval } : {}),
      issues,
      truncated: issues.some((issue) => issue.code.endsWith("_TRUNCATED")),
      loadedAt: new Date().toISOString(),
    },
  }
}

/**
 * 证据/报告用的稳定摘要（不含 payload，避免证据文件过大）。
 * 注意：**不得包含 publishVersion**——该摘要会进入工具返回、handoff、审查报告与文档证据，
 * 任何一处出现都等于把版本号暴露给 LLM。contentHash 是内容指纹，可以保留。
 */
export function modelSummary(model: OntologyModel): JsonObject {
  const bucket = (value: NarrativeBucket): JsonObject => ({
    loaded: value.items.length,
    total: value.total,
  })
  return {
    contentHash: model.contentHash ?? null,
    publishedAt: model.publishedAt ?? null,
    assetCount: model.assetCount ?? null,
    filters: model.filters ?? {},
    scope: model.filters?.scope ?? "catalog",
    tableTotal: model.tableTotal,
    tablesLoaded: model.tables.length,
    metricTotal: model.metricTotal,
    metricsLoaded: model.metrics.length,
    cleaningRuleTotal: model.cleaningRuleTotal,
    cleaningVersionTotal: model.cleaningVersionTotal,
    taskTotal: model.tasksTotal,
    businessGoals: bucket(model.businessGoals),
    analyticScenes: bucket(model.analyticScenes),
    businessEntities: bucket(model.businessEntities),
    businessRelations: bucket(model.businessRelations),
    lineageEdges: bucket(model.lineageEdges),
    dimensions: bucket(model.dimensions),
    qualityRules: bucket(model.qualityRules),
    acceptanceItems: bucket(model.acceptanceItems),
    deliveryObjects: bucket(model.deliveryObjects),
    openQuestions: bucket(model.openQuestions),
    domains: model.domains.length,
    terms: model.terms.length,
    // 只白名单字段：历史 run 状态里的 retrieval 可能带 publishVersion，不能随摘要流出。
    retrieval: model.retrieval
      ? {
          status: model.retrieval.status,
          mode: model.retrieval.mode,
          terms: model.retrieval.terms,
          stale: model.retrieval.stale,
          truncated: model.retrieval.truncated,
          relaxed: model.retrieval.relaxed,
          counts: model.retrieval.counts,
          gaps: model.retrieval.gaps,
          next: model.retrieval.next,
        }
      : null,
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
