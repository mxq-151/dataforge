/** dataforge-server 语义规约网关客户端（00 §6.1 端点总表；响应信封 {code, message, data}）。
 *
 * 形状已对 dataforge-new/dsh-kit/shared/lib/semspec.ts 与真实后端 8082 探测结果对齐：
 * - 路径前缀 /api/semspec/*（context-path /api 固定）；
 * - 鉴权 Authorization: Bearer <token>；
 * - 非 2xx 或 envelope.code 非 0 视为失败（SEMSPEC_BACKEND_ERROR）。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"

/** 发布资产 VO 兼容：assetId→entityId，{payload:{payload,relations}}→扁平 payload/relations。 */
function normalizeEntity(raw: Record<string, unknown>): SemspecEntityVO {
  const envelope = raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
    ? raw.payload as Record<string, unknown>
    : {}
  const nestedPayload = envelope.payload && typeof envelope.payload === "object"
    ? envelope.payload as Record<string, unknown>
    : undefined
  const entityId = String(raw.entityId ?? raw.assetId ?? raw.id ?? "")
  return {
    ...(raw as unknown as SemspecEntityVO),
    entityId,
    payload: (nestedPayload ?? (raw.payload as Record<string, unknown> | undefined) ?? null),
    relations: (envelope.relations ?? raw.relations ?? null) as SemspecEntityVO["relations"],
  }
}

// ── 响应 VO（对齐 dsh-kit 与后端实际字段）────────────────────────────

export interface SemspecEntityVO {
  entityId: string
  entityType: string
  payload?: Record<string, unknown> | null
  relations?: Record<string, string | string[]> | null
}

interface PublishVersionVO {
  publishVersion: number
}

interface SemspecClientOptions {
  apiHost: string
  authToken?: string
  timeoutMs?: number
  /** 测试注入 fetch。 */
  fetchImpl?: typeof fetch
}

type Envelope<T> = { code?: number | string; message?: string; msg?: string; data?: T }
type ClientEnvelope<T> = { code: number; message?: string; data: T }

// ── 问数检索 / 表上下文（contract_version = v3，AskDataController）──
// 契约见 dataforge-server docs/contracts/askdata-search-v3.schema.json 与
// askdata-table-context-v3.schema.json：
// 关键词正则检索 → 候选资源 → 表 boost → Top 表摘要（含 related_tables 可关联表）+ 排名第 1 表的 TableArtifact（top_table_artifact）；
// 其余表（含 related_tables）按需调用 POST /semspec/ask-data/table-context 批量获取 TableArtifact。

/** 时间条件：不参与关键词匹配，供智能体生成 SQL 时选择时间范围与时间字段依据。 */
export interface AskDataTimeVO {
  range_text?: string
  start?: string
  end?: string
  grain?: "day" | "month" | "none"
  basis?: string
}

export interface AskDataSearchRequestVO {
  publish_version?: number
  /** 原始用户问题（≤512 字符），始终建议传。 */
  question?: string
  /** 最小粒度关键词组数组，如 [["评分"],["订单","占比"],["下单","时间"]]；服务端允许缺省并由 question 兜底，工具层仍强制生成。 */
  keywords?: string[][]
  /** 时间范围/口径（不进入 keywords）。 */
  time?: AskDataTimeVO | null
  /** 返回 Top 表数量上限 1–10，缺省 5。 */
  top_k_tables?: number
}

export interface AskDataTableContextRequestVO {
  /** 表资产 ID 列表（来自 top_tables[].asset_id 或 top_tables[].related_tables[].asset_id）；与 tables 可混传，合并去重后 1–10 张表。 */
  table_asset_ids?: string[]
  /** `库.表` 限定名列表（按发布版目录精确匹配，不支持裸表名）。 */
  tables?: string[]
  publish_version?: number
}

/** 告警：code 取封闭集合（另可出现信息性 W_PUBLISH_VERSION_STALE），message 仅诊断用。 */
export interface AskDataWarningVO {
  code: string
  message: string
}

/** 外键连接键（2 键）：local_fields 属当前 Top 表，related_fields 属可关联表。 */
export interface AskDataJoinKeyVO {
  local_fields: string[]
  related_fields: string[]
}

/** 可关联表（7 键）：与当前 Top 表存在一跳外键/血缘关系的表（含维度表），已按 scope 与禁访分层过滤。 */
export interface AskDataRelatedTableVO {
  asset_id: string
  /** 库.表限定名 */
  table: string
  layer: string | null
  table_kind: string | null
  comment: string | null
  /** 关联类型封闭集合：foreign_key / lineage，固定顺序 foreign_key → lineage，至少 1 项 */
  relation_types: string[]
  /** 外键连接键列表（血缘关系为 []） */
  join_keys: AskDataJoinKeyVO[]
}

/** Top 表摘要（7 键）：不含完整表契约，完整表上下文由 top_table_artifact 或 /table-context 获取；related_tables 带出可关联表。 */
export interface AskDataTableSummaryVO {
  asset_id: string
  /** 库.表限定名 */
  table: string
  /** ads | dws | dim | dwd | ods | null */
  layer: string | null
  comment: string | null
  score: number
  matched_keywords: string[]
  /** 与当前 Top 表一跳可关联的外键/血缘表（含维度表）；无则 [] */
  related_tables: AskDataRelatedTableVO[]
}

/** 候选资源（4 键）：PG 正则命中的已发布资产，用于诊断命中来源。 */
export interface AskDataCandidateResourceVO {
  asset_id: string
  asset_type: "table" | "field" | "metric" | "rule" | string
  name: string
  matched_keywords: string[]
}

// ── v3 表上下文视图（TableArtifact 及其子结构，键名 snake_case）──

/** 结构化字段定义（3 键）：comment 可为 null；name/type 非空。 */
export interface FieldView {
  name: string
  type: string
  comment: string | null
}

/** 质检规则 SQL 原文（2 键）：sql 为 @quality 锚点所在文件全文。 */
export interface QualitySqlView {
  rule_code: string
  sql: string
}

/** 唯一键（2 键）：enforced 缺省 false。 */
export interface UniqueKeyView {
  fields: string[]
  enforced: boolean
}

/** 表级查询约束块（3 键）。 */
export interface ConstraintsView {
  primary_key: string[]
  unique_keys: UniqueKeyView[]
  partition_field: string | null
}

/** 指标时间绑定约束（6 键）。 */
export interface TimeConstraintView {
  field: string
  role: "order" | "pay" | "ship" | "refund" | "snapshot" | "other" | string
  grain: string | null
  timezone: string | null
  boundary: string | null
  required_filter: boolean
}

/** 本表首选物化计划引用（2 键）：键名固定为 table / field。 */
export interface PlanRefView {
  /** 物化物理表 库.表 */
  table: string
  /** 物化物理列名 */
  field: string
}

/** 关联指标定义与查询约束（13 键，含 additivity；兼容旧后端缺省 undefined）。 */
export interface MetricConstraintView {
  code: string
  name: string
  unit: string | null
  /** 固定枚举顺序：source_table → field_source → materialized_plan，仅输出存在的项 */
  related_by: Array<"source_table" | "field_source" | "materialized_plan" | string>
  time: TimeConstraintView | null
  /** 可下钻维度白名单，格式 库.表.列 */
  drillable_dimensions: string[]
  required_cleaning: string | null
  /** 物化目标表清单（库.表） */
  materialized_tables: string[]
  preferred_plan: PlanRefView | null
  fallback_table: string | null
  formula: string | null
  from_fields: string[]
  /** 可加性：additive / non_additive / semi_additive */
  additivity?: string | null
}

/** 表上下文主体（11 键）：/table-context 的 tables[] 元素与 search 的 top_table_artifact 同构。 */
export interface TableArtifact {
  asset_id: string
  /** 库.表限定名 */
  table: string
  layer: string | null
  comment: string | null
  engine: string | null
  table_kind: "fact" | "dim" | "other" | null | string
  fields: FieldView[]
  /** 冻结 ETL SQL 原文；缺失为 ""，永不截断 */
  etl_sql: string
  quality_sql: QualitySqlView[]
  constraints: ConstraintsView
  metrics: MetricConstraintView[]
}

/** 检索响应（6 键，contract_version = "v3"）。 */
export interface AskDataSearchResponseVO {
  contract_version: "v3"
  publish_version: number
  top_tables: AskDataTableSummaryVO[]
  candidate_resources: AskDataCandidateResourceVO[]
  top_table_artifact: TableArtifact | null
  warnings: AskDataWarningVO[]
}

/** 表上下文响应（5 键，contract_version = "v3"）。 */
export interface AskDataTableContextResponseVO {
  contract_version: "v3"
  publish_version: number
  tables: TableArtifact[]
  missing_table_ids: string[]
  warnings: AskDataWarningVO[]
}

// ── 问数 query-hints（/semspec/ask-data/query-hints，AskDataController）──
// 按传入的多个关键词递进检索（整词 → 单字 → 向量），返回检索前的规范词汇 related_words；不调用模型。

interface AskDataQueryHintsRequestVO {
  keywords: string[]
  publish_version?: number
}

export interface AskDataQueryHintsResponseVO {
  version?: string
  publish_version?: number
  related_words?: string[]
  warnings?: AskDataWarningVO[]
}

// ── SQL 校验（/semspec/sql/validate，SqlParseController）────────────

export interface SqlCheckContextVO {
  sessionId: string
  userId?: string
  datasource: string
  attemptId?: string
}

export interface SqlValidateTimeRangeVO {
  from?: string
  to?: string
  boundary?: string
  timezone?: string
}

export interface SqlValidateExpectationsVO {
  timeRange?: SqlValidateTimeRangeVO
  /** 运行期变量/参数绑定值（键为变量名，值为标量或标量数组）。 */
  parameters?: Record<string, unknown>
}

export interface SqlValidateOptionsVO {
  strict?: boolean
  returnPatches?: boolean
  templateVariablesEnabled?: boolean
  variableSyntaxes?: string[]
  /** 智能问数查询：启用问数分层访问策略（禁止访问 ODS 原始层）。 */
  askData?: boolean
}

export interface SqlValidateRequestVO {
  publishVersion: number
  sql: string
  dialect?: string
  storageEngine?: string
  context: SqlCheckContextVO
  expectations?: SqlValidateExpectationsVO
  options?: SqlValidateOptionsVO
}

interface SqlValidatePatchVO {
  start: number
  end: number
  replacement: string
  standalone?: boolean
}

export interface SqlValidateSuggestionVO {
  type?: string
  action?: string
  confidence?: string
  patch?: SqlValidatePatchVO
  explanation?: string
}

interface SqlValidateLocationVO {
  line?: number
  column?: number
  start?: number
  end?: number
  sqlFragment?: string
}

interface SqlValidateTargetRefVO {
  metricId?: string
  processId?: string
  statementIndex?: number
  outputAlias?: string
}

export interface SqlValidateIssueVO {
  issueId?: string
  code?: string
  severity?: string
  blocking?: boolean
  category?: string
  targetRef?: SqlValidateTargetRefVO
  location?: SqlValidateLocationVO
  message?: string
  expected?: unknown
  actual?: unknown
  evidenceRefs?: string[]
  suggestion?: SqlValidateSuggestionVO
}

interface SqlValidateCheckVO {
  dimension?: string
  targetRef?: SqlValidateTargetRefVO
  status?: string
  summary?: string
  evidenceRefs?: string[]
}

interface SqlValidateTargetResultVO {
  metricId?: string
  processId?: string
  statementIndex?: number
  outputAlias?: string
  verdict?: string
}

/** 校验命中的 StorageBinding 证据（DWS/ADS 物化字段或公式）。 */
interface SqlStorageBindingEvidenceVO {
  bindingId?: string
  source?: string
  physicalTable?: string
  physicalField?: string
  formula?: string
  evidenceRefs?: string[]
}

export interface SqlValidateResponseVO {
  analysisId?: string
  publishVersion: number
  sqlHash?: string
  validationMode?: string
  metricCompliant?: boolean
  validationScope?: string[]
  verdict: string
  summary?: { errors?: number; warnings?: number; unverifiable?: number; deterministicFixable?: number }
  targets?: SqlValidateTargetResultVO[]
  resolvedContracts?: { metrics?: string[]; cleaningVersions?: string[]; processes?: string[] }
  inferred?: Record<string, unknown>
  checks?: SqlValidateCheckVO[]
  issues?: SqlValidateIssueVO[]
  storage_binding?: SqlStorageBindingEvidenceVO
  storage_bindings?: SqlStorageBindingEvidenceVO[]
  /** 校验通过（PASS / PASS_WITH_WARNINGS）且 SQL 优化产生变化时返回优化后的 SQL。 */
  optimizedSql?: string
}

interface AgentSqlExecutionRequestVO {
  sql: string
  datasource: string
}

// ── SQL → Metric/CleaningRule/QualityRule 只读提取预览 ─────────────

interface CorpusDryRunFileVO {
  path: string
  content: string
}

export interface CorpusDryRunRequestVO {
  files: CorpusDryRunFileVO[]
  designDocPath?: string
  batchId?: string
}

export interface CorpusDryRunDiagnosticVO {
  code: string
  severity: string
  message: string
  location?: {
    filePath?: string
    statementIndex?: number
    line?: number
    column?: number
  } | null
  relatedCode?: string | null
  suggestion?: string | null
}

export interface CorpusDryRunResponseVO {
  parserVersion: string
  snapshotHash: string
  status: string
  diagnostics: CorpusDryRunDiagnosticVO[]
  stats?: Record<string, number>
  resolvedEngine?: string | null
}

/** 执行结果（success/failed/blocked 三种信封共用 data 形状）。 */
export interface SqlExecutionVO {
  success?: boolean
  executionId?: string
  status?: string
  outputLog?: string
  errorMessage?: string | null
  affectedRows?: number | null
  resultData?: string | null
  columns?: string[]
  rows?: string[][]
  durationMs?: number | null
  /** 拒绝通道附加字段。 */
  errorCode?: string
  issues?: Array<Record<string, unknown>>
  publishVersion?: number | null
  datasource?: string
  statementCount?: number
}

/**
 * /assets/published 单页硬上限：后端 AssetReadService.publishedPage 对 limit 做
 * {@code min(limit,100)} 截断，客户端传更大值不会多拿数据（只会拿到前 100 条）。
 */
const PUBLISHED_PAGE_MAX = 100

/** /assets/published?assetIds= 单次最多 50 个 id（后端 publishedPageByIds 硬约束）。 */
const PUBLISHED_IDS_MAX = 50

/** 翻页安全上限（500 页 × 100 = 5 万资产）；超过即判定后端未按 offset 推进，避免死循环。 */
const PUBLISHED_MAX_PAGES = 500

/** /assets/published 的 entityType 必填；未指定时覆盖常用语义规约类型。 */
const DEFAULT_PUBLISHED_ENTITY_TYPES = [
  "BusinessDomain", "BusinessTerm", "BusinessEntity", "BusinessRelation",
  "SourceEntity", "SourceField", "ValueDomain", "Dimension", "DimensionLevel", "DimensionValueMap",
  "CleaningRule", "Metric", "QualityRule", "LineageEdge",
  "DataTask", "DeliveryObject", "AcceptanceItem", "BusinessGoal", "OpenQuestion",
].join(",")

export class SemspecClient {
  private readonly apiHost: string
  private readonly authToken?: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: SemspecClientOptions) {
    this.apiHost = opts.apiHost.replace(/\/$/, "")
    this.authToken = opts.authToken
    this.timeoutMs = opts.timeoutMs ?? 15000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /** 传输层：返回 HTTP 状态与已解析 JSON；仅传输失败/鉴权失败抛错。 */
  private async send(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined> }): Promise<{ status: number; ok: boolean; parsed: unknown }> {
    const url = new URL(`${this.apiHost}/api${path}`)
    for (const [k, v] of Object.entries(init?.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
    const headers: Record<string, string> = { Accept: "application/json" }
    if (this.authToken) headers.Authorization = `Bearer ${this.authToken}`
    if (init?.body !== undefined) headers["Content-Type"] = "application/json"

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method: init?.method ?? "GET",
        headers,
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
      })
    } catch (error) {
      const reason = controller.signal.aborted ? `请求超时（${this.timeoutMs}ms）` : `请求失败：${error instanceof Error ? error.message : String(error)}`
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `${reason}：${init?.method ?? "GET"} ${path}`, { details: { retryable: true } })
    } finally {
      clearTimeout(timer)
    }

    const text = await res.text().catch(() => "")
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (res.status === 401 || res.status === 403) {
      const env = (parsed ?? {}) as Envelope<unknown> & { error?: unknown }
      // 问数接口（/semspec/ask-data/**）的业务错误体为 {"error":{"code","message"}}（如 403 E_ASKDATA_SCOPE_DENIED），
      // 交由调用方归一化为 SEMSPEC_BACKEND_ERROR 并保留 details.code；
      // 仅安全过滤链的 {code,message,data} 鉴权失败（无 error 对象）在此归一化为 SEMSPEC_403_ROLE。
      if (!env.error || typeof env.error !== "object") {
        throw new ToolFailure(ErrCodes.SEMSPEC_403_ROLE, `${init?.method ?? "GET"} ${path} 鉴权失败：${env.message ?? env.msg ?? `HTTP ${res.status}`}`)
      }
    }
    return { status: res.status, ok: res.ok, parsed }
  }

  /** 请求信封：非 2xx / 业务码非 0/200 归一化为 SEMSPEC_BACKEND_ERROR，成功只取 data。 */
  private async request<T>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined> }): Promise<T> {
    const { status, ok, parsed } = await this.send(path, init)
    if (!ok) {
      const env = (parsed ?? {}) as Envelope<unknown>
      const message = env.message ?? env.msg ?? `HTTP ${status}`
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${message}`, { details: { httpStatus: status, raw: parsed } })
    }
    const env = (parsed ?? {}) as Envelope<T>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { raw: parsed } })
    }
    return env.data as T
  }

  // ── 读面 ─────────────────────────────────────────────────────────

  publishCurrent(): Promise<PublishVersionVO> {
    return this.request<PublishVersionVO>("/semspec/releases/current")
  }

  assetDetail(assetId: string): Promise<SemspecEntityVO> {
    return this.request<SemspecEntityVO>("/semspec/assets/detail", { query: { assetId } })
  }

  async publishedAssets(opts: { entityType?: string; publishVersion?: number; offset?: number; limit?: number; includePayload?: boolean }): Promise<{ total: number; publishVersion?: number; entityType?: string; list: SemspecEntityVO[] }> {
    const query = {
      entityType: opts.entityType ?? DEFAULT_PUBLISHED_ENTITY_TYPES,
      publishVersion: opts.publishVersion,
      offset: opts.offset,
      limit: opts.limit,
      includePayload: opts.includePayload,
    }
    let data: Record<string, unknown>
    try {
      data = await this.request<Record<string, unknown>>("/semspec/assets/published", { query })
    } catch (error) {
      // 旧后端兼容：/assets/published 在早期构建中不存在，Dispatcher 会以 404/405 拒绝；
      // 两种状态都回退到同一读服务的旧路径 /releases/assets（支持 entityType/publishVersion/includePayload）。
      const httpStatus = (error instanceof ToolFailure ? error.details as { httpStatus?: number } | undefined : undefined)?.httpStatus
      if (httpStatus !== 404 && httpStatus !== 405) throw error
      data = await this.request<Record<string, unknown>>("/semspec/releases/assets", { query })
    }
    return {
      total: Number(data["total"] ?? 0),
      publishVersion: data["publishVersion"] as number | undefined,
      entityType: data["entityType"] as string | undefined,
      list: ((data["records"] ?? data["assets"] ?? data["list"] ?? data["rows"] ?? []) as Record<string, unknown>[]).map(normalizeEntity),
    }
  }

  /**
   * 按 assetId 集合读取已发布内容（分析读面唯一入口，§7.2）。
   * 传 assetIds 时 entityType 可省略；内容钉在指定 publishVersion 上，不混当前头。
   * 单次最多 50 个 id：超出部分必须先经 {@link publishedByIdsAll} 分批，禁止静默截断。
   */
  async publishedByIds(assetIds: string[], publishVersion?: number): Promise<{ publishVersion?: number; list: SemspecEntityVO[] }> {
    const ids = [...new Set(assetIds.filter(Boolean))]
    if (ids.length > PUBLISHED_IDS_MAX) {
      throw new ToolFailure(ErrCodes.E_ARGS, `publishedByIds 单次最多 ${PUBLISHED_IDS_MAX} 个 assetId（收到 ${ids.length} 个），请用 publishedByIdsAll 分批读取`)
    }
    const data = await this.request<Record<string, unknown>>("/semspec/assets/published", {
      query: {
        assetIds: ids.join(","),
        publishVersion,
        limit: 100,
        includePayload: true,
      },
    })
    const rows = (data["records"] ?? data["assets"] ?? data["list"] ?? data["rows"] ?? []) as Record<string, unknown>[]
    return {
      publishVersion: data["publishVersion"] as number | undefined,
      list: rows.map(normalizeEntity),
    }
  }

  /** 按 id 全量读取：自动按 50 个/批切分，首批复用发布版本并钉住后续批次，按 entityId 去重。 */
  async publishedByIdsAll(assetIds: string[], publishVersion?: number): Promise<{ publishVersion?: number; list: SemspecEntityVO[] }> {
    const ids = [...new Set(assetIds.filter(Boolean))]
    const list: SemspecEntityVO[] = []
    const seen = new Set<string>()
    let version = publishVersion
    for (let start = 0; start < ids.length; start += PUBLISHED_IDS_MAX) {
      const batch = ids.slice(start, start + PUBLISHED_IDS_MAX)
      const page = await this.publishedByIds(batch, version)
      if (version === undefined) version = page.publishVersion
      for (const row of page.list) {
        if (!row.entityId || seen.has(row.entityId)) continue
        seen.add(row.entityId)
        list.push(row)
      }
    }
    return { publishVersion: version, list }
  }

  /**
   * 已发布资产全量读取（按类型翻页拼装）。
   *
   * <p>服务端单页上限固定 100，任何大于该值的 limit 都会被截断，因此这里主动以 100 为页长
   * 翻页，而不是放大 limit。终止条件按优先级：</p>
   * <ol>
   *   <li>返回空页（末页之后）——总条数未知（total 缺省）时的唯一可靠终点；</li>
   *   <li>服务端给出 total 时，offset ≥ total；单页上限若被下调，只要 total 准确仍能取全；</li>
   *   <li>不足一整页且 total 缺省——旧后端（/releases/assets）不回总数时的末页判据。</li>
   * </ol>
   * 每页按 entityId 去重；整页都是重复（后端未按 offset 推进）或翻页超过安全上限时明确报错，
   * 绝不把"没取到"当成"没有数据"。
   */
  async publishedAll(opts: { entityType?: string; publishVersion?: number; includePayload?: boolean; pageSize?: number }): Promise<{ total: number; publishVersion?: number; entityType?: string; list: SemspecEntityVO[] }> {
    const requested = Number.isFinite(opts.pageSize) ? Math.trunc(opts.pageSize as number) : PUBLISHED_PAGE_MAX
    const pageSize = Math.max(1, Math.min(requested, PUBLISHED_PAGE_MAX))
    const label = opts.entityType ?? "全部实体"
    const list: SemspecEntityVO[] = []
    const seen = new Set<string>()
    let offset = 0
    let total = 0
    let publishVersion = opts.publishVersion
    let entityType: string | undefined

    for (let pageIndex = 0; ; pageIndex += 1) {
      if (pageIndex >= PUBLISHED_MAX_PAGES) {
        throw new ToolFailure(
          ErrCodes.SEMSPEC_BACKEND_ERROR,
          `翻页读取 ${label} 超过 ${PUBLISHED_MAX_PAGES} 页仍未结束（offset=${offset}，已取 ${list.length} 条），疑似后端未按 offset 翻页`
        )
      }
      const page = await this.publishedAssets({
        entityType: opts.entityType,
        publishVersion,
        offset,
        limit: pageSize,
        includePayload: opts.includePayload,
      })
      // 首页钉住发布版本与实体类型，后续页复用，避免翻页途中跨版本。
      if (publishVersion === undefined) publishVersion = page.publishVersion
      if (entityType === undefined) entityType = page.entityType
      if (page.total > 0) total = page.total
      const rows = page.list
      if (rows.length === 0) break

      let added = 0
      for (const row of rows) {
        if (!row.entityId || seen.has(row.entityId)) continue
        seen.add(row.entityId)
        list.push(row)
        added += 1
      }
      if (added === 0) {
        throw new ToolFailure(
          ErrCodes.SEMSPEC_BACKEND_ERROR,
          `翻页读取 ${label} 无进展：offset=${offset} 返回的 ${rows.length} 条全部与已取内容重复，无法保证完整性`
        )
      }
      offset += rows.length
      if (total > 0) {
        if (offset >= total) break
        continue
      }
      // 旧后端不回总数：不足一整页视为末页。
      if (rows.length < pageSize) break
    }

    return {
      total: total > 0 ? total : list.length,
      publishVersion,
      entityType: entityType ?? opts.entityType,
      list,
    }
  }

  // ── 问数检索 / 表上下文（/semspec/ask-data/**，AskDataController，contract_version = v3）──

  /**
   * 问数检索（方案 A′）：Top 表摘要 + 候选资源 + 排名第 1 表的 TableArtifact（top_table_artifact）+ warnings。
   * 直接返回契约对象（不包 Result 信封）；失败体统一 `{"error":{"code","message"}}`（HTTP 400/403/404/503），
   * 由调用方映射成受控诊断/重试或澄清建议。
   */
  async searchAskData(req: AskDataSearchRequestVO): Promise<AskDataSearchResponseVO> {
    const path = "/semspec/ask-data/search"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown; trace_id?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      const traceId = typeof body.error?.trace_id === "string" ? body.error.trace_id : undefined
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, ...(traceId ? { traceId } : {}), raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST ${path} 返回空响应`, { details: { httpStatus: status } })
    }
    return parsed as AskDataSearchResponseVO
  }

  /**
   * 按表批量获取表上下文（TableArtifact）：table_asset_ids 与 tables 可混传，合并去重后 1–10 张表；
   * 无法解析 / 不在发布版 / 越界的项原样回显到 missing_table_ids 并附 W_ASKDATA_TABLE_CONTEXT_MISSING。
   * 直接返回契约对象（不包 Result 信封）；失败体为 `{"error":{"code","message"}}`。
   */
  async fetchTableContext(req: AskDataTableContextRequestVO): Promise<AskDataTableContextResponseVO> {
    const path = "/semspec/ask-data/table-context"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST ${path} 返回空响应`, { details: { httpStatus: status } })
    }
    return parsed as AskDataTableContextResponseVO
  }

  // ── SQL 校验（/semspec/sql/validate，SqlParseController）────────────

  /**
   * 执行前 SQL 语义规约契约校验（不执行 SQL）：
   * 成功体为 `Result<ValidateResponse>`（`{code:200, message, data}`）；
   * 失败体为 SqlKernelException 的 `{code, message, details}`（HTTP 4xx），
   * 受控错误由调用方按 backendCode/details 映射成工作流失败或澄清建议。
   */
  async validateSql(req: SqlValidateRequestVO): Promise<SqlValidateResponseVO> {
    const path = "/semspec/sql/validate"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const err = parsed && typeof parsed === "object" ? parsed as { code?: unknown; message?: unknown; details?: unknown } : {}
      const code = typeof err.code === "string" ? err.code : undefined
      const message = typeof err.message === "string" ? err.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed, backendDetails: err.details } },
      )
    }
    const env = parsed && typeof parsed === "object" ? parsed as { code?: unknown; message?: unknown; data?: unknown } : {}
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `POST ${path} 失败（${String(env.code)}）：${typeof env.message === "string" ? env.message : "未知错误"}`,
        { details: { httpStatus: status, code: String(env.code), raw: parsed } },
      )
    }
    if (!env.data || typeof env.data !== "object") {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST ${path} 返回缺少 data 对象`, { details: { httpStatus: status, raw: parsed } })
    }
    return env.data as SqlValidateResponseVO
  }

  /** 语料 dry-run 预检：与回写共用后端语料解析器，不落快照、不写草稿。 */
  async dryRunCorpus(req: CorpusDryRunRequestVO): Promise<CorpusDryRunResponseVO> {
    return this.request<CorpusDryRunResponseVO>("/semspec/binding/corpus/dry-run", { method: "POST", body: req })
  }

  /**
   * 维度标准字段配置（/semspec/ask-data/canonical-fields）：
   * 成功直接返回 `{version, dimensions:{维度概念:[标准字段列名]}}`（不包 Result 信封），
   * 失败体为 `{"error":{"code","message"}}`。供 docs preflight 确定性校验 sliceableBy。
   */
  async canonicalFields(): Promise<{ version?: string; dimensions: Record<string, string[]> }> {
    const path = "/semspec/ask-data/canonical-fields"
    const { status, ok, parsed } = await this.send(path, { method: "GET" })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `GET ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed } },
      )
    }
    const body = parsed && typeof parsed === "object" ? parsed as { version?: unknown; dimensions?: unknown } : undefined
    const rawDimensions = body?.dimensions
    if (!rawDimensions || typeof rawDimensions !== "object" || Array.isArray(rawDimensions)) {
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `GET ${path} 返回缺少 dimensions 对象`,
        { details: { httpStatus: status, raw: parsed } },
      )
    }
    const dimensions: Record<string, string[]> = {}
    for (const [concept, fields] of Object.entries(rawDimensions as Record<string, unknown>)) {
      if (!Array.isArray(fields)) continue
      dimensions[concept] = fields.map(field => String(field ?? "").trim()).filter(Boolean)
    }
    return {
      ...(typeof body?.version === "string" ? { version: body.version } : {}),
      dimensions,
    }
  }

  /**
   * 问数问题相关规范词汇提示（/semspec/ask-data/query-hints）：
   * 请求 {keywords, publish_version?}，成功直接返回契约对象（不包 Result 信封，related_words 最多 100 个）；
   * publish_version 省略时由后端解析当前发布版；错误体为 `{"error":{"code","message"}}`。
   */
  async queryHints(req: AskDataQueryHintsRequestVO): Promise<AskDataQueryHintsResponseVO> {
    const path = "/semspec/ask-data/query-hints"
    const { status, ok, parsed } = await this.send(path, { method: "POST", body: req })
    if (!ok) {
      const body = parsed && typeof parsed === "object" ? parsed as {
        error?: { code?: unknown; message?: unknown }
        code?: unknown
        message?: unknown
      } : {}
      const code = typeof body.error?.code === "string" ? body.error.code
        : typeof body.code === "string" ? body.code : undefined
      const message = typeof body.error?.message === "string" ? body.error.message
        : typeof body.message === "string" ? body.message : `HTTP ${status}`
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `POST ${path} 失败${code ? `（${code}）` : ""}：${message}`,
        { details: { httpStatus: status, code, raw: parsed } },
      )
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST ${path} 返回缺少 query-hints 对象`, { details: { httpStatus: status } })
    }
    return parsed as AskDataQueryHintsResponseVO
  }

  /**
   * Agent 专用 SQL 同步执行（/development/execution/agent/sql）：
   * 请求体 {sql, datasource}，由后端按数据源解析执行引擎并同步返回执行结果。
   * 业务码 409 保留给调用方按拒绝通道处理，其余非 2xx/非 200 统一归一化为后端错误。
   */
  async executeAgentSql(req: AgentSqlExecutionRequestVO): Promise<ClientEnvelope<SqlExecutionVO>> {
    const { status, ok, parsed } = await this.send("/development/execution/agent/sql", { method: "POST", body: req })
    const env = (parsed ?? {}) as Envelope<SqlExecutionVO>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    const code = Number.isFinite(bizCode) ? bizCode : 0
    if (!ok) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST /development/execution/agent/sql 失败：${env.message ?? env.msg ?? `HTTP ${status}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    if (code !== 0 && code !== 200 && code !== 409) {
      throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, `POST /development/execution/agent/sql 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    return {
      code,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      data: env.data as SqlExecutionVO,
    }
  }

  /**
   * 查询执行结果（GET /development/execution/result/{executionId}）：
   * 返回 `Result<CodeExecutionResult>` 信封（业务码 200 为成功；非 200 保留 code/message 供调用方归一化）。
   * 后端结果存储为内存实现，重启/多实例/淘汰后可能返回业务错误或空结果。
   */
  async getExecutionResult(executionId: string): Promise<{ code: number; message?: string; data?: SqlExecutionVO }> {
    const path = `/development/execution/result/${encodeURIComponent(executionId)}`
    const { status, ok, parsed } = await this.send(path, { method: "GET" })
    const env = (parsed ?? {}) as Envelope<SqlExecutionVO>
    if (!ok) {
      throw new ToolFailure(
        ErrCodes.SEMSPEC_BACKEND_ERROR,
        `GET ${path} 失败：${env.message ?? env.msg ?? `HTTP ${status}`}`,
        { details: { httpStatus: status, raw: parsed } },
      )
    }
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    const code = Number.isFinite(bizCode) ? bizCode : 0
    return {
      code,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      ...(env.data !== undefined ? { data: env.data } : {}),
    }
  }
}
