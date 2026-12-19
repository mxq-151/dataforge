import type { SqlValidateIssueVO, SqlValidateSuggestionVO } from "../../core/gateway/client"

export function ok(data: unknown) {
  return { ok: true as const, data }
}

function compactText(value: string, max = 600): string {
  const trimmed = value.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed
}

function compactValue(value: unknown): unknown {
  if (typeof value === "string") return compactText(value, 300)
  if (value === null || typeof value !== "object") return value
  try {
    const text = JSON.stringify(value)
    if (!text) return value
    return text.length > 500 ? `${text.slice(0, 500)}…` : value
  } catch {
    return String(value)
  }
}

function presentSuggestion(suggestion: SqlValidateSuggestionVO): Record<string, unknown> {
  return {
    ...(suggestion.type ? { type: suggestion.type } : {}),
    ...(suggestion.action ? { action: suggestion.action } : {}),
    ...(suggestion.confidence ? { confidence: suggestion.confidence } : {}),
    ...(suggestion.explanation ? { explanation: compactText(suggestion.explanation, 500) } : {}),
    ...(suggestion.patch ? { patch: suggestion.patch } : {}),
  }
}

/** 校验问题压缩为模型可据此修复的紧凑结构（保留补丁与关键证据）。 */
export function presentValidationIssue(issue: SqlValidateIssueVO): Record<string, unknown> {
  return {
    ...(issue.issueId ? { issueId: issue.issueId } : {}),
    ...(issue.code ? { code: issue.code } : {}),
    ...(issue.severity ? { severity: issue.severity } : {}),
    ...(issue.blocking !== undefined ? { blocking: issue.blocking } : {}),
    ...(issue.category ? { category: issue.category } : {}),
    ...(issue.targetRef ? { targetRef: issue.targetRef } : {}),
    ...(issue.location ? { location: issue.location } : {}),
    ...(issue.message ? { message: compactText(issue.message) } : {}),
    ...(issue.expected !== undefined ? { expected: compactValue(issue.expected) } : {}),
    ...(issue.actual !== undefined ? { actual: compactValue(issue.actual) } : {}),
    ...(issue.evidenceRefs?.length ? { evidenceRefs: issue.evidenceRefs.slice(0, 20) } : {}),
    ...(issue.suggestion ? { suggestion: presentSuggestion(issue.suggestion) } : {}),
  }
}

export function presentValidationIssues(issues: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(issues)) return []
  return issues
    .filter((item): item is SqlValidateIssueVO => Boolean(item) && typeof item === "object")
    .slice(0, 20)
    .map(presentValidationIssue)
}
