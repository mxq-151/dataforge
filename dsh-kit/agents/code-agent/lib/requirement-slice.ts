/**
 * 按本轮计划为编码子 agent 生成需求切片。
 *
 * 切片只在该 target 首次派发时全量注入；后续派发传 requirementRefs/hash，
 * 避免父 agent 已读过的完整口径在每轮重复占用上下文。解析使用浏览器安全的
 * Markdown 原语，不依赖 Node API；调用方负责提供文档正文。
 */
import {
  parseRequirementDocument,
  type EntryRow,
  type RequirementKind,
} from "../../../../theia-ext/src/common/requirement-document"

export interface RequirementSlice {
  requirementRefs: string[]
  contentHash: string
  metrics: Array<Record<string, string>>
  cleaningRules: Array<Record<string, string>>
  qualityRules: Array<Record<string, string>>
  designMappings: Array<Record<string, string>>
  openQuestions: Array<Record<string, string>>
  assumptions: string[]
}

function recordFromEntry(entry: EntryRow): Record<string, string> {
  const record: Record<string, string> = { ...entry.fields, ...entry.extraFields, code: entry.code }
  if (record.sourceTable && !record.source) record.source = record.sourceTable
  if (record.targetTable && !record.table) record.table = record.targetTable
  if (record.fieldMapping && !record.mapping) record.mapping = record.fieldMapping
  const rawMapping = entry.row.header
    .map((header, index) => /字段映射|映射关系|来源映射|映射/.test(header)
      ? (entry.row.cells[index]?.value ?? "")
      : "")
    .find(Boolean)
  if (rawMapping && !record.mapping) record.mapping = rawMapping
  if (record.caliber && !record.expression && entry.kind === "metric") record.expression = record.caliber
  if (!record.table && /^(?:dwd|dws|ods|ads)_/i.test(entry.code)) record.table = entry.code
  if (!record.code && entry.kind === "design") record.code = record.table ?? record.targetTable ?? ""
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== ""))
}

function recordsFromKind(
  entries: EntryRow[],
  kind: RequirementKind,
): Array<Record<string, string>> {
  return entries
    .filter(entry => entry.kind === kind && (entry.code || (kind === "design" && entry.fields.table)))
    .map(recordFromEntry)
}

function refsOf(plan: Record<string, unknown> | undefined, facts: Record<string, unknown>): Set<string> {
  const raw = [
    ...(Array.isArray(plan?.requirementIds) ? plan!.requirementIds : []),
    ...(Array.isArray(facts.requirementIds) ? facts.requirementIds : []),
    ...(Array.isArray(plan?.metrics) ? plan!.metrics : []),
    ...(Array.isArray(facts.metricCodes) ? facts.metricCodes : []),
  ]
  return new Set(raw.filter((item): item is string => typeof item === "string").map((item) => item.toUpperCase()))
}

function selected<T extends Record<string, string>>(
  records: T[],
  refs: Set<string>,
  plannedTables: Set<string>,
  type: "metric" | "rule" | "design",
): T[] {
  return records.filter((record) => {
    if (type === "metric") return refs.has(record.code.toUpperCase())
    if (type === "rule") {
      const landing = `${record.landing ?? ""} ${record.target ?? ""} ${record.source ?? ""}`
      if (refs.has(record.code.toUpperCase())) return true
      if (plannedTables.size === 0) return true
      return [...plannedTables].some((table) => landing.toLowerCase().includes(table.toLowerCase()))
    }
    const table = record.table ?? record.name ?? record.code
    return refs.has(record.code.toUpperCase()) ||
      plannedTables.size === 0 ||
      [...plannedTables].some((planned) => table.includes(planned) || planned.includes(table))
  })
}

export function buildRequirementSlice(input: {
  document: string
  docHash: string
  plan?: Record<string, unknown>
  facts: Record<string, unknown>
}): RequirementSlice {
  const refs = refsOf(input.plan, input.facts)
  const plannedTables = new Set(
    [
      ...(Array.isArray(input.plan?.tables) ? input.plan!.tables : []),
      ...(Array.isArray(input.facts.expectedTables) ? input.facts.expectedTables : []),
    ].filter((item): item is string => typeof item === "string"),
  )
  const model = parseRequirementDocument(input.document)
  const metrics = selected(recordsFromKind(model.entries, "metric"), refs, plannedTables, "metric")
  const cleaningRules = selected(recordsFromKind(model.entries, "cleaning"), refs, plannedTables, "rule")
  const qualityRules = selected(recordsFromKind(model.entries, "quality"), refs, plannedTables, "rule")
  const designMappings = selected(recordsFromKind(model.entries, "design"), refs, plannedTables, "design")
  const questionRows = model.parsed.chaptersByNo.get(1)?.tables.flatMap(table => table.rows) ?? []
  const openQuestions = questionRows
    .map(row => {
      const header = row.header
      const codeIndex = header.findIndex(cell => /问题编号|编号|Q编号/.test(cell))
      const code = codeIndex >= 0 ? (row.cells[codeIndex]?.value ?? "") : ""
      if (!/^Q\d+$/i.test(code)) return null
      const record: Record<string, string> = { code }
      header.forEach((label, index) => {
        const value = row.cells[index]?.value ?? ""
        if (label && value) record[label] = value
      })
      return { ...record, status: record.status ?? "open" }
    })
    .filter((record): record is Record<string, string> => record !== null)
  const assumptions = [
    ...new Set(
      [input.document.match(/^.*(?:默认假设|待确认\s*Q\d+).*$/gm) ?? []]
        .flat()
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 40),
    ),
  ]
  const requirementRefs = [
    ...metrics.map((item) => item.code),
    ...cleaningRules.map((item) => item.code),
    ...qualityRules.map((item) => item.code),
    ...designMappings.map((item) => item.code),
  ]
  return {
    requirementRefs: [...new Set(requirementRefs)],
    contentHash: input.docHash,
    metrics,
    cleaningRules,
    qualityRules,
    designMappings,
    openQuestions,
    assumptions,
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
