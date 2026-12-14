import type { OntologyMetaVO, SqlOntologyIssueVO } from "../../core/gateway/client"

export function ok(data: unknown) {
  return { ok: true as const, data }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** meta 合并进 data：模型看不到信封 meta，必须显式暴露版本与告警。 */
export function withMeta<T extends Record<string, unknown>>(
  data: T,
  meta: OntologyMetaVO | undefined,
  resolvedPublishVersion: number | undefined,
): T {
  if (!meta) {
    return resolvedPublishVersion !== undefined ? { ...data, publishVersion: resolvedPublishVersion } : data
  }
  return {
    ...data,
    ...(resolvedPublishVersion !== undefined ? { publishVersion: resolvedPublishVersion } : {}),
    ...(meta.currentPublishVersion !== undefined ? { currentPublishVersion: meta.currentPublishVersion } : {}),
    ...(meta.stale !== undefined ? { stale: meta.stale } : {}),
    ...(meta.warnings ? { warnings: meta.warnings } : {}),
  }
}

/** stale 时必须显式告诉模型先重新检索（§8.3）。 */
export function staleNotice(meta: OntologyMetaVO | undefined, resolvedPublishVersion: number | undefined): string | null {
  if (!meta?.stale) return null
  const from = resolvedPublishVersion
  const to = meta.currentPublishVersion
  if (typeof from === "number" && typeof to === "number") {
    return `你的检索基于 ${from} 版，当前已 ${to} 版，请重新检索后再规划`
  }
  return "本体已发布新版本，请重新检索后再规划"
}

export function summarizeIssues(issues: SqlOntologyIssueVO[] | undefined): SqlOntologyIssueVO[] {
  return issues ?? []
}

export function assetSummary(entity: Record<string, unknown>) {
  return {
    assetId: entity.entityId,
    entityType: entity.entityType,
    ...(entity.name !== undefined ? { name: entity.name } : {}),
    payload: entity.payload ?? null,
    relations: entity.relations ?? null,
  }
}

/** 语义覆盖按类型报告，避免“未命中概念/业务域”被误写成“未命中指标”。 */
const SEMANTIC_ENTITY_TYPES = ["Metric", "Concept", "BusinessDomain"] as const

interface SemanticCoverage {
  metric: boolean
  concept: boolean
  businessDomain: boolean
  hitTypes: string[]
  missing: string[]
}

export function semanticCoverageOf(hits: Array<{ entityType?: string }>, assets: Array<{ entityType?: unknown }>): SemanticCoverage {
  const types = new Set<string>()
  for (const hit of hits) if (hit.entityType) types.add(hit.entityType)
  for (const asset of assets) if (typeof asset.entityType === "string" && asset.entityType) types.add(asset.entityType)
  const has = (type: string) => types.has(type)
  const missing = SEMANTIC_ENTITY_TYPES.filter((type) => !has(type))
  return {
    metric: has("Metric"),
    concept: has("Concept"),
    businessDomain: has("BusinessDomain"),
    hitTypes: SEMANTIC_ENTITY_TYPES.filter((type) => has(type)),
    missing: [...missing],
  }
}

export function semanticHintOf(coverage: SemanticCoverage): string | null {
  if (coverage.missing.length === 0) return null
  if (!coverage.metric) {
    return "本次检索未命中已发布 Metric：如问题确需指标口径，可换用指标编码/名称再检索或调用 data_check_metric_support；若使用表字段自行计算，必须在口径段明确「未命中已发布指标，口径由本次查询定义」。Concept/BusinessDomain 未命中不代表 Metric 不存在。"
  }
  return `本次已命中已发布 Metric；未命中 ${coverage.missing.join(" / ")}。不得声称「未命中已发布指标」；只有 Concept/BusinessDomain 可标注未命中，指标定义优先采用已返回的 Metric payload。`
}
