/** dataforge-server 本体网关客户端（00 §6.1 端点总表；响应信封 {code, message, data}）。
 *
 * 形状已对 dataforge-new/dsh-kit/shared/lib/ontology.ts 与真实后端 8082 探测结果对齐：
 * - 路径前缀 /api/ontology/v2/*（context-path /api 固定）；
 * - 鉴权 Authorization: Bearer <token>；
 * - 非 2xx 或 envelope.code 非 0 视为失败（ONT_BACKEND_ERROR）。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { AssetReceipt, EntityCommit, Violation } from "../../shared/model"

/** 发布资产 VO 兼容：assetId→entityId，{payload:{payload,relations}}→扁平 payload/relations。 */
function normalizeEntity(raw: Record<string, unknown>): OntologyEntityVO {
  const envelope = raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
    ? raw.payload as Record<string, unknown>
    : {}
  const nestedPayload = envelope.payload && typeof envelope.payload === "object"
    ? envelope.payload as Record<string, unknown>
    : undefined
  const entityId = String(raw.entityId ?? raw.assetId ?? raw.id ?? "")
  return {
    ...(raw as unknown as OntologyEntityVO),
    entityId,
    payload: (nestedPayload ?? (raw.payload as Record<string, unknown> | undefined) ?? null),
    relations: (envelope.relations ?? raw.relations ?? null) as OntologyEntityVO["relations"],
  }
}

// ── 响应 VO（对齐 dsh-kit 与后端实际字段）────────────────────────────

export interface SchemaEntityClassVO {
  name: string
  label?: string
  relations?: string[]
  abstract?: boolean
}

export interface SchemaReleaseVO {
  releaseVersion: string
  checksumSha256?: string | null
  status?: string | null
  publishedAt?: string | null
  vocabulary?: {
    releaseVersion?: string
    entityClasses?: SchemaEntityClassVO[]
    relations?: Array<{ name: string; domain?: string; domains?: string[]; range?: string; multiValued?: boolean }>
    vocabularies?: Record<string, unknown>
  } | null
  constraints?: unknown
}

export interface OntologyEntityVO {
  entityId: string
  entityType: string
  name?: string | null
  status?: string | null
  revision?: number | null
  instanceVersion?: number | null
  updatedAt?: string | null
  payload?: Record<string, unknown> | null
  relations?: Record<string, string | string[]> | null
}

export interface PublishVersionVO {
  publishVersion: number
  status: string
  assetCount: number
  contentHash?: string | null
  schemaRelease?: string | null
  publishedAt?: string | null
}

export interface SparqlResultVO {
  kind: "select" | "ask" | string
  columns: string[]
  rows: Array<Record<string, string>>
  booleanValue?: boolean | null
  truncated: boolean
}

export interface GraphValidationVO {
  mode?: string | null
  resultState?: "ok" | "violations" | "unknown" | string
  violations?: Array<Record<string, unknown>>
  ruleViolations?: Array<Record<string, unknown>>
  notCovered?: string[]
}

export interface OntologyClientOptions {
  apiHost: string
  authToken?: string
  timeoutMs?: number
  /** 测试注入 fetch。 */
  fetchImpl?: typeof fetch
}

type Envelope<T> = { code?: number | string; message?: string; msg?: string; data?: T; meta?: OntologyMetaVO }

/** 网关请求级元信息（与 /search/resources、/sql/validate 共用）。 */
export interface OntologyMetaVO {
  publishVersion?: number | null
  currentPublishVersion?: number | null
  stale?: boolean
  warnings?: Array<{ code: string; message: string }>
  elapsedMs?: number
  [key: string]: unknown
}

/** 请求信封：dsh 工具信封只有 {ok,data,error}，meta 需要由 handler 合并进 data。 */
export interface OntologyEnvelope<T> {
  code: number
  message?: string
  data: T
  meta?: OntologyMetaVO
}

// ── SQL 本体守卫（docs/sql-ontology-guard-design.md §4.7 / §4.8）────────

export interface SqlOntologyIssueVO {
  code: string
  severity: "error" | "warning" | string
  rule?: string
  statementIndex?: number
  message: string
  suggestion?: string
  sqlSnippet?: string
  assetIds?: string[]
  impact?: string
}

export interface SqlOntologyValidateVO {
  ok: boolean
  parseable: boolean
  publishVersion?: number | null
  /** 灰度开关：后端显式回传，缺省即 enforce。 */
  mode?: "off" | "observe" | "enforce" | string
  datasource?: string
  storageEngine?: string
  statements?: Array<{ index: number; kind: string; parseable: boolean; ok: boolean }>
  issues: SqlOntologyIssueVO[]
}

export interface SqlOntologyValidateRequestVO {
  sql: string
  datasource: string
  datasourceId?: number
  publishVersion?: number
  scene?: "explore" | "batch"
}

export interface SearchResourcesRequestVO {
  query: string
  publishVersion?: number
  entityType?: string
  limit?: number
  offset?: number
  filters?: Record<string, string>
}

export interface SearchHitVO {
  assetId: string
  assetVersion?: number
  entityType: string
  name?: string | null
  score?: number | null
}

export interface SearchResourcesVO {
  publishVersion: number
  query?: string
  hits: SearchHitVO[]
  relaxed?: boolean
  total?: number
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
  /** 拒绝通道附加字段（§4.8）。 */
  errorCode?: string
  issues?: SqlOntologyIssueVO[]
  publishVersion?: number | null
  datasource?: string
  statementCount?: number
}

/** /assets/published 的 entityType 必填；未指定时覆盖常用本体类型。 */
const DEFAULT_PUBLISHED_ENTITY_TYPES = [
  "BusinessDomain", "BusinessTerm", "BusinessEntity", "BusinessRelation",
  "SourceEntity", "SourceField", "Dimension", "DimensionLevel", "DimensionValueMap",
  "CleaningRule", "CleaningVersion", "Metric", "QualityRule", "LineageEdge",
  "DataTask", "DeliveryObject", "AcceptanceItem", "BusinessGoal", "OpenQuestion",
].join(",")

export class OntologyClient {
  private readonly apiHost: string
  private readonly authToken?: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch

  constructor(opts: OntologyClientOptions) {
    this.apiHost = opts.apiHost.replace(/\/$/, "")
    this.authToken = opts.authToken
    this.timeoutMs = opts.timeoutMs ?? 15000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /** 传输层：返回 HTTP 状态与已解析 JSON；仅传输失败/鉴权失败抛错。 */
  private async send(path: string, init?: { method?: string; body?: unknown; formData?: FormData; query?: Record<string, string | number | boolean | undefined> }): Promise<{ status: number; ok: boolean; parsed: unknown }> {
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
        body: init?.formData ?? (init?.body === undefined ? undefined : JSON.stringify(init.body)),
        signal: controller.signal,
      })
    } catch (error) {
      const reason = controller.signal.aborted ? `请求超时（${this.timeoutMs}ms）` : `请求失败：${error instanceof Error ? error.message : String(error)}`
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${reason}：${init?.method ?? "GET"} ${path}`, { details: { retryable: true } })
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
      const env = (parsed ?? {}) as Envelope<unknown>
      throw new ToolFailure(ErrCodes.ONT_403_ROLE, `${init?.method ?? "GET"} ${path} 鉴权失败：${env.message ?? env.msg ?? `HTTP ${res.status}`}`)
    }
    return { status: res.status, ok: res.ok, parsed }
  }

  /** 请求信封：保留 data 与 meta（§8.2），非 2xx / 业务码非 0/200 归一化为 ONT_BACKEND_ERROR。 */
  private async requestEnvelope<T>(path: string, init?: { method?: string; body?: unknown; formData?: FormData; query?: Record<string, string | number | boolean | undefined> }): Promise<OntologyEnvelope<T>> {
    const { status, ok, parsed } = await this.send(path, init)
    if (!ok) {
      const env = (parsed ?? {}) as Envelope<unknown>
      const message = env.message ?? env.msg ?? `HTTP ${status}`
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${message}`, { details: { httpStatus: status, raw: parsed } })
    }
    const env = (parsed ?? {}) as Envelope<T>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { raw: parsed } })
    }
    return {
      code: bizCode,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      data: env.data as T,
      ...(env.meta ? { meta: env.meta } : {}),
    }
  }

  /** 既有调用方零改动：内部改为信封后只取 data。 */
  private async request<T>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined> }): Promise<T> {
    return (await this.requestEnvelope<T>(path, init)).data
  }

  // ── 读面 ─────────────────────────────────────────────────────────

  schemaLatest(): Promise<SchemaReleaseVO> {
    return this.request<SchemaReleaseVO>("/ontology/v2/releases/schema/latest")
  }

  publishCurrent(): Promise<PublishVersionVO> {
    return this.request<PublishVersionVO>("/ontology/v2/releases/current")
  }

  listAssets(entityType?: string, offset = 0, limit = 50): Promise<{ total?: number; list?: OntologyEntityVO[]; rows?: OntologyEntityVO[] }> {
    return this.request("/ontology/v2/assets", { query: { entityType, offset, limit } })
  }

  assetDetail(assetId: string): Promise<OntologyEntityVO> {
    return this.request<OntologyEntityVO>("/ontology/v2/assets/detail", { query: { assetId } })
  }

  assetHead(assetId: string): Promise<{ assetId: string; assetVersion: number; contentHash?: string; exists?: boolean }> {
    return this.request("/ontology/v2/assets/head", { query: { assetId } })
  }

  async publishedAssets(opts: { entityType?: string; publishVersion?: number; offset?: number; limit?: number; includePayload?: boolean }): Promise<{ total: number; publishVersion?: number; entityType?: string; list: OntologyEntityVO[] }> {
    const query = {
      entityType: opts.entityType ?? DEFAULT_PUBLISHED_ENTITY_TYPES,
      publishVersion: opts.publishVersion,
      offset: opts.offset,
      limit: opts.limit,
      includePayload: opts.includePayload,
    }
    let data: Record<string, unknown>
    try {
      data = await this.request<Record<string, unknown>>("/ontology/v2/assets/published", { query })
    } catch (error) {
      // 旧后端兼容：/assets/published 在早期构建中不存在，Dispatcher 会以 404/405 拒绝；
      // 两种状态都回退到同一读服务的旧路径 /releases/assets（支持 entityType/publishVersion/includePayload）。
      const httpStatus = (error instanceof ToolFailure ? error.details as { httpStatus?: number } | undefined : undefined)?.httpStatus
      if (httpStatus !== 404 && httpStatus !== 405) throw error
      data = await this.request<Record<string, unknown>>("/ontology/v2/releases/assets", { query })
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
   */
  async publishedByIds(assetIds: string[], publishVersion?: number): Promise<{ publishVersion?: number; list: OntologyEntityVO[] }> {
    const ids = assetIds.filter(Boolean).slice(0, 50)
    const data = await this.request<Record<string, unknown>>("/ontology/v2/assets/published", {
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

  /** 检索本体资源并保留 meta（版本错位必须回给调用方）。 */
  async searchResources(req: SearchResourcesRequestVO): Promise<OntologyEnvelope<SearchResourcesVO>> {
    return this.requestEnvelope<SearchResourcesVO>("/ontology/v2/search/resources", { method: "POST", body: req })
  }

  /** SQL 本体校验：规则只在后端实现，这里只透传结果与 meta。 */
  async validateSql(req: SqlOntologyValidateRequestVO): Promise<OntologyEnvelope<SqlOntologyValidateVO>> {
    return this.requestEnvelope<SqlOntologyValidateVO>("/ontology/v2/sql/validate", { method: "POST", body: req })
  }

  /**
   * 执行 SQL（同步 /execute）。拒绝通道为业务码 409，不能按普通失败归一化，
   * 因此这里不做 code 校验，由调用方按 errorCode/issues 处理。
   */
  async executeSql(req: { codeContent: string; codeType: string; engineType: string; datasources?: string[]; remark?: string }): Promise<OntologyEnvelope<SqlExecutionVO>> {
    const form = new FormData()
    form.append("request", new Blob([JSON.stringify(req)], { type: "application/json" }), "request.json")
    const { status, ok, parsed } = await this.send("/development/execution/execute", { method: "POST", formData: form })
    const env = (parsed ?? {}) as Envelope<SqlExecutionVO>
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (!ok) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `POST /development/execution/execute 失败：${env.message ?? env.msg ?? `HTTP ${status}`}`, { details: { httpStatus: status, raw: parsed } })
    }
    return {
      code: Number.isFinite(bizCode) ? bizCode : 0,
      ...(env.message !== undefined ? { message: env.message } : env.msg !== undefined ? { message: env.msg } : {}),
      data: env.data as SqlExecutionVO,
      ...(env.meta ? { meta: env.meta } : {}),
    }
  }

  sparql(query: string): Promise<SparqlResultVO> {
    return this.request<SparqlResultVO>("/ontology/v2/graph/sparql", { method: "POST", body: { query } })
  }

  precheck(): Promise<Record<string, unknown>> {
    return this.request("/ontology/v2/releases/precheck")
  }

  // ── 业务本体建模（v2 modeling）────────────────────────────────────

  /** 按 DDL 指纹读取建模表上下文；后端内存缓存过期时可能 404，调用方用记录兜底。 */
  modelingTableContext(digest: string): Promise<Record<string, unknown>> {
    return this.request(`/ontology/v2/modeling/table-contexts/${encodeURIComponent(digest)}`)
  }

  /** 读取建模记录（含 tableJson 与 ontologyJson）；agent 不写库，只读取当前记录做基线。 */
  modelingRecord(modelKey: string): Promise<Record<string, unknown>> {
    return this.request(`/ontology/v2/modeling/models/${encodeURIComponent(modelKey)}`)
  }

  // ── 写面（网关内部；approve/publish 无入口）──────────────────────

  validate(entities: EntityCommit[]): Promise<GraphValidationVO> {
    return this.request<GraphValidationVO>("/ontology/v2/graph/validation", { method: "POST", body: { mode: "payload", entities } })
  }

  createDraft(input: { entityType: string; assetId: string; payload: Record<string, unknown>; relations?: Record<string, string | string[]>; batchId?: string }): Promise<AssetReceipt> {
    const { entityType, assetId, payload, relations, batchId } = input
    return this.request<AssetReceipt>("/ontology/v2/assets/drafts", {
      method: "POST",
      body: { assetId, entityType, content: { payload, relations: relations ?? {} }, ...(batchId ? { batchId } : {}) },
    })
  }

  updateDraft(assetId: string, assetVersion: number, input: { payload: Record<string, unknown>; relations?: Record<string, string | string[]>; expectedContentHash: string; batchId?: string }): Promise<AssetReceipt> {
    const { payload, relations, expectedContentHash, batchId } = input
    return this.request<AssetReceipt>(`/ontology/v2/assets/drafts/${encodeURIComponent(assetId)}/${assetVersion}`, {
      method: "PUT",
      body: {
        content: { payload, relations: relations ?? {} },
        expectedContentHash,
        ...(batchId ? { batchId } : {}),
      },
    })
  }

  /** 当前后端 /commit 为单资源写入；保留批量兼容签名，按拓扑顺序逐条提交。 */
  async commitMachine(input: { releaseVersion?: string; entities: EntityCommit[]; batchId?: string }): Promise<Array<AssetReceipt & { entityId: string }>> {
    const out: Array<AssetReceipt & { entityId: string }> = []
    for (const entity of input.entities) {
      const receipt = await this.request<AssetReceipt>("/ontology/v2/assets/commit", {
        method: "POST",
        body: {
          assetId: entity.entityId,
          entityType: entity.entityType,
          content: { payload: entity.payload, relations: entity.relations ?? {} },
          ...(input.batchId ? { batchId: input.batchId } : {}),
        },
      })
      out.push({ ...receipt, entityId: entity.entityId })
    }
    return out
  }

  /** 引用检查远端兜底：返回实际存在的 entityId 集合。 */
  async exists(entityIds: string[]): Promise<Set<string>> {
    if (entityIds.length === 0) return new Set()
    const out = new Set<string>()
    const BATCH = 50
    for (let i = 0; i < entityIds.length; i += BATCH) {
      const batch = entityIds.slice(i, i + BATCH)
      try {
        const res = await this.request<{ exists?: string[]; missing?: string[] }>("/ontology/v2/graph/exists", { method: "POST", body: { entityIds: batch } })
        for (const id of res.exists ?? []) out.add(id)
        // 兜底端点不可用时逐个 head 检查由调用方决定；此处吞掉失败按「全部存在」放行（远端校验兜底）
        if (!res.exists && !res.missing) batch.forEach((id) => out.add(id))
      } catch {
        batch.forEach((id) => out.add(id))
      }
    }
    return out
  }

  /** SPARQL 白名单（00 §6.1：只读 SELECT/ASK）。 */
  sparqlSafe(query: string): Promise<SparqlResultVO> {
    const trimmed = query.replace(/^\s+|\s+$/g, "")
    const head = trimmed.slice(0, 16).toUpperCase()
    if (!/^SELECT|^ASK/.test(head)) {
      throw new ToolFailure(ErrCodes.ONT_SPARQL_FORBIDDEN, "SPARQL 仅允许 SELECT / ASK 只读查询")
    }
    if (/INSERT|DELETE|DROP|LOAD|CLEAR|CREATE|CONSTRUCT|UPDATE/i.test(trimmed.slice(0, 64))) {
      throw new ToolFailure(ErrCodes.ONT_SPARQL_FORBIDDEN, "SPARQL 查询包含被禁止的关键字")
    }
    return this.sparql(query)
  }
}

/** violations 归一化（00 §6.4：{entityId, rule, level, message}）。 */
export function normalizeViolations(vo: GraphValidationVO): Violation[] {
  const raw = vo.violations ?? vo.ruleViolations ?? []
  return raw.map((v) => {
    const severity = String(v["severity"] ?? v["level"] ?? "error").toLowerCase()
    return {
      entityId: String(v["entityId"] ?? v["focusNode"] ?? v["assetId"] ?? ""),
      rule: String(v["rule"] ?? v["ruleCode"] ?? v["constraint"] ?? "unknown"),
      level: severity === "warn" || severity === "warning" || severity === "info" ? "warn" : "error",
      message: String(v["message"] ?? v["detail"] ?? JSON.stringify(v)),
    }
  })
}
