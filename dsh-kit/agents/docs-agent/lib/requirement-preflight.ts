/**
 * docs 定稿/提交共用的需求记录预检与完整词表摘要。
 *
 * 第一批仍从当前 Markdown 确定性构造条目；第二批会把输入替换为版本化
 * JSON 需求模型，但“finalize 与 submit 共用同一门禁”的边界保持不变。
 */
import {
  preflightRequirementDocumentItems,
  type ParsedRequirementDocumentItems,
} from "../../../../theia-ext/src/common/requirement-submission/requirement-document-records"
import type { RequirementMappingIssue } from "../../../../theia-ext/src/common/requirement-submission/requirement-record-items"
import { mapRequirementModelRecords } from "../../../../theia-ext/src/common/requirement-submission/requirement-model-records"
import type { RequirementModel } from "../../../../theia-ext/src/common/requirement-model"


export interface RequirementSummaryItem {
  code: string
  unit?: string
  refresh?: string
  grain?: string
  action?: string
  targetLevel?: string
  type?: string
}

export interface RequirementSummary {
  metrics: RequirementSummaryItem[]
  cleaningRules: RequirementSummaryItem[]
  qaRules: RequirementSummaryItem[]
}

export interface RequirementPreflightResult {
  ok: boolean
  issues: RequirementMappingIssue[]
  parsed?: ParsedRequirementDocumentItems
  summary: RequirementSummary
  message?: string
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

function summaryOf(parsed: ParsedRequirementDocumentItems): RequirementSummary {
  const metrics = parsed.indicators.map((item) => {
    const row = record(item)
    const timeBinding = record(row.timeBinding)
    return {
      code: String(row.code ?? row.docRef ?? ""),
      ...(text(row.unit) ? { unit: text(row.unit) } : {}),
      ...(text(row.refresh) ? { refresh: text(row.refresh) } : {}),
      ...(text(row.grain ?? timeBinding.grain) ? { grain: text(row.grain ?? timeBinding.grain) } : {}),
    }
  }).filter((item) => item.code)

  const cleaningRules = parsed.cleaningRules.map((item) => {
    const row = record(item)
    const target = record(row.target)
    return {
      code: String(row.ruleCode ?? row.code ?? row.docRef ?? ""),
      ...(text(row.action) ? { action: text(row.action) } : {}),
      ...(text(row.targetLevel ?? target.level) ? { targetLevel: text(row.targetLevel ?? target.level) } : {}),
    }
  }).filter((item) => item.code)

  const qaRules = parsed.qualityRules.map((item) => {
    const row = record(item)
    return {
      code: String(row.code ?? row.ruleCode ?? row.docRef ?? ""),
      ...(text(row.ruleType ?? row.type) ? { type: text(row.ruleType ?? row.type) } : {}),
    }
  }).filter((item) => item.code)

  return { metrics, cleaningRules, qaRules }
}

export function preflightRequirementModel(model: RequirementModel): RequirementPreflightResult {
  const parsed = mapRequirementModelRecords(model) as ParsedRequirementDocumentItems
  const summary = summaryOf(parsed)
  if (parsed.issues.length > 0) {
    return {
      ok: false,
      parsed,
      issues: parsed.issues,
      summary,
      message: `${parsed.issues.slice(0, 6).map((issue) => issue.message).join("；")} 尚未保存或上线`,
    }
  }
  return { ok: true, parsed, issues: [], summary }
}

/** 仅用于显式 rebuild 预览/旧解析器测试；生产定稿必须传模型。 */
export function preflightRequirementDocument(document: string): RequirementPreflightResult {
  const result = preflightRequirementDocumentItems(document)
  const summary = summaryOf(result.parsed)
  if (!result.ok) {
    return {
      ok: false,
      parsed: result.parsed,
      issues: result.issues,
      summary,
      ...(result.message ? { message: result.message } : {}),
    }
  }
  return { ok: true, parsed: result.parsed, issues: [], summary }
}

function normalizeCode(value: unknown): string {
  return String(value ?? "").trim().replace(/^`|`$/g, "").toUpperCase()
}

/**
 * 模型 finalize 摘要只能是“当前文档全集”的声明，不能用来缩小词表校验范围。
 * 仅核对编码集合与数量；实际枚举值一律使用从文档构造的 summary。
 */
export function checkRequirementSummaryCompleteness(input: {
  declared: unknown
  actual: RequirementSummary
  documentCodes: {
    metricCodes: string[]
    cleaningRuleCodes: string[]
    qaRuleCodes: string[]
  }
}): string[] {
  const problems: string[] = []
  const groups = [
    ["metrics", "metricCodes", "指标"],
    ["cleaningRules", "cleaningRuleCodes", "清洗规则"],
    ["qaRules", "qaRuleCodes", "质检规则"],
  ] as const

  for (const [key, documentKey, label] of groups) {
    const declared = record(input.declared)[key]
    const expected = [...new Set(input.documentCodes[documentKey].map(normalizeCode).filter(Boolean))]
    const reconstructed = new Set(input.actual[key].map((item) => normalizeCode(item.code)).filter(Boolean))
    if (reconstructed.size !== expected.length || [...expected].some((code) => !reconstructed.has(code))) {
      problems.push(`${key}:reconstruction-mismatch（文档编码与可提交条目不一致，请修复解析/映射）`)
    }
    if (!Array.isArray(declared)) {
      problems.push(`${key}:missing（必须提交当前文档全部 ${expected.length} 条${label}摘要）`)
      continue
    }
    const declaredCodes = declared.map((item) => normalizeCode(record(item).code))
    const nonEmpty = declaredCodes.filter(Boolean)
    if (declaredCodes.some((code) => !code)) problems.push(`${key}:entry-code-missing`)
    if (declared.length !== expected.length || nonEmpty.length !== expected.length) {
      problems.push(`${key}:count-mismatch（提交 ${declared.length} 条，当前文档 ${expected.length} 条）`)
    }
    const declaredSet = new Set(nonEmpty)
    const expectedSet = new Set(expected)
    const missing = expected.filter((code) => !declaredSet.has(code))
    const extra = [...declaredSet].filter((code) => !expectedSet.has(code))
    const duplicates = [...new Set(nonEmpty.filter((code, index) => nonEmpty.indexOf(code) !== index))]
    if (missing.length) problems.push(`${key}:missing-codes:${missing.join(",")}`)
    if (extra.length) problems.push(`${key}:unknown-codes:${extra.join(",")}`)
    if (duplicates.length) problems.push(`${key}:duplicate-codes:${duplicates.join(",")}`)
  }
  return [...new Set(problems)]
}

export function requirementMappingIssuesForTool(issues: RequirementMappingIssue[]): Array<Record<string, unknown>> {
  return issues.map((issue) => ({
    code: issue.code,
    severity: "error",
    itemType: issue.itemType,
    itemRef: issue.itemRef,
    field: issue.itemType,
    message: issue.message,
    repair: "按提示补齐稳定资产/提议 ID 或合法结构化字段后重新定稿；不得复用其他条目的 ID。",
  }))
}
