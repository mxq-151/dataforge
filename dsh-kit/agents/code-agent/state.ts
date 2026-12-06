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
import { isAllowedPlanPath, isPlanArtifactPath, jobEnginesOf } from "./lib/code-structure"
import { isProcessingMode, processingModeFileIssues, type ProcessingMode } from "./lib/processing-mode"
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
      ? raw!.requiredFiles.map(String).filter((file) => isAllowedPlanPath(file))
      : pathsOf(facts.files).filter((file) => isAllowedPlanPath(file)),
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

/** 缺失文件属于哪个所有者：作业/计划报告 → app-design，SQL → coding。 */
function missingFileOwner(missingFiles: string[], result: ParsedToolResult, facts: Record<string, unknown>): string {
  if (missingFiles.some((file) => /^plans\//.test(file) || /^(python|spark-app|flink-app)\//.test(file))) {
    return "app-design"
  }
  if (missingFiles.some((file) => file.startsWith("sqls/"))) return "coding"
  return ownerStage(result, facts)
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
  const issues = Array.isArray(result.issues) ? result.issues as Array<Record<string, unknown>> : []
  // 覆盖缺口是“还没检查”还是“文件确实缺失”：后者直接回退所有者阶段，避免 review 空转。
  const missingEvidence = result.code === "E_PLAN_REPORT_MISSING" ||
    result.code === "E_FILE_MISSING" ||
    issues.some((issue) => issue.code === "E_FILE_MISSING" || issue.code === "E_PLAN_REPORT_MISSING")
  if (!aggregate.complete || missingFiles.length > 0) {
    facts.reviewReceipts = receipts
    facts.reviewAggregated = false
    if (missingFiles.length > 0) {
      facts.lastReviewIssues = [{
        code: "E_REVIEW_SCOPE_INCOMPLETE",
        severity: "error",
        message: `审查未覆盖全部计划文件：${missingFiles.join("、")}`,
        missingFiles,
        ownerStage: missingEvidence && missingFiles.length > 0 ? missingFileOwner(missingFiles, result, facts) : ownerStage(result, facts),
      }]
    }
    if (!missingEvidence) return "review"
  }
  facts.reviewReceipts = receipts
  const budgets = budgetsOf(facts)
  const budget = budgets["code.aggregate"]
  if (aggregate.passed && missingFiles.length === 0) {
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
  const target = missingEvidence && missingFiles.length > 0
    ? missingFileOwner(missingFiles, result, facts)
    : aggregate.ownerStage ?? ownerStage(result, facts)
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
}): { plan: ReviewPlan; receipts: ReviewReceipt[]; checkedHashes: Record<string, string>; pending: string[] } {
  const { tool, result, callInput, facts, context, plan, scope } = input
  const requested = pathsOf((callInput as { files?: unknown } | undefined)?.files)
  const checkedHashes: Record<string, string> = {}
  for (const file of requested) {
    const normalized = file.replace(/^\.\//, "")
    // "missing" 是 allowMissing 的占位指纹，不能算“已检查覆盖”。
    if (scope?.fileHashes[normalized] && scope.fileHashes[normalized] !== "missing") {
      checkedHashes[normalized] = scope.fileHashes[normalized]
    }
  }
  if (tool === "code-plan-validate") {
    const planPath = String((callInput as { planPath?: unknown } | undefined)?.planPath ?? result.planPath ?? "plans/plan-report.json")
    if (context.workspace) {
      const hash = hashFile(`${context.workspace.replace(/\/$/, "")}/${planPath}`)
      if (hash) checkedHashes[planPath] = hash
    }
  }
  // 未变更文件复用上一轮通过回执：只检查变化文件，覆盖范围仍然完整。
  const priorReceipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  for (const prior of priorReceipts) {
    if (prior.check !== tool || prior.verdict !== "passed" || (prior.issues?.length ?? 0) > 0) continue
    for (const [path, hash] of Object.entries(prior.checkedHashes ?? {})) {
      const current = scope?.fileHashes[path]
      if (current && current !== "missing" && current === hash) checkedHashes[path] = hash
    }
  }
  const receipt = receiptFromResult({
    check: tool,
    generation: plan.reviewGeneration,
    scopeHash: scope?.scopeHash ?? plan.scopeHash,
    result: { ...result, checkedHashes },
  })
  const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  const nextReceipts = [...receipts.filter((item) => !(item.check === tool && item.generation === plan.reviewGeneration)), receipt]
  // pending 要按“所有当前代回执”的并集算，不能只看本次工具，否则 code-plan-validate 会把已检查文件重新标成待检。
  const covered = new Set<string>()
  for (const item of nextReceipts) {
    if (item.generation !== receipt.generation || item.scopeHash !== receipt.scopeHash) continue
    if (item.verdict !== "passed") continue
    for (const path of Object.keys(item.checkedHashes ?? {})) covered.add(path)
  }
  return {
    plan: scope ? { ...plan, scopeHash: scope.scopeHash } : plan,
    receipts: nextReceipts,
    checkedHashes,
    pending: plan.requiredFiles.map((file) => file.replace(/^\.\//, "")).filter((file) => !covered.has(file)),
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
    "app-design": "调用 code-dispatch({agentId:'job-developer', instruction}) 实现 Spark/Flink/Python 作业，并用 code-plan-report 生成 PlanReport。",
    review: "对 reviewPlan.requiredFiles 全覆盖执行 code-check；计划要求时再执行 code-plan-validate。少查文件、事后改代码或旧 generation 回执均不能放行。",
    finalize: "当前 docHash 与全部 requiredFiles 重算一致、必需回执齐全且聚合通过后，调用 code-finalize。",
  },
  allowed: {
    intake: ["code-load-doc"],
    planning: ["code-stack", "code-context", "code-plan"],
    coding: ["code-dispatch"],
    "app-design": ["code-dispatch"],
    review: ["code-check", "code-plan-validate"],
    finalize: ["code-finalize"],
    blocked: [],
  },
  observe: {
    "code-stack": (result) => ({
      processingMode: result.processingMode,
      processingModeSource: result.source,
      workloadType: result.workloadType,
      workloadSource: result.workloadSource,
      workloadInference: result.workloadInference,
      clusterStack: result.capabilities,
      clusterName: result.clusterName,
      stackReasons: result.reasons,
      stackWarnings: result.warnings,
    }),
    "code-context": (result) => ({
      publishedTables: Array.isArray(result.tables)
        ? (result.tables as Array<Record<string, unknown>>)
            .map((table) => String(table.name ?? ""))
            .filter(Boolean)
        : [],
    }),
    "code-load-doc": (result) => ({
      docPath: result.docPath,
      docHash: result.docHash,
      domain: result.domain,
      metricCodes: Array.isArray(result.metricCodes) ? result.metricCodes : [],
      deletedMetricCodes: Array.isArray(result.deletedMetricCodes) ? result.deletedMetricCodes : [],
      adjustedMetricCodes: Array.isArray(result.adjustedMetricCodes) ? result.adjustedMetricCodes : [],
      metricChanges: result.metricChanges,
      incremental: result.incremental === true,
      previousDocHash: result.previousDocHash,
      workloadInference: result.workloadInference,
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
        ...(typeof result.processingMode === "string" ? { processingMode: result.processingMode } : {}),
        jobEngines: jobEnginesOf(files),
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
      // 计划里不可写的路径（如 python/ 根目录、sqls/dim）永远无法由 code-write 产出，
      // 继续留在 requiredFiles 会让 review 无法收敛；发现即剔除并留痕。
      const rawPlanned = (facts.reviewPlan as { requiredFiles?: unknown } | undefined)?.requiredFiles
      const invalidPlannedFiles = (Array.isArray(rawPlanned) ? rawPlanned.map(String) : plan.requiredFiles).filter(
        (file) => !isAllowedPlanPath(file),
      )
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
      // 上一轮已通过且 hash 未变化的文件不再要求重复检查。
      const covered = new Set<string>()
      const priorReceipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
      for (const receipt of priorReceipts) {
        if (receipt.verdict !== "passed" || (receipt.issues?.length ?? 0) > 0) continue
        for (const [path, hash] of Object.entries(receipt.checkedHashes ?? {})) {
          if (scope?.fileHashes[path] && scope.fileHashes[path] !== "missing" && scope.fileHashes[path] === hash) {
            covered.add(path)
          }
        }
      }
      const reviewPendingFiles = requiredFiles.filter((file) => !covered.has(file))
      return {
        ...(agentId === "job-developer" ? { jobStarted: true } : {}),
        ...(agentId === "sql-developer" ? { sqlFiles: entries } : {}),
        ...(agentId === "job-developer" ? { jobFiles: entries } : {}),
        ...(invalidPlannedFiles.length > 0 ? { invalidPlannedFiles } : {}),
        jobEngines: jobEnginesOf(paths),
        reviewPendingFiles,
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
        reviewPendingFiles: recorded.pending,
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
        reviewPendingFiles: recorded.pending,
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
  finalizeGuard: (input, facts, _context) => {
    const problems: string[] = []
    const args = (input ?? {}) as Record<string, unknown>
    const plan = reviewPlanOf(facts)
    const noWork = plan.requiredFiles.length === 0 && Boolean(plan.noWorkBasis)
    if (typeof args.docPath !== "string" || args.docPath !== facts.docPath) {
      problems.push("docPath:finalize-mismatch")
    }
    if (typeof args.docHash !== "string" || args.docHash !== facts.docHash) {
      problems.push("docHash:finalize-mismatch")
    }
    if (!noWork && args.written === false) problems.push("written:false")
    const check = (args.check ?? facts.lastCheck) as { ok?: unknown } | undefined
    if (!check || check.ok !== true) problems.push("check:not-passed")
    const lastCheck = facts.lastCheck as { ok?: unknown } | undefined
    if (lastCheck && lastCheck.ok !== true) problems.push("lastCheck:not-passed")

    const planned = facts.plan as { tables?: unknown; metrics?: unknown; steps?: unknown } | undefined
    const inputPlan = (args.plan ?? planned) as { tables?: unknown; metrics?: unknown; steps?: unknown } | undefined
    if (!planned || !inputPlan) {
      problems.push("plan:missing")
    } else {
      const same = (left: unknown, right: unknown): boolean =>
        JSON.stringify(left ?? []) === JSON.stringify(right ?? [])
      if (!same(planned.tables, inputPlan.tables)) problems.push("plan:tables-mismatch")
      if (!same(planned.metrics, inputPlan.metrics)) problems.push("plan:metrics-mismatch")
      if (!same(planned.steps, inputPlan.steps)) problems.push("plan:steps-mismatch")
    }

    if (!noWork) {
      const declaredList = [...fileEntries(facts.files), ...fileEntries(facts.sqlFiles), ...fileEntries(facts.jobFiles)]
      const declared = new Map<string, { path: string; hash?: unknown; bytes?: unknown }>()
      for (const file of declaredList) {
        declared.set(file.path.replace(/^\.\//, ""), file)
      }
      const provided = fileEntries(args.files)
      // files 省略时用 facts 已登记文件自动填充；模型不需要重复抄 hash。
      const actual = (provided.length > 0 ? provided : declaredList).map((file) => ({
        ...file,
        path: file.path.replace(/^\.\//, ""),
      }))
      const actualPaths = new Set(actual.map((file) => file.path))
      for (const required of plan.requiredFiles) {
        const path = required.replace(/^\.\//, "")
        // plans/*.json 由 code-plan-report 生成、由 code-plan-validate 回执覆盖，不要求出现在 finalize files。
        if (isPlanArtifactPath(path)) continue
        if (!actualPaths.has(path)) problems.push(`files:missing:${path}`)
      }
      for (const file of actual) {
        if (isPlanArtifactPath(file.path)) continue
        const fact = declared.get(file.path)
        if (!fact) {
          problems.push(`files:undeclared:${file.path}`)
          continue
        }
        if (typeof fact.hash === "string" && typeof file.hash === "string" && fact.hash !== file.hash) {
          problems.push(`files:hash-mismatch:${file.path}`)
        }
      }
    }
    return problems
  },
  reviewGates: ["code.aggregate"],
  invalidates: {
    "code-dispatch": () => ["lastCheck", "lastPlanCheck", "reviewAggregated", "scopeHash"],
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
