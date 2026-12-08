/**
 * code-agent 聚合审查（设计 §8.3）。
 *
 * 每个检查只写当前 reviewGeneration + scopeHash 的回执；必需检查齐全后
 * 由纯函数聚合唯一结论，单项通过不得提前 finalize。
 */

export type CheckName = "code-check" | "code-plan-validate"

export interface ReviewReceipt {
  check: CheckName | string
  generation: number
  scopeHash: string
  status: "completed" | "failed"
  verdict?: "passed" | "failed" | "partial"
  unavailable?: boolean
  issues: Array<Record<string, unknown>>
  checkedHashes?: Record<string, string>
  completedAt: string
  ownerStage?: "coding" | "app-design" | "intake"
}

export interface ReviewPlan {
  reviewGeneration: number
  scopeHash: string
  requiredChecks: string[]
  planReportRequired: boolean
  noWorkBasis: "no-pending-requirements + current-valid-evidence" | null
  requiredFiles: string[]
  ownerByIssueCode: Record<string, "coding" | "app-design" | "intake">
}

export interface AggregateResult {
  passed: boolean
  complete: boolean
  issues: Array<Record<string, unknown>>
  ownerStage: "coding" | "app-design" | "intake" | null
  missingChecks: string[]
  staleReceipts: string[]
  verdictHash: string
}

export function aggregateCodeReview(plan: ReviewPlan, receipts: ReviewReceipt[], currentScopeHash = plan.scopeHash): AggregateResult {
  const current = receipts.filter(
    (receipt) => receipt.generation === plan.reviewGeneration && receipt.scopeHash === currentScopeHash,
  )
  const byCheck = new Map<string, ReviewReceipt>()
  for (const receipt of current) byCheck.set(receipt.check, receipt)
  const missingChecks = plan.requiredChecks.filter((check) => !byCheck.has(check))
  const staleReceipts = receipts
    .filter((receipt) => receipt.generation !== plan.reviewGeneration || receipt.scopeHash !== currentScopeHash)
    .map((receipt) => receipt.check)
  if (missingChecks.length > 0) {
    return {
      passed: false,
      complete: false,
      issues: [],
      ownerStage: null,
      missingChecks,
      staleReceipts,
      verdictHash: currentScopeHash,
    }
  }
  const issues = current.flatMap((receipt) => receipt.issues ?? [])
  const failed = current.some((receipt) => receipt.verdict === "failed" || receipt.verdict === "partial" || receipt.unavailable === true || receipt.status === "failed") || issues.some((issue) => issue.severity === "error")
  if (!failed) {
    return { passed: true, complete: true, issues: [], ownerStage: null, missingChecks: [], staleReceipts, verdictHash: currentScopeHash }
  }
  let ownerStage: AggregateResult["ownerStage"] = null
  for (const issue of issues) {
    const code = String(issue.code ?? "")
    const mapped = plan.ownerByIssueCode[code]
    if (mapped) {
      ownerStage = mapped
      break
    }
    if (issue.ownerStage === "coding" || issue.ownerStage === "app-design" || issue.ownerStage === "intake") {
      ownerStage = issue.ownerStage
      break
    }
  }
  ownerStage ??= plan.planReportRequired ? "app-design" : "coding"
  return { passed: false, complete: true, issues, ownerStage, missingChecks: [], staleReceipts, verdictHash: currentScopeHash }
}

export function receiptFromResult(input: {
  check: string
  generation: number
  scopeHash: string
  result: Record<string, unknown>
  executed?: boolean
  completedAt?: string
}): ReviewReceipt {
  const issues = Array.isArray(input.result.issues)
    ? (input.result.issues as Array<Record<string, unknown>>)
    : []
  // unavailable 只是未执行，不得作为“检查通过”计入聚合；warning 本身不是 error。
  const unavailable = input.result.verificationStatus === "unavailable" ||
    issues.some((issue) => issue.status === "unavailable" && issue.severity === "error")
  const explicitPassed = input.result.passed
  const ok = input.result.ok !== false
  return {
    check: input.check,
    generation: input.generation,
    scopeHash: input.scopeHash,
    status: input.executed === false ? "failed" : "completed",
    verdict: input.executed === false
      ? "failed"
      : unavailable ? "partial" : explicitPassed === true || ok ? "passed" : "failed",
    unavailable,
    issues,
    checkedHashes: input.result.checkedHashes as Record<string, string> | undefined,
    completedAt: input.completedAt ?? new Date().toISOString(),
    ownerStage:
      input.check === "code-plan-validate" || String(input.result.code ?? "").startsWith("E_PLAN_REPORT")
        ? "app-design"
        : undefined,
  }
}

export function emptyReviewPlan(overrides: Partial<ReviewPlan> = {}): ReviewPlan {
  return {
    reviewGeneration: 0,
    scopeHash: "",
    requiredChecks: ["code-check"],
    planReportRequired: false,
    noWorkBasis: null,
    requiredFiles: [],
    ownerByIssueCode: {
      E_PLAN_REPORT_MISSING: "app-design",
      E_PLAN_REPORT_INVALID: "app-design",
      E_PLAN_ANALYSIS: "app-design",
      E_PYTHON_SYNTAX: "app-design",
      E_JVM_COMPILE: "app-design",
      E_HARNESS: "app-design",
      E_HARNESS_EXIT: "app-design",
      E_HARNESS_TIMEOUT: "app-design",
      E_DOC_REQUIREMENT_MISSING: "intake",
    },
    ...overrides,
  }
}

export function nextGeneration(plan: ReviewPlan, scopeHash: string): ReviewPlan {
  return { ...plan, reviewGeneration: plan.reviewGeneration + 1, scopeHash }
}
