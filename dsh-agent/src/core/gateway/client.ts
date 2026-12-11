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

type Envelope<T> = { code?: number | string; message?: string; msg?: string; data?: T }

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

  private async request<T>(path: string, init?: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | undefined> }): Promise<T> {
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
      res = await this.fetchImpl(url, { method: init?.method ?? "GET", headers, body: init?.body === undefined ? undefined : JSON.stringify(init.body), signal: controller.signal })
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

    if (!res.ok) {
      const env = (parsed ?? {}) as Envelope<unknown>
      const message = env.message ?? env.msg ?? `HTTP ${res.status}`
      if (res.status === 401 || res.status === 403) {
        throw new ToolFailure(ErrCodes.ONT_403_ROLE, `${init?.method ?? "GET"} ${path} 鉴权失败：${message}`)
      }
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${message}`, { details: { httpStatus: res.status, raw: parsed } })
    }

    const env = (parsed ?? {}) as Envelope<T>
    // envelope.code 非 0/200 视为业务失败
    const bizCode = typeof env.code === "number" ? env.code : typeof env.code === "string" ? Number(env.code) : 0
    if (Number.isFinite(bizCode) && bizCode !== 0 && bizCode !== 200) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `${init?.method ?? "GET"} ${path} 失败：${env.message ?? env.msg ?? `code ${env.code}`}`, { details: { raw: parsed } })
    }
    return env.data as T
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
      // 旧后端兼容：仅 404 时回退到已下线前的 /releases/assets。
      if (!(error instanceof ToolFailure) || (error.details as { httpStatus?: number } | undefined)?.httpStatus !== 404) throw error
      data = await this.request<Record<string, unknown>>("/ontology/v2/releases/assets", { query })
    }
    return {
      total: Number(data["total"] ?? 0),
      publishVersion: data["publishVersion"] as number | undefined,
      entityType: data["entityType"] as string | undefined,
      list: ((data["records"] ?? data["assets"] ?? data["list"] ?? data["rows"] ?? []) as Record<string, unknown>[]).map(normalizeEntity),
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
