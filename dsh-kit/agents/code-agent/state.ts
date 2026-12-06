/**
 * code-agent 编排器的状态机（阶段表唯一事实源）。
 *
 * intake → planning → coding → app-design → review → finalize。
 * reviewPlan/scopeHash/reviewReceipts 只由代码根据当前工作区文件生成或核验；
 * 模型自报的 planReportRequired/noWorkBasis/hash 不能摘除检查或放行 finalize。
 */
import type { GuardConfig, ParsedToolResult, ObserveContext, StageReadyContext } from "../../shared/tools/state-guard"
import {
  aggregateCodeReview,
  receiptFromResult,
  type ReviewPlan,
  type ReviewReceipt,
} from "./lib/review-gate"
import {
  deriveImplementationStatus,
  parseDocLedger,
  pendingRequirementCount,
  workspaceScopeHash,
  type DocLedger,
} from "./lib/doc-ledger"
import { hashFile } from "./lib/doc-ledger"
import { readTextFile } from "../../shared/lib/util"
import {
  beginRepair,
  createReviewBudget,
  recordFailedReview,
  type ReviewBudget,
} from "../../shared/lib/review-budget"

function pathsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => {
      if (typeof item === "string") return item
      if (item && typeof item === "object") return String((item as { path?: unknown }).path ?? "")
      return ""
    })
    .filter(Boolean)
}

function fileEntries(value: unknown): Array<{ path: string; hash?: unknown; bytes?: unknown }> {
  if (!Array.isArray(value)) return []
  const out: Array<{ path: string; hash?: unknown; bytes?: unknown }> = []
  for (const item of value) {
    if (typeof item === "string") out.push({ path: item })
    else if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
      const file = item as { path: string; hash?: unknown; bytes?: unknown }
      out.push({ path: file.path, ...(file.hash !== undefined ? { hash: file.hash } : {}), ...(file.bytes !== undefined ? { bytes: file.bytes } : {}) })
    }
  }
  return out
}

function uniquePaths(...groups: string[][]): string[] {
  return [...new Set(groups.flat().map((file) => file.replace(/^\.\//, "")).filter(Boolean))].sort()
}

function reviewPlanOf(facts: Record<string, unknown>): ReviewPlan {
  const raw = facts.reviewPlan as Partial<ReviewPlan> | undefined
  return {
    reviewGeneration: Number(raw?.reviewGeneration ?? facts.reviewGeneration ?? 0),
    scopeHash: String(raw?.scopeHash ?? facts.scopeHash ?? facts.docHash ?? ""),
    requiredChecks: Array.isArray(raw?.requiredChecks) ? raw!.requiredChecks.map(String) : ["code-check"],
    planReportRequired: Boolean(raw?.planReportRequired),
    noWorkBasis: raw?.noWorkBasis === "no-pending-requirements + current-valid-evidence" ? raw.noWorkBasis : null,
    requiredFiles: Array.isArray(raw?.requiredFiles)
      ? raw!.requiredFiles.map(String)
      : pathsOf(facts.files),
    ownerByIssueCode: raw?.ownerByIssueCode ?? {
      E_PLAN_REPORT_MISSING: "app-design",
      E_PLAN_REPORT_INVALID: "app-design",
      E_HARNESS: "app-design",
      E_DOC_REQUIREMENT_MISSING: "intake",
    },
  }
}

function ledgerOf(facts: Record<string, unknown>, workspace?: string): DocLedger | undefined {
  if (!workspace || typeof facts.docPath !== "string" || typeof facts.docHash !== "string") return undefined
  try {
    const ledger = parseDocLedger(readTextFile(workspace, facts.docPath), String(facts.docHash))
    if (ledger.docHash !== facts.docHash) return undefined
    return ledger
  } catch {
    return undefined
  }
}

function planJobRequired(facts: Record<string, unknown>, files: string[], requested?: unknown): boolean {
  return facts.jobStarted === true ||
    requested === true ||
    files.some((file) => /^(?:spark-app|flink-app|python|plans)\//.test(file))
}

function currentScope(
  facts: Record<string, unknown>,
  context: StageReadyContext | ObserveContext,
  allowMissing: boolean,
): { scopeHash: string; fileHashes: Record<string, string> } | null {
  if (typeof facts.docHash !== "string" || !context.workspace) return null
  const plan = reviewPlanOf(facts)
  return workspaceScopeHash(facts.docHash, plan.requiredFiles, context.workspace, { allowMissing })
}

/** 回执必须覆盖计划中的全部文件；少查/漏查不能算聚合完整。 */
function missingRequiredFileCoverage(plan: ReviewPlan, receipts: ReviewReceipt[]): string[] {
  if (plan.requiredFiles.length === 0) return []
  const checked = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.generation !== plan.reviewGeneration || receipt.scopeHash !== plan.scopeHash) continue
    for (const file of Object.keys(receipt.checkedHashes ?? {})) checked.add(file.replace(/^\.\//, ""))
  }
  return plan.requiredFiles.map((file) => file.replace(/^\.\//, "")).filter((file) => !checked.has(file))
}

function evidenceOf(facts: Record<string, unknown>): {
  files: Array<{ path: string; hash: string }>
  checkPassed: boolean
  planPassed: boolean
} {
  const files: Array<{ path: string; hash: string }> = []
  const add = (value: unknown): void => {
    if (!value || typeof value !== "object") return
    const hashes = (value as { checkedHashes?: unknown }).checkedHashes
    if (hashes && typeof hashes === "object") {
      for (const [file, hash] of Object.entries(hashes as Record<string, unknown>)) {
        if (typeof hash === "string" && hash !== "missing") files.push({ path: file, hash })
      }
    }
  }
  add(facts.lastCheck)
  add(facts.lastPlanCheck)
  const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  for (const receipt of receipts) add(receipt)
  const checkPassed =
    (facts.lastCheck && typeof facts.lastCheck === "object" &&
      (facts.lastCheck as { ok?: unknown; passed?: unknown }).ok !== false &&
      (facts.lastCheck as { ok?: unknown; passed?: unknown }).passed !== false) ||
    receipts.some((receipt) => receipt.check === "code-check" && receipt.verdict === "passed")
  const planPassed =
    (facts.lastPlanCheck && typeof facts.lastPlanCheck === "object" &&
      (facts.lastPlanCheck as { ok?: unknown; passed?: unknown }).ok !== false) ||
    receipts.some((receipt) => receipt.check === "code-plan-validate" && receipt.verdict === "passed")
  return { files, checkPassed, planPassed }
}

function noWorkAllowed(facts: Record<string, unknown>, context: StageReadyContext): string[] {
  const plan = reviewPlanOf(facts)
  if (!plan.noWorkBasis) return ["noWorkBasis:unverified"]
  if (plan.requiredChecks.length !== 0) return ["noWorkBasis:invalid-scope"]
  if (!context.workspace || !context.sessionId || typeof facts.docHash !== "string") return ["noWorkBasis:workspace-required"]
  const ledger = ledgerOf(facts, context.workspace)
  // 缺章/空台账返回 null，绝不能被解释成“零待实现”。
  if (!ledger || pendingRequirementCount(ledger) === null) return ["noWorkBasis:ledger-incomplete"]
  const current = currentScope(facts, context, false)
  if (!current || current.scopeHash !== plan.scopeHash) return ["noWorkBasis:scope-stale"]
  const evidence = evidenceOf(facts)
  if (!evidence.checkPassed || evidence.files.length === 0) return ["noWorkBasis:evidence-missing"]
  const derived = deriveImplementationStatus(ledger, {
    workspace: context.workspace,
    files: evidence.files,
    checkPassed: evidence.checkPassed,
    planPassed: evidence.planPassed,
    currentDocHash: facts.docHash,
  })
  return pendingRequirementCount(derived) === 0 ? [] : ["noWorkBasis:pending-or-stale"]
}

function budgetsOf(facts: Record<string, unknown>): Record<string, ReviewBudget> {
  const raw = facts.reviewBudgets as Record<string, ReviewBudget> | undefined
  if (raw?.["code.aggregate"]) return raw
  const key = String(facts.budgetCycleKey ?? facts.objectiveKey ?? "code-cycle")
  return {
    ...raw,
    "code.aggregate": createReviewBudget({
      gate: "code.aggregate",
      budgetCycleKey: `cycle_${key}`,
      verdictScopeHash: String(facts.scopeHash ?? facts.docHash ?? ""),
    }),
  }
}

function ownerStage(result: ParsedToolResult, facts: Record<string, unknown>): "coding" | "app-design" | "intake" {
  const issues = Array.isArray(result.issues) ? result.issues as Array<Record<string, unknown>> : []
  const plan = reviewPlanOf(facts)
  for (const issue of issues) {
    const mapped = plan.ownerByIssueCode[String(issue.code ?? "")] ?? issue.ownerStage
    if (mapped === "coding" || mapped === "app-design" || mapped === "intake") return mapped
    if (String(issue.message ?? "").includes("sqls/")) return "coding"
    if (String(issue.message ?? "").includes("plans/") || String(issue.message ?? "").includes("PlanReport")) return "app-design"
  }
  return facts.jobStarted ? "app-design" : "coding"
}

function reviewTransition(result: ParsedToolResult, facts: Record<string, unknown>, tool: string): string {
  const plan = reviewPlanOf(facts)
  let receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  if (tool === "code-check" || tool === "code-plan-validate") {
    const receipt = receiptFromResult({ check: tool, generation: plan.reviewGeneration, scopeHash: plan.scopeHash, result })
    if (!receipts.some((item) => item.check === tool && item.generation === plan.reviewGeneration)) {
      receipts = [...receipts, receipt]
    }
  }
  const missingFiles = missingRequiredFileCoverage(plan, receipts)
  const aggregate = aggregateCodeReview(plan, receipts)
  if (!aggregate.complete || missingFiles.length > 0) {
    facts.reviewReceipts = receipts
    facts.reviewAggregated = false
    if (missingFiles.length > 0) {
      facts.lastReviewIssues = [{
        code: "E_REVIEW_SCOPE_INCOMPLETE",
        severity: "error",
        message: `审查未覆盖全部计划文件：${missingFiles.join("、")}`,
        missingFiles,
        ownerStage: "coding",
      }]
    }
    return "review"
  }
  facts.reviewReceipts = receipts
  const budgets = budgetsOf(facts)
  const budget = budgets["code.aggregate"]
  if (aggregate.passed) {
    facts.reviewAggregated = true
    facts.lastReviewIssues = []
    facts.scopeHash = aggregate.verdictHash
    return "finalize"
  }
  const failed = recordFailedReview(budget, aggregate.verdictHash)
  budgets["code.aggregate"] = failed
  facts.reviewBudgets = budgets
  facts.lastReviewIssues = aggregate.issues
  facts.reviewAggregated = false
  if (failed.repairsStarted >= failed.limit + failed.recoveryRetryUsed) return "blocked"
  const target = aggregate.ownerStage ?? ownerStage(result, facts)
  const started = beginRepair(failed, plan.reviewGeneration)
  budgets["code.aggregate"] = started
  facts.reviewBudgets = budgets
  facts.reviewGeneration = plan.reviewGeneration + 1
  facts.reviewPlan = { ...plan, reviewGeneration: plan.reviewGeneration + 1 }
  facts.reviewReceipts = []
  return target
}

function recordReceipt(input: {
  tool: string
  result: ParsedToolResult
  callInput: unknown
  facts: Record<string, unknown>
  context: ObserveContext
  plan: ReviewPlan
  scope: { scopeHash: string; fileHashes: Record<string, string> } | null
}): { plan: ReviewPlan; receipts: ReviewReceipt[]; checkedHashes: Record<string, string> } {
  const { tool, result, callInput, facts, context, plan, scope } = input
  const requested = pathsOf((callInput as { files?: unknown } | undefined)?.files)
  const checkedHashes: Record<string, string> = {}
  for (const file of requested) {
    const normalized = file.replace(/^\.\//, "")
    if (scope?.fileHashes[normalized]) checkedHashes[normalized] = scope.fileHashes[normalized]
  }
  if (tool === "code-plan-validate") {
    const planPath = String((callInput as { planPath?: unknown } | undefined)?.planPath ?? result.planPath ?? "plans/plan-report.json")
    if (context.workspace) {
      const hash = hashFile(`${context.workspace.replace(/\/$/, "")}/${planPath}`)
      if (hash) checkedHashes[planPath] = hash
    }
  }
  const receipt = receiptFromResult({
    check: tool,
    generation: plan.reviewGeneration,
    scopeHash: scope?.scopeHash ?? plan.scopeHash,
    result: { ...result, checkedHashes },
  })
  const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  return {
    plan: scope ? { ...plan, scopeHash: scope.scopeHash } : plan,
    receipts: [...receipts.filter((item) => !(item.check === tool && item.generation === plan.reviewGeneration)), receipt],
    checkedHashes,
  }
}

export const codeGuard: GuardConfig = {
  agentId: "code-agent",
  initial: "intake",
  finalStage: "finalize",
  finalizeTool: "code-finalize",
  labels: {
    intake: "读取需求文档并校验指纹",
    planning: "读取表字段并登记编码计划",
    coding: "数仓 SQL 开发（sql-developer）",
    "app-design": "作业程序开发（job-developer）",
    review: "编排器一致性闸门（code-check + 执行计划）",
    finalize: "提交最终结果",
    blocked: "闸门连续未通过，已阻断",
  },
  notes: {
    planning: "先 code-context 读取发布版资产，再 code-plan 登记计划（tables/metrics/steps/files）。计划 files 必须列出本轮全部代码/作业文件；job/harness 必需检查由实际文件形态决定。",
    coding: "调用 code-dispatch({agentId:'sql-developer', instruction}) 实现计划中的 SQL 脚本。",
    "app-design": "调用 code-dispatch({agentId:'job-developer', instruction}) 实现 Spark/Flink/Python 作业与 PlanReport harness。",
    review: "对 reviewPlan.requiredFiles 全覆盖执行 code-check；计划要求时再执行 code-plan-validate。少查文件、事后改代码或旧 generation 回执均不能放行。",
    finalize: "当前 docHash 与全部 requiredFiles 重算一致、必需回执齐全且聚合通过后，调用 code-finalize。",
  },
  allowed: {
    intake: ["code-load-doc"],
    planning: ["code-context", "code-plan"],
    coding: ["code-dispatch"],
    "app-design": ["code-dispatch"],
    review: ["code-check", "code-plan-validate"],
    finalize: ["code-finalize"],
    blocked: [],
  },
  observe: {
    "code-load-doc": (result) => ({
      docPath: result.docPath,
      docHash: result.docHash,
      domain: result.domain,
      metricCodes: Array.isArray(result.metricCodes) ? result.metricCodes : [],
      requirementLedger: result.ledger,
      requirementIds: result.requirementIds,
    }),
    "code-plan": (result, _input, facts, context) => {
      const files = pathsOf(result.files)
      const docHash = typeof result.docHash === "string" ? result.docHash : facts.docHash
      const planReportRequired = planJobRequired(facts, files, result.planReportRequired)
      const claimedNoWork = files.length === 0 && Boolean(result.noWorkBasis)
      const base: ReviewPlan = {
        reviewGeneration: 0,
        scopeHash: String(result.scopeHash ?? ""),
        requiredChecks: ["code-check", ...(planReportRequired ? ["code-plan-validate"] : [])],
        planReportRequired,
        noWorkBasis: claimedNoWork ? "no-pending-requirements + current-valid-evidence" : null,
        requiredFiles: files,
        ownerByIssueCode: {
          E_PLAN_REPORT_MISSING: "app-design",
          E_PLAN_REPORT_INVALID: "app-design",
          E_HARNESS: "app-design",
          E_DOC_REQUIREMENT_MISSING: "intake",
        },
      }
      const candidateFacts = { ...facts, docHash, reviewPlan: base }
      const verifiedNoWork = claimedNoWork && noWorkAllowed(candidateFacts, context).length === 0
      const reviewPlan: ReviewPlan = {
        ...base,
        requiredChecks: verifiedNoWork ? [] : base.requiredChecks,
        noWorkBasis: verifiedNoWork ? base.noWorkBasis : null,
      }
      return {
        plan: {
          tables: Array.isArray(result.tables) ? result.tables.map(String) : [],
          metrics: Array.isArray(result.metrics) ? result.metrics.map(String) : [],
          steps: result.steps,
          requirementIds: result.requirementIds,
          files,
          reviewPlan,
        },
        reviewPlan,
        scopeHash: reviewPlan.scopeHash,
        docHash,
        reviewReceipts: [],
        reviewAggregated: verifiedNoWork,
        noWorkClaim: claimedNoWork ? String(result.noWorkBasis) : undefined,
        ...(verifiedNoWork ? { noWorkBasis: reviewPlan.noWorkBasis } : { noWorkBasis: undefined }),
      }
    },
    "code-dispatch": (result, input, facts, context) => {
      const agentId = (input as { agentId?: string })?.agentId
      const entries = fileEntries(result.files)
      const previous = [
        ...fileEntries(facts.sqlFiles),
        ...fileEntries(facts.jobFiles),
        ...fileEntries(facts.files),
      ]
      const byPath = new Map<string, { path: string; hash?: unknown; bytes?: unknown }>()
      for (const file of [...previous, ...entries]) byPath.set(file.path.replace(/^\.\//, ""), file)
      const files = [...byPath.values()]
      const paths = files.map((file) => file.path)
      const plan = reviewPlanOf(facts)
      const requiredFiles = uniquePaths(plan.requiredFiles, paths)
      const planReportRequired = planJobRequired(facts, paths, plan.planReportRequired)
      const nextPlan: ReviewPlan = {
        ...plan,
        requiredFiles,
        planReportRequired,
        requiredChecks: plan.noWorkBasis && plan.requiredChecks.length === 0
          ? []
          : ["code-check", ...(planReportRequired ? ["code-plan-validate"] : [])],
      }
      const scope = workspaceScopeHash(String(facts.docHash ?? ""), requiredFiles, context.workspace ?? "", { allowMissing: true })
      if (scope) nextPlan.scopeHash = scope.scopeHash
      return {
        ...(agentId === "job-developer" ? { jobStarted: true } : {}),
        ...(agentId === "sql-developer" ? { sqlFiles: entries } : {}),
        ...(agentId === "job-developer" ? { jobFiles: entries } : {}),
        files,
        reviewPlan: nextPlan,
      }
    },
    "code-check": (result, callInput, facts, context) => {
      const plan = reviewPlanOf(facts)
      const scope = currentScope(facts, context, true)
      const recorded = recordReceipt({ tool: "code-check", result, callInput, facts, context, plan, scope })
      return {
        lastCheck: result,
        __check: "code-check",
        scopeHash: recorded.plan.scopeHash,
        reviewPlan: recorded.plan,
        reviewReceipts: recorded.receipts,
      }
    },
    "code-plan-validate": (result, callInput, facts, context) => {
      const plan = reviewPlanOf(facts)
      const scope = currentScope(facts, context, true)
      const recorded = recordReceipt({ tool: "code-plan-validate", result, callInput, facts, context, plan, scope })
      return {
        lastPlanIssues: Array.isArray(result.issues) ? result.issues : [],
        lastPlanCheck: result,
        __check: "code-plan-validate",
        scopeHash: recorded.plan.scopeHash,
        reviewPlan: recorded.plan,
        reviewReceipts: recorded.receipts,
      }
    },
  },
  advance: {
    "code-load-doc": "planning",
    "code-plan": (_input, _current, result, facts) => {
      const plan = facts.reviewPlan as ReviewPlan | undefined
      if (plan?.noWorkBasis && plan.requiredChecks.length === 0 && facts.reviewAggregated === true) return "finalize"
      return "coding"
    },
    "code-dispatch": (input, current, _result, _facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (current === "coding" && agentId === "sql-developer") return "app-design"
      if (current === "app-design" && agentId === "job-developer") return "review"
      return current
    },
    "code-check": (_input, current, result, facts) => {
      if (current !== "review") return current
      return reviewTransition(result, facts, "code-check")
    },
    "code-plan-validate": (_input, current, result, facts) => {
      if (current !== "review") return current
      return reviewTransition(result, facts, "code-plan-validate")
    },
  },
  finalizeStages: ["finalize"],
  blockedStages: ["blocked"],
  requireFacts: {
    planning: (facts) => typeof facts.docHash === "string" && facts.docHash.length > 0 ? true : ["docHash:missing"],
    review: (facts) => {
      const plan = reviewPlanOf(facts)
      if (!plan.scopeHash) return ["reviewPlan.scopeHash:missing"]
      if (plan.requiredFiles.some((file) => !file || pathIsAbsolute(file))) return ["reviewPlan.requiredFiles:invalid"]
      return true
    },
    finalize: (facts, context) => {
      const plan = reviewPlanOf(facts)
      if (!plan.scopeHash) return ["reviewPlan.scopeHash:missing"]
      if (plan.noWorkBasis || plan.requiredChecks.length === 0) return noWorkAllowed(facts, context)
      const scope = currentScope(facts, context, false)
      if (!scope) return ["scopeHash:unreadable"]
      if (scope.scopeHash !== plan.scopeHash) return ["scopeHash:stale"]
      const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
      const missingFiles = missingRequiredFileCoverage(plan, receipts)
      if (missingFiles.length > 0) return [`reviewReceipts:missing-files:${missingFiles.join(",")}`]
      const aggregate = aggregateCodeReview(plan, receipts, scope.scopeHash)
      if (!aggregate.complete) return [`reviewReceipts:missing:${aggregate.missingChecks.join(",")}`]
      if (!aggregate.passed || facts.reviewAggregated !== true) return ["reviewAggregated:not-passed"]
      return true
    },
  },
  finalizeHashFacts: ["docHash"],
  reviewGates: ["code.aggregate"],
  invalidates: {
    "code-dispatch": () => ["lastCheck", "lastPlanCheck", "reviewAggregated", "reviewReceipts", "scopeHash"],
    "code-plan": () => ["reviewReceipts", "reviewAggregated", "scopeHash", "noWorkBasis"],
  },
  recoverFinalize: (facts, missing, context) => {
    if (missing.some((key) => key.startsWith("noWorkBasis"))) {
      return { stage: "planning", clear: ["reviewPlan", "reviewReceipts", "reviewAggregated", "noWorkBasis", "scopeHash"] }
    }
    if (missing.some((key) => key.startsWith("scopeHash") || key.startsWith("reviewReceipts") || key.startsWith("reviewAggregated"))) {
      const plan = reviewPlanOf(facts)
      const scope = currentScope(facts, context, true)
      return {
        stage: "review",
        clear: ["lastCheck", "lastPlanCheck", "reviewAggregated", "scopeHash"],
        patch: {
          reviewPlan: scope ? { ...plan, scopeHash: scope.scopeHash } : plan,
          reviewReceipts: [],
          stale: true,
          staleReasons: ["finalize 前代码范围或审查回执已变化，必须重跑全部必需检查"],
        },
      }
    }
    return null
  },
  reviewBudget: {
    gates: ["code.aggregate"],
    cycleKey: (gate, facts, objectiveKey) => {
      const docPath = String(facts.docPath ?? facts.artifactPath ?? "")
      return objectiveKey ? `cycle_${objectiveKey}` : String(facts.budgetCycleKey ?? `cycle:${gate}:${docPath}`)
    },
    verdictScopeHash: (facts) => String(facts.scopeHash ?? facts.docHash ?? ""),
  },
  recoveryStage: (facts, knownStages) => {
    if (typeof facts.docHash !== "string" && knownStages.has("intake")) return "intake"
    return knownStages.has("review") ? "review" : null
  },
  dispatchTargets: {
    coding: ["sql-developer"],
    "app-design": ["job-developer"],
  },
}

function pathIsAbsolute(file: string): boolean {
  return file.startsWith("/") || /^[A-Za-z]:[\\/]/.test(file)
}
