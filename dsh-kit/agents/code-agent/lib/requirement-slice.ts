/**
 * 按本轮计划为编码子 agent 生成模型驱动的需求切片。
 *
 * 首次派发返回完整字段及条目 contentHash；后续只返回 requirementRefs/hash。
 * 本模块不解析 Markdown，也不依赖 docs-agent 的章节切分器。
 */
import type { RequirementModel } from "../../../../theia-ext/src/common/requirement-model"
import type { DocLedger, LedgerRequirement } from "./doc-ledger"

export interface RequirementSlice {
  requirementRefs: string[]
  contentHash: string
  metrics: Array<Record<string, string>>
  cleaningRules: Array<Record<string, string>>
  qualityRules: Array<Record<string, string>>
  designMappings: Array<Record<string, string>>
  acceptanceItems: Array<Record<string, string>>
  deliveryObjects: Array<Record<string, string>>
  openQuestions: Array<Record<string, string>>
  assumptions: string[]
}

function refsOf(plan: Record<string, unknown> | undefined, facts: Record<string, unknown>): Set<string> {
  // 有正式 plan 时，facts.metricCodes 是全量编码，不能把所有指标重新注入。
  const source = plan ?? facts
  const raw = [
    ...(Array.isArray(source.requirementIds) ? source.requirementIds : []),
    ...(Array.isArray(source.metrics) ? source.metrics : []),
    ...(!plan && Array.isArray(facts.metricCodes) ? facts.metricCodes : []),
  ]
  return new Set(raw.filter((item): item is string => typeof item === "string").map((item) => item.toUpperCase()))
}

function plannedTablesOf(plan: Record<string, unknown> | undefined, facts: Record<string, unknown>): Set<string> {
  return new Set(
    [
      ...(Array.isArray(plan?.tables) ? plan!.tables : []),
      ...(Array.isArray(facts.expectedTables) ? facts.expectedTables : []),
    ].filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase()),
  )
}

function recordOf(item: LedgerRequirement): Record<string, string> {
  const record: Record<string, string> = {
    ...item.fields,
    code: item.fields.code || item.id,
    changeStatus: item.changeStatus,
    contentHash: item.contentHash,
  }
  if (item.name) record.name = item.name
  if (item.table) record.table = item.table
  if (item.fields.sourceTable && !record.source) record.source = item.fields.sourceTable
  if (item.fields.targetTable && !record.table) record.table = item.fields.targetTable
  if (item.fields.fieldMapping && !record.mapping) record.mapping = item.fields.fieldMapping
  if (item.fields.sourceFields && !record.sourceField) record.sourceField = item.fields.sourceFields
  if (item.fields.targetFields && !record.targetField) record.targetField = item.fields.targetFields
  if (item.fields.caliber && !record.expression && item.type === "metric") record.expression = item.fields.caliber
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== "" && value !== undefined))
}

function matchesRefs(item: LedgerRequirement, refs: Set<string>): boolean {
  const tokens = [item.id, item.fields.code, item.name, item.table]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toUpperCase())
  return tokens.some((token) => refs.has(token) || refs.has(token.replace(/^DESIGN:/, "")))
}

/** 输出与 ledger/coverage 完全一致的规范引用，不用 fields.code 替代 design:<table>。 */
function refOf(item: LedgerRequirement): string {
  return item.id
}

function matchesTables(item: LedgerRequirement, tables: Set<string>): boolean {
  if (tables.size === 0) return true
  const landing = [
    item.table,
    item.fields.table,
    item.fields.targetTable,
    item.fields.target,
    item.fields.source,
    item.fields.sourceTable,
    item.fields.landing,
    item.fields.path,
    item.name,
  ].filter((value): value is string => Boolean(value)).join(" ").toLowerCase()
  return [...tables].some((table) => {
    const short = table.split(".").pop() ?? table
    return landing.includes(table) || (short.length > 0 && landing.includes(short))
  })
}

function selected(
  ledger: DocLedger,
  type: LedgerRequirement["type"],
  refs: Set<string>,
  tables: Set<string>,
  options: { metric?: boolean; design?: boolean; auxiliary?: boolean } = {},
): Array<Record<string, string>> {
  return ledger.requirements
    .filter((item) => item.type === type && item.changeStatus !== "removed")
    .filter((item) => {
      if (options.metric) return matchesRefs(item, refs)
      if (options.auxiliary) {
        const related = [
          item.fields.affects,
          item.fields.requirementIds,
          item.fields.metricCodes,
          item.fields.ruleCodes,
          item.fields.path,
          item.fields.table,
        ].filter((value): value is string => Boolean(value)).join(" ").toUpperCase()
        if (matchesRefs(item, refs)) return true
        const referenced = [...refs].some((ref) => related.includes(ref))
        return referenced || matchesTables(item, tables)
      }
      if (matchesRefs(item, refs)) return true
      return matchesTables(item, tables)
    })
    .map((item) => ({ ...recordOf(item), requirementId: refOf(item) }))
}

function assumptionsOf(model: RequirementModel | undefined, facts: Record<string, unknown>): string[] {
  const extra = model?.extra?.assumptions
  const candidates = [
    ...(Array.isArray(extra) ? extra : []),
    ...(Array.isArray(facts.assumptions) ? facts.assumptions : []),
  ]
  return [...new Set(candidates.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
}

export function buildRequirementSlice(input: {
  /** 兼容旧调用签名；生产实现不读取或解析该正文。 */
  document?: string
  docHash: string
  plan?: Record<string, unknown>
  facts: Record<string, unknown>
  ledger: DocLedger
  model?: RequirementModel
}): RequirementSlice {
  const refs = refsOf(input.plan, input.facts)
  const plannedTables = plannedTablesOf(input.plan, input.facts)
  const metrics = selected(input.ledger, "metric", refs, plannedTables, { metric: true })
  const cleaningRules = selected(input.ledger, "cleaning", refs, plannedTables)
  const qualityRules = selected(input.ledger, "quality", refs, plannedTables)
  const designMappings = selected(input.ledger, "design", refs, plannedTables, { design: true })
  const acceptanceItems = selected(input.ledger, "acceptance", refs, plannedTables, { auxiliary: true })
  const deliveryObjects = selected(input.ledger, "delivery", refs, plannedTables, { auxiliary: true })
  const openQuestions = (input.model?.openQuestions ?? [])
    .filter((question) => question.status !== "closed" && question.status !== "resolved")
    .map((question) => ({
      code: question.code,
      question: question.question,
      ...(question.category ? { category: question.category } : {}),
      ...(question.blocking !== undefined ? { blocking: String(question.blocking) } : {}),
      ...(question.status ? { status: question.status } : { status: "open" }),
      ...(question.affects?.length ? { affects: question.affects.join(",") } : {}),
    }))
  const requirementRefs = [
    ...metrics.map((item) => item.requirementId),
    ...cleaningRules.map((item) => item.requirementId),
    ...qualityRules.map((item) => item.requirementId),
    ...designMappings.map((item) => item.requirementId),
    ...acceptanceItems.map((item) => item.requirementId),
    ...deliveryObjects.map((item) => item.requirementId),
  ]
  return {
    requirementRefs: [...new Set(requirementRefs)],
    contentHash: input.docHash,
    metrics,
    cleaningRules,
    qualityRules,
    designMappings,
    acceptanceItems,
    deliveryObjects,
    openQuestions,
    assumptions: assumptionsOf(input.model, input.facts),
  }
}

/** 后续派发只保留引用，不重复完整口径。 */
export function requirementRefOnly(slice: RequirementSlice): Record<string, unknown> {
  return {
    requirementRefs: slice.requirementRefs,
    requirementHash: slice.contentHash,
    note: "完整需求切片已在该子 agent 首次派发提供；本轮只按 ID/hash 与 issues 修复，需要原文时使用受控文档读取能力。",
  }
}
