/**
 * req-doc 的推理调用层（2026-12-01）。
 *
 * 职责边界：
 * - 只负责「按 run 固定的发布版调用后端推理接口、缓存、分级、证据收敛」；
 * - 不做任何推理：闭包/类型/range 推导由后端存储的推理引擎完成（TDB2→Jena，GraphDB→其 ruleset）；
 * - 结果只作候选：高置信进「推理补充（待确认）」，中置信进第 9 章，低置信只留证据文件；
 * - 发布版号只在内部使用，不进入工具返回/文档/证据摘要。
 */
import {
  inferOntology,
  type ReasoningInferenceVO,
  type ReasoningIntent,
  type ReasoningResultVO,
} from "../../shared/lib/ontology"
import type { OntologyModel } from "./assets-load"

export type InferenceGrade = "high" | "medium" | "low"

export type ReasoningRequestOptions = {
  publishVersion: number
  intent: ReasoningIntent
  seeds: string[]
  relations?: string[]
  depth?: number
  limit?: number
  minConfidence?: number
}

export type ReasoningCallResult =
  | { ok: true; result: ReasoningResultVO; cached: boolean }
  | { ok: false; code: string; message: string; retryable: boolean }

const MAX_SEEDS = 50
const CACHE_LIMIT = 32
const cache = new Map<string, ReasoningResultVO>()

/** 测试用：清空进程内缓存。 */
export function clearReasoningCache(): void {
  cache.clear()
}

function cacheKey(options: ReasoningRequestOptions): string {
  const seeds = [...new Set(options.seeds)].sort().join(",")
  const relations = [...(options.relations ?? [])].sort().join(",")
  return [
    options.publishVersion,
    options.intent,
    seeds,
    relations,
    options.depth ?? "",
    options.limit ?? "",
    options.minConfidence ?? "",
  ].join("|")
}

/**
 * 调用后端推理。缓存键包含发布版：发布版快照不可变，同一 run 内重复调用可直接复用；
 * 失败不缓存，避免把一次瞬时故障固化到整个 run。
 */
export async function inferForRun(options: ReasoningRequestOptions): Promise<ReasoningCallResult> {
  const seeds = [...new Set(options.seeds.filter((id) => typeof id === "string" && id.trim() !== ""))]
    .slice(0, MAX_SEEDS)
  if (seeds.length === 0) {
    return {
      ok: false,
      code: "E_REASONING_NO_SEEDS",
      message: "没有可用的推理种子：请先给出具体表/指标/清洗规则，或确认本次装载范围。",
      retryable: false,
    }
  }
  const normalized: ReasoningRequestOptions = { ...options, seeds }
  const key = cacheKey(normalized)
  const hit = cache.get(key)
  if (hit) return { ok: true, result: hit, cached: true }

  const response = await inferOntology({
    publishVersion: normalized.publishVersion,
    intent: normalized.intent,
    seeds: normalized.seeds,
    relations: normalized.relations,
    depth: normalized.depth,
    limit: normalized.limit,
    minConfidence: normalized.minConfidence,
  })
  if (response.status !== "ok") {
    return {
      ok: false,
      code: normalizeErrorCode(response.status, response.code, response.message),
      message: response.message,
      retryable: Boolean(response.retryable),
    }
  }
  const result = normalizeResult(response.data)
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, result)
  return { ok: true, result, cached: false }
}

const KNOWN_REASONING_CODES = [
  "E_REASONING_UNSUPPORTED",
  "E_REASONING_INTENT_INVALID",
  "E_REASONING_REQUEST_INVALID",
  "E_REASONING_SCHEMA_UNAVAILABLE",
  "E_REASONING_TOO_LARGE",
  "E_REASONING_ENGINE_FAILED",
  "E_PUBLISH_VERSION_NOT_FOUND",
  "E_PUBLISH_PROJECTING",
  "E_PUBLISH_VERSION_GRAPH_EVICTED",
  "E_ASSET_NOT_IN_VERSION",
] as const

/**
 * 后端错误经统一信封后可能只剩 `E_BUSINESS_501` 之类的外层码；
 * 这里按消息里的显式业务码还原，保证版本回收/未配置推理能被准确分流。
 */
function normalizeErrorCode(status: string, code: string, message: string): string {
  if ((KNOWN_REASONING_CODES as readonly string[]).includes(code)) return code
  for (const known of KNOWN_REASONING_CODES) {
    if (message.includes(known)) return known
  }
  if (status === "not_found") return "E_PUBLISH_VERSION_NOT_FOUND"
  if (status === "unavailable") return "E_REASONING_UNAVAILABLE"
  return code
}

/** 只保留带规则与依据的条目；低置信条目仍保留，由分级层决定用途。 */
export function normalizeResult(result: ReasoningResultVO | null | undefined): ReasoningResultVO {
  const inferences = Array.isArray(result?.inferences) ? result.inferences : []
  const kept = inferences.filter((item): item is ReasoningInferenceVO =>
    Boolean(
      item &&
        typeof item.subject === "string" &&
        item.subject !== "" &&
        typeof item.predicate === "string" &&
        item.predicate !== "" &&
        typeof item.object === "string" &&
        item.object !== "" &&
        typeof item.rule === "string" &&
        item.rule !== "" &&
        Array.isArray(item.basis) &&
        item.basis.length > 0,
    ),
  )
  return {
    inferences: kept,
    truncated: Boolean(result?.truncated),
    unsupported: Array.isArray(result?.unsupported) ? result.unsupported : [],
    unknownSeeds: Array.isArray(result?.unknownSeeds) ? result.unknownSeeds : [],
    scannedTriples: typeof result?.scannedTriples === "number" ? result.scannedTriples : 0,
  }
}

/**
 * 分级口径：
 * - rule + >=0.9 → high（可进「推理补充（待确认）」，仍不得改写事实表）；
 * - rule + >=0.6 或 llm + >=0.9 → medium（只进第 9 章）；
 * - 其余 → low（只留证据文件）。
 */
export function gradeInference(item: ReasoningInferenceVO): InferenceGrade {
  const confidence = typeof item.confidence === "number" ? item.confidence : 0
  if (item.origin === "rule" && confidence >= 0.9) return "high"
  if ((item.origin === "rule" && confidence >= 0.6) || confidence >= 0.9) return "medium"
  return "low"
}

export function countGrades(result: ReasoningResultVO): Record<InferenceGrade, number> {
  const counts: Record<InferenceGrade, number> = { high: 0, medium: 0, low: 0 }
  for (const item of result.inferences) counts[gradeInference(item)] += 1
  return counts
}

/** 可被文档引用的推理（高/中置信）。 */
export function usableInferences(result: ReasoningResultVO): ReasoningInferenceVO[] {
  return result.inferences.filter((item) => gradeInference(item) !== "low")
}

export function summarizeReasoning(result: ReasoningResultVO): {
  total: number
  grades: Record<InferenceGrade, number>
  byRule: Record<string, number>
  byPredicate: Record<string, number>
} {
  const byRule: Record<string, number> = {}
  const byPredicate: Record<string, number> = {}
  for (const item of result.inferences) {
    byRule[item.rule] = (byRule[item.rule] ?? 0) + 1
    byPredicate[item.predicate] = (byPredicate[item.predicate] ?? 0) + 1
  }
  return { total: result.inferences.length, grades: countGrades(result), byRule, byPredicate }
}

/**
 * 从装载模型里取推理种子，优先度：表 → 指标 → 清洗 → 治理实体。
 * 上限 50（与后端 max-seeds 对齐）；超出时调用方应在 gaps 里说明只覆盖了前 50 个。
 */
export function seedsFromModel(model: OntologyModel): { seeds: string[]; total: number } {
  const ordered = [
    ...model.tables.map((item) => item.assetId),
    ...model.metrics.map((item) => item.assetId),
    ...model.cleaningRules.map((item) => item.assetId),
    ...model.dimensions.items.map((item) => item.assetId),
    ...model.qualityRules.items.map((item) => item.assetId),
    ...model.deliveryObjects.items.map((item) => item.assetId),
    ...model.acceptanceItems.items.map((item) => item.assetId),
    ...model.analyticScenes.items.map((item) => item.assetId),
    ...model.businessGoals.items.map((item) => item.assetId),
    ...model.openQuestions.items.map((item) => item.assetId),
  ]
  const unique = [...new Set(ordered.filter(Boolean))]
  return { seeds: unique.slice(0, MAX_SEEDS), total: unique.length }
}

/** 推理结果 → 第 9 章/审查提示用的文本行。 */
export function inferenceQuestion(item: ReasoningInferenceVO): string {
  return `${item.subject} 经 ${item.predicate} 关联到 ${item.object}（${item.rule}，置信 ${item.confidence}）：${item.explanation}`
}
