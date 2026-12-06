/**
 * 已发布本体 / 当前草稿 / 资源检索 / 服务端校验。
 *
 * onto-agent 的读面只保留四类能力（与设计稿 §7.3 对齐）：
 * 1. 加载已有业务本体（业务域、术语、当前草稿）；
 * 2. 资源检索（复用已有实体/指标/表，避免重复造概念）；
 * 3. 推理（关系路径、影响面、指标血缘等候选）；
 * 4. 校验（服务端权威 ModelSpec 校验，本地检查只做兜底）。
 *
 * 所有接口都按“可用/不可用”返回，不把后端缺失伪装成空数据。
 */
import {
  getModelingDraft,
  getPublishCurrent,
  inferOntology,
  listBusinessDomains,
  listBusinessTerms,
  searchResources,
  validateModelingRevision,
  type ModelingValidationIssueVO,
  type ReasoningIntent,
} from "../../../shared/lib/backend"
import type { OntologyResult } from "../../../shared/lib/backend"
import { normalizeModelSpec, type ModelSpec } from "./model-spec"
import { modelCounts, modelHashOf, type OntoExistingSnapshot } from "./model-store"

export interface LoadedExisting {
  snapshot: OntoExistingSnapshot
  draftModel?: ModelSpec
}

export interface LoadExistingOptions {
  publishVersion?: number
  projectKey?: string
  /** 每类业务对象最多读取多少条；默认 200。 */
  limit?: number
}

function pageLimit(value: number | undefined): number {
  const limit = Math.floor(value ?? 200)
  return Math.min(500, Math.max(1, limit))
}

function failureMessage(result: Exclude<OntologyResult<never>, { status: "ok" }>): string {
  return `${result.code}：${result.message}`
}

/** 把后端草稿的 model 解析成 ModelSpec；字符串按 JSON 解。 */
function parseDraftModel(raw: unknown): ModelSpec | undefined {
  if (!raw) return undefined
  if (typeof raw === "string") {
    try {
      return normalizeModelSpec(JSON.parse(raw))
    } catch {
      return undefined
    }
  }
  if (typeof raw === "object") return normalizeModelSpec(raw)
  return undefined
}

/**
 * 加载已发布本体摘要 + 当前草稿。
 *
 * 缺发布版时仍返回业务域/术语的可用状态与告警，交由上层决定是否继续；
 * 不抛异常，避免首次建模被后端读面故障阻断。
 */
export async function loadExistingOntology(options: LoadExistingOptions = {}): Promise<LoadedExisting> {
  const warnings: string[] = []
  let publishVersion = options.publishVersion

  if (!publishVersion || publishVersion <= 0) {
    const current = await getPublishCurrent().catch(
      (error: unknown) =>
        ({
          status: "unavailable" as const,
          code: "E_UNAVAILABLE",
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        }) satisfies Exclude<OntologyResult<never>, { status: "ok" }>,
    )
    if (current.status === "ok" && current.data?.publishVersion) {
      publishVersion = current.data.publishVersion
    } else {
      warnings.push(
        current.status === "ok"
          ? "当前没有可用发布版，跳过已发布本体加载"
          : `读取发布版失败：${failureMessage(current)}`,
      )
    }
  }

  const limit = pageLimit(options.limit)
  const domains: OntoExistingSnapshot["domains"] = []
  const terms: OntoExistingSnapshot["terms"] = []

  if (publishVersion) {
    const [domainResult, termResult] = await Promise.all([
      listBusinessDomains({ publishVersion, size: limit }).catch(
        (error: unknown) =>
          ({
            status: "unavailable" as const,
            code: "E_UNAVAILABLE",
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          }) satisfies Exclude<OntologyResult<never>, { status: "ok" }>,
      ),
      listBusinessTerms({ publishVersion, size: limit }).catch(
        (error: unknown) =>
          ({
            status: "unavailable" as const,
            code: "E_UNAVAILABLE",
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          }) satisfies Exclude<OntologyResult<never>, { status: "ok" }>,
      ),
    ])
    if (domainResult.status === "ok") {
      for (const domain of domainResult.data.records ?? []) {
        if (!domain.domainCode) continue
        domains.push({
          code: domain.domainCode,
          name: domain.name ?? domain.domainCode,
          ...(domain.description ? { description: domain.description } : {}),
        })
      }
    } else {
      warnings.push(`读取业务域失败：${failureMessage(domainResult)}`)
    }
    if (termResult.status === "ok") {
      for (const term of termResult.data.records ?? []) {
        if (!term.termCode) continue
        terms.push({ code: term.termCode, name: term.canonicalName ?? term.termCode })
      }
    } else {
      warnings.push(`读取术语失败：${failureMessage(termResult)}`)
    }
  }

  let draftModel: ModelSpec | undefined
  let draft: OntoExistingSnapshot["draft"] = {
    available: false,
    reason: "尚未读取草稿",
  }
  const draftResult = await getModelingDraft(options.projectKey).catch(
    (error: unknown) =>
      ({
        status: "unavailable" as const,
        code: "E_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      }) satisfies Exclude<OntologyResult<never>, { status: "ok" }>,
  )
  if (draftResult.status === "ok") {
    draftModel = parseDraftModel(draftResult.data?.model)
    draft = draftModel
      ? {
          available: true,
          modelHash: draftResult.data?.modelHash ?? modelHashOf(draftModel),
          counts: modelCounts(draftModel),
        }
      : {
          available: false,
          reason: "服务端返回的草稿没有 model 字段",
        }
  } else if (draftResult.status === "not_found") {
    draft = { available: false, reason: "当前项目没有建模草稿" }
  } else if (draftResult.status === "not_implemented") {
    draft = { available: false, reason: "服务端尚未提供建模草稿接口" }
  } else {
    draft = { available: false, reason: failureMessage(draftResult) }
    warnings.push(`读取建模草稿失败：${failureMessage(draftResult)}`)
  }

  const available = Boolean(publishVersion) && (domains.length > 0 || terms.length > 0 || draft.available)
  return {
    snapshot: {
      available,
      ...(publishVersion ? { publishVersion } : {}),
      domains,
      terms,
      draft,
      warnings,
    },
    ...(draftModel ? { draftModel } : {}),
  }
}

export interface SearchExistingParams {
  query: string
  publishVersion?: number
  entityType?: string
  limit?: number
}

export interface SearchExistingResult {
  ok: boolean
  code?: string
  message?: string
  retryable?: boolean
  publishVersion?: number
  query?: string
  hits: Array<{ assetId: string; entityType: string; name?: string | null; score: number }>
  relaxed?: boolean
}

/** 资源检索：只回命中摘要，不展开详情；供复用判断使用。 */
export async function searchExistingResources(params: SearchExistingParams): Promise<SearchExistingResult> {
  const result = await searchResources({
    query: params.query,
    ...(params.publishVersion ? { publishVersion: params.publishVersion } : {}),
    ...(params.entityType ? { entityType: params.entityType } : {}),
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
  })
  if (result.status !== "ok") {
    return {
      ok: false,
      code: result.code,
      message: result.message,
      retryable: result.retryable,
      hits: [],
    }
  }
  return {
    ok: true,
    publishVersion: result.data.publishVersion,
    query: result.data.query,
    hits: (result.data.hits ?? []).map((hit) => ({
      assetId: hit.assetId,
      entityType: hit.entityType,
      name: hit.name ?? null,
      score: hit.score,
    })),
    relaxed: result.data.relaxed,
  }
}

export interface InferExistingParams {
  publishVersion?: number
  intent: ReasoningIntent
  seeds: string[]
  relations?: string[]
  depth?: number
  limit?: number
  minConfidence?: number
}

/** 只读推理：返回推理结论与依据；llm 来源的结论仍只作为候选。 */
export async function inferExisting(params: InferExistingParams): Promise<Record<string, unknown>> {
  if (!params.publishVersion || params.publishVersion <= 0) {
    return {
      ok: false,
      code: "E_NO_PUBLISH_VERSION",
      message: "推理需要 run 钉定的发布版；请先发布本体或显式传入 publishVersion",
      inferences: [],
    }
  }
  const result = await inferOntology({
    publishVersion: params.publishVersion,
    intent: params.intent,
    seeds: params.seeds,
    ...(params.relations?.length ? { relations: params.relations } : {}),
    ...(params.depth !== undefined ? { depth: params.depth } : {}),
    ...(params.limit !== undefined ? { limit: params.limit } : {}),
    ...(params.minConfidence !== undefined ? { minConfidence: params.minConfidence } : {}),
  })
  if (result.status !== "ok") {
    return {
      ok: false,
      code: result.code,
      message: result.message,
      retryable: result.retryable,
      inferences: [],
    }
  }
  return {
    ok: true,
    inferences: result.data.inferences ?? [],
    truncated: result.data.truncated,
    unsupported: result.data.unsupported ?? [],
    unknownSeeds: result.data.unknownSeeds ?? [],
    scannedTriples: result.data.scannedTriples,
  }
}

export interface ServerValidationResult {
  available: boolean
  ok: boolean
  issues: ModelingValidationIssueVO[]
  summary?: { errors?: number; warnings?: number }
  modelHash?: string | null
  reason?: string
}

/**
 * 服务端权威校验。接口不可用时 available=false，调用方必须继续用本地检查
 * 并显式标注“服务端未校验”，不能把缺失接口当成 ok=true。
 */
export async function validateModelOnServer(
  model: ModelSpec,
  projectKey?: string,
): Promise<ServerValidationResult> {
  const result = await validateModelingRevision({ model, projectKey }).catch(
    (error: unknown) =>
      ({
        status: "unavailable" as const,
        code: "E_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      }) satisfies Exclude<OntologyResult<never>, { status: "ok" }>,
  )
  if (result.status !== "ok") {
    return {
      available: false,
      ok: true,
      issues: [],
      reason: `${result.code}：${result.message}`,
    }
  }
  return {
    available: true,
    ok: result.data?.ok !== false,
    issues: Array.isArray(result.data?.issues) ? result.data.issues : [],
    ...(result.data?.summary ? { summary: result.data.summary } : {}),
    ...(result.data?.modelHash !== undefined ? { modelHash: result.data.modelHash } : {}),
  }
}
