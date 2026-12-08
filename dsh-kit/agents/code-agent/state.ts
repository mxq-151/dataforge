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
  requiredRequirements,
  readVerifiedDocLedger,
  workspaceScopeHash,
  type DocLedger,
} from "./lib/doc-ledger"
import { hashFile } from "./lib/doc-ledger"
import {
  coverageProblemStrings,
  normalizeRequirementCoverage,
  scanRequirementCoverage,
  type CoverageScanResult,
} from "./lib/requirement-coverage"
import { isAllowedPlanPath, JOB_ENGINES, jobEnginesOf, type JobEngine } from "../../shared/code-artifact/code-structure"
import { inspectFinalizeFiles } from "./lib/finalize-facts"
import { isProcessingMode, processingModeFileIssues, type ProcessingMode } from "./lib/processing-mode"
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
  const verified = readVerifiedDocLedger(workspace, facts.docPath, String(facts.docHash), {
    designModelPath: typeof facts.designModelPath === "string" ? facts.designModelPath : undefined,
    designModelHash: typeof facts.designModelHash === "string" ? facts.designModelHash : undefined,
  })
  return verified.ledger ?? undefined
}

function planJobRequired(facts: Record<string, unknown>, files: string[], requested?: unknown): boolean {
  return facts.jobStarted === true ||
    requested === true ||
    files.some((file) => /^(?:spark-app|flink-app|python|plans)\//.test(file))
}

/**
 * sql-developer 成功后的确定性分支：只有计划/登记文件或 jobEngines 表明
 * 存在 Python/Spark/Flink 作业才去 app-design。仅 sqls/、plans/、空文件集合
 * 或 SQL 引擎不得强制派发 job-developer；planReportRequired 只决定 review
 * 是否额外执行 code-plan-validate，不能单独制造并不存在的作业开发阶段。
 */
export function afterSqlDevelopmentStage(input: {
  facts: Record<string, unknown>
  planFiles?: unknown
  resultFiles?: unknown
}): "review" | "app-design" {
  const { facts } = input
  const reviewPlan = reviewPlanOf(facts)
  const planned = facts.plan && typeof facts.plan === "object"
    ? (facts.plan as { files?: unknown }).files
    : undefined
  // code-plan 会替换 plan/reviewPlan，但不会删除历史 files/jobFiles。
  // 当前计划存在时不得让上一轮残留作业路径改变本轮分支。
  const paths = Array.isArray(planned)
    ? uniquePaths(pathsOf(planned), pathsOf(input.planFiles))
    : uniquePaths(
        pathsOf(reviewPlan.requiredFiles),
        pathsOf(input.planFiles),
        pathsOf(input.resultFiles),
        pathsOf(facts.files),
        pathsOf(facts.sqlFiles),
        pathsOf(facts.jobFiles),
      )
  const rawEngines = Array.isArray(facts.jobEngines) ? facts.jobEngines.map(String) : []
  const engines = new Set<JobEngine>([
    ...jobEnginesOf(paths),
    ...rawEngines.filter((engine): engine is JobEngine => (JOB_ENGINES as readonly string[]).includes(engine)),
  ])
  if (engines.size > 0 || paths.some((file) => /^(?:python|spark-app|flink-app)\//.test(file))) {
    return "app-design"
  }
  return "review"
}

function coverageEvidenceFiles(facts: Record<string, unknown>): string[] {
  const explicit = Array.isArray(facts.requirementEvidenceFiles)
    ? facts.requirementEvidenceFiles.map(String)
    : []
  const mappings = normalizeRequirementCoverage(requirementCoverageOf(facts))
  return uniquePaths(explicit, mappings.flatMap((item) => item.plannedFiles))
}

function reviewScopeFiles(facts: Record<string, unknown>): string[] {
  const plan = reviewPlanOf(facts)
  const zeroWork = plan.requiredFiles.length === 0 && facts.zeroWorkNeedsReview === true
  return zeroWork ? uniquePaths(plan.requiredFiles, coverageEvidenceFiles(facts)) : plan.requiredFiles
}

function currentScope(
  facts: Record<string, unknown>,
  context: StageReadyContext | ObserveContext,
  allowMissing: boolean,
): { scopeHash: string; fileHashes: Record<string, string> } | null {
  if (typeof facts.docHash !== "string" || !context.workspace) return null
  return workspaceScopeHash(facts.docHash, reviewScopeFiles(facts), context.workspace, { allowMissing })
}

/** 回执必须覆盖计划中的全部文件；少查/漏查不能算聚合完整。 */
function missingRequiredFileCoverage(plan: ReviewPlan, receipts: ReviewReceipt[], facts: Record<string, unknown>): string[] {
  const requiredFiles = plan.requiredFiles.length === 0 ? coverageEvidenceFiles(facts) : plan.requiredFiles
  if (requiredFiles.length === 0) return []
  const checked = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.generation !== plan.reviewGeneration || receipt.scopeHash !== plan.scopeHash) continue
    for (const file of Object.keys(receipt.checkedHashes ?? {})) checked.add(file.replace(/^\.\//, ""))
  }
  return requiredFiles.map((file) => file.replace(/^\.\//, "")).filter((file) => !checked.has(file))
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
  const checkPassed = Boolean(
    (facts.lastCheck && typeof facts.lastCheck === "object" &&
      (facts.lastCheck as { ok?: unknown; passed?: unknown }).ok !== false &&
      (facts.lastCheck as { ok?: unknown; passed?: unknown }).passed !== false) ||
    receipts.some((receipt) => receipt.check === "code-check" && receipt.verdict === "passed"),
  )
  const planPassed = Boolean(
    (facts.lastPlanCheck && typeof facts.lastPlanCheck === "object" &&
      (facts.lastPlanCheck as { ok?: unknown; passed?: unknown }).ok !== false) ||
    receipts.some((receipt) => receipt.check === "code-plan-validate" && receipt.verdict === "passed"),
  )
  return { files, checkPassed, planPassed }
}

function requirementCoverageOf(facts: Record<string, unknown>): unknown {
  const plan = facts.plan as Record<string, unknown> | undefined
  return facts.requirementCoverage ?? plan?.requirementCoverage
}

function verifiedCoverageHashes(facts: Record<string, unknown>): Record<string, string> {
  const hashes: Record<string, string> = {}
  const plan = reviewPlanOf(facts)
  const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
  for (const receipt of receipts) {
    if (receipt.verdict !== "passed" || receipt.unavailable === true || receipt.generation !== plan.reviewGeneration || receipt.scopeHash !== plan.scopeHash) continue
    for (const [file, hash] of Object.entries(receipt.checkedHashes ?? {})) {
      if (hash && hash !== "missing") hashes[file.replace(/^\.\//, "")] = hash
    }
  }
  for (const key of ["lastCheck", "lastPlanCheck"]) {
    const result = facts[key] as { ok?: unknown; passed?: unknown; checkedHashes?: unknown } | undefined
    if (!result || result.ok === false || result.passed === false || !result.checkedHashes || typeof result.checkedHashes !== "object") continue
    for (const [file, hash] of Object.entries(result.checkedHashes as Record<string, unknown>)) {
      if (typeof hash === "string" && hash !== "missing") hashes[file.replace(/^\.\//, "")] = hash
    }
  }
  return hashes
}

function scanCurrentRequirements(
  facts: Record<string, unknown>,
  context: StageReadyContext,
  options: { allowEmpty?: boolean } = {},
): { result: CoverageScanResult | null; problems: string[] } {
  if (!context.workspace) return { result: null, problems: ["requirementCoverage:workspace-required"] }
  const ledger = ledgerOf(facts, context.workspace)
  if (!ledger || ledger.complete === false) return { result: null, problems: ["requirementLedger:incomplete"] }
  const files = reviewScopeFiles(facts)
  const scope = workspaceScopeHash(String(facts.docHash ?? ""), files, context.workspace, { allowMissing: true })
  if (!scope) return { result: null, problems: ["requirementCoverage:scope-unreadable"] }
  const result = scanRequirementCoverage({
    workspace: context.workspace,
    ledger,
    coverage: requirementCoverageOf(facts),
    plannedFiles: files,
    scopeHashes: scope.fileHashes,
    verifiedHashes: verifiedCoverageHashes(facts),
    allowEmpty: options.allowEmpty === true,
    requireAllRequirements: options.allowEmpty === true,
  })
  return { result, problems: result.ok ? [] : coverageProblemStrings(result) }
}

function zeroWorkAllowed(facts: Record<string, unknown>, context: StageReadyContext): string[] {
  const plan = reviewPlanOf(facts)
  if (!context.workspace || typeof facts.docHash !== "string") return ["noWorkBasis:workspace-required"]
  // 零工作 review 已把既有实现文件加入 currentScope；重算 hash 必须使用
  // 同一组文件，不能只看空的 plan.requiredFiles。
  const scopeFiles = reviewScopeFiles(facts)
  const scopedFacts = scopeFiles.length === plan.requiredFiles.length
    ? facts
    : { ...facts, reviewPlan: { ...plan, requiredFiles: scopeFiles } }
  const ledger = ledgerOf(facts, context.workspace)
  if (!ledger || ledger.complete === false) return ["noWorkBasis:ledger-incomplete"]
  // 只要存在新增/变更需求，就不能用“零工作”旁路；无论 requiredFiles 是否
  // 为空、是否已为既有文件生成映射，都必须走正常实现与审查。
  if (requiredRequirements(ledger).length > 0) return ["zeroWork:required-changes"]
  const current = currentScope(scopedFacts, context, false)
  // 计划阶段 scopeHash 是 planned hash（文件尚未生成）；零工作验证必须基于
  // 当前实际范围重建，不能要求它等于 plannedScopeHash。
  if (!current) return ["noWorkBasis:scope-unreadable"]
  const evidence = evidenceOf(facts)
  if (!evidence.checkPassed || evidence.files.length === 0) return ["noWorkBasis:evidence-missing"]
  const coverage = scanCurrentRequirements(facts, context, { allowEmpty: true })
  if (coverage.problems.length > 0) return [`noWorkBasis:coverage:${coverage.problems.join(",")}`]
  return []
}

function noWorkAllowed(facts: Record<string, unknown>, context: StageReadyContext): string[] {
  const plan = reviewPlanOf(facts)
  const automaticZeroWork = facts.zeroWorkRequired === true || facts.claimedNoWork === true
  if (!plan.noWorkBasis && !automaticZeroWork) return ["noWorkBasis:unverified"]
  if (plan.requiredChecks.length !== 0 && !automaticZeroWork) return ["noWorkBasis:invalid-scope"]
  return zeroWorkAllowed(facts, context)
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

function coverageReviewIssues(facts: Record<string, unknown>): Array<Record<string, unknown>> {
  // observe 已在有 workspace 的上下文里重扫；advance 只消费该报告。
  const report = facts.requirementCoverageReport as { ok?: unknown; issues?: unknown } | undefined
  if (report?.ok === true) return []
  if (Array.isArray(report?.issues) && report!.issues.length > 0) return report!.issues as Array<Record<string, unknown>>
  return [{
    code: "E_REQUIREMENT_COVERAGE",
    severity: "error",
    message: "需求覆盖尚未完成实际代码重扫",
    ownerStage: "coding",
  }]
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
  const missingFiles = missingRequiredFileCoverage(plan, receipts, facts)
  const coverageIssues = missingFiles.length === 0 ? coverageReviewIssues(facts) : []
  const aggregate = aggregateCodeReview(plan, receipts)
  const issues = [
    ...(Array.isArray(result.issues) ? result.issues as Array<Record<string, unknown>> : []),
    ...coverageIssues,
  ]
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
  if (aggregate.passed && missingFiles.length === 0 && coverageIssues.length === 0) {
    facts.reviewAggregated = true
    facts.lastReviewIssues = []
    facts.scopeHash = aggregate.verdictHash
    facts.requirementCoverageReport = { ok: true, issues: [] }
    return "finalize"
  }
  const failed = recordFailedReview(budget, aggregate.verdictHash)
  budgets["code.aggregate"] = failed
  facts.reviewBudgets = budgets
  facts.lastReviewIssues = [...aggregate.issues, ...coverageIssues]
  facts.reviewAggregated = false
  if (failed.repairsStarted >= failed.limit + failed.recoveryRetryUsed) return "blocked"
  const target = missingEvidence && missingFiles.length > 0
    ? missingFileOwner(missingFiles, result, facts)
    : coverageIssues[0]?.ownerStage as "coding" | "app-design" | "intake" | undefined ??
      aggregate.ownerStage ?? ownerStage({ ...result, issues }, facts)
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
    if (prior.check !== tool || prior.verdict !== "passed" || prior.unavailable === true || (prior.issues?.length ?? 0) > 0) continue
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
    pending: (plan.requiredFiles.length === 0 ? coverageEvidenceFiles(facts) : plan.requiredFiles)
      .map((file) => file.replace(/^\.\//, ""))
      .filter((file) => !covered.has(file)),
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
    coding: "调用 code-dispatch({agentId:'sql-developer', instruction}) 实现计划中的 SQL 脚本；完成后纯 SQL 直接进入 review，含 Python/Spark/Flink 作业才进入 app-design。",
    "app-design": "仅在计划含 Python/Spark/Flink 作业时调用 code-dispatch({agentId:'job-developer', instruction})，并用 code-plan-report 生成 PlanReport；纯 SQL 不经过本阶段。",
    review: "对 reviewPlan.requiredFiles 全覆盖执行 code-check；计划要求时再执行 code-plan-validate。少查文件、事后改代码或旧 generation 回执均不能放行。",
    finalize: "当前 docHash 与全部 requiredFiles 重算一致、必需回执齐全且聚合通过后，调用 code-finalize；plan/files/check/incremental 由运行时事实生成，不要自报。",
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
      const zeroWorkNeedsReview = result.zeroWork === true && files.length === 0
      const reviewPlan: ReviewPlan = {
        ...base,
        requiredChecks: ["code-check", ...(planReportRequired ? ["code-plan-validate"] : [])],
        noWorkBasis: null,
      }
      return {
        plan: {
          tables: Array.isArray(result.tables) ? result.tables.map(String) : [],
          metrics: Array.isArray(result.metrics) ? result.metrics.map(String) : [],
          steps: result.steps,
          requirementIds: result.requirementIds,
          requirementCoverage: result.requirementCoverage,
          files,
          reviewPlan,
        },
        reviewPlan,
        requirementCoverage: result.requirementCoverage,
        requiredRequirementIds: result.requiredRequirementIds,
        // 计划契约 hash 在 code-plan 时固定；code-dispatch 后 reviewPlan.scopeHash
        // 会变成当前文件 hash，不能再用于识别“是否同一轮计划的后续修复”。
        planHash: reviewPlan.scopeHash,
        scopeHash: reviewPlan.scopeHash,
        docHash,
        ...(typeof result.processingMode === "string" ? { processingMode: result.processingMode } : {}),
        jobEngines: jobEnginesOf(files),
        reviewReceipts: [],
        reviewAggregated: false,
        ...(result.zeroWork === true ? { zeroWorkRequired: true } : {}),
        zeroWorkNeedsReview,
        noWorkClaim: claimedNoWork || result.zeroWork === true ? String(result.noWorkBasis ?? "no-new-or-changed-requirements") : undefined,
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
        if (receipt.verdict !== "passed" || receipt.unavailable === true || (receipt.issues?.length ?? 0) > 0) continue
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
      const nextFacts = { ...facts, reviewPlan: recorded.plan, reviewReceipts: recorded.receipts, lastCheck: result }
      const coverage = result.ok === false
        ? null
        : scanCurrentRequirements(nextFacts, context, { allowEmpty: true })
      return {
        lastCheck: result,
        __check: "code-check",
        scopeHash: recorded.plan.scopeHash,
        reviewPlan: recorded.plan,
        reviewReceipts: recorded.receipts,
        reviewPendingFiles: recorded.pending,
        requirementCoverageReport: coverage?.result
          ? { ok: coverage.result.ok, issues: coverage.result.uncovered, covered: coverage.result.covered }
          : { ok: false, issues: [{ code: "E_REQUIREMENT_COVERAGE", message: "覆盖扫描未执行", ownerStage: "coding" }] },
      }
    },
    "code-plan-validate": (result, callInput, facts, context) => {
      const plan = reviewPlanOf(facts)
      const scope = currentScope(facts, context, true)
      const recorded = recordReceipt({ tool: "code-plan-validate", result, callInput, facts, context, plan, scope })
      const nextFacts = { ...facts, reviewPlan: recorded.plan, reviewReceipts: recorded.receipts, lastPlanCheck: result }
      const coverage = result.ok === false
        ? null
        : scanCurrentRequirements(nextFacts, context, { allowEmpty: true })
      return {
        lastPlanIssues: Array.isArray(result.issues) ? result.issues : [],
        lastPlanCheck: result,
        __check: "code-plan-validate",
        scopeHash: recorded.plan.scopeHash,
        reviewPlan: recorded.plan,
        reviewReceipts: recorded.receipts,
        reviewPendingFiles: recorded.pending,
        requirementCoverageReport: coverage?.result
          ? { ok: coverage.result.ok, issues: coverage.result.uncovered, covered: coverage.result.covered }
          : { ok: false, issues: [{ code: "E_REQUIREMENT_COVERAGE", message: "覆盖扫描未执行", ownerStage: "coding" }] },
      }
    },
  },
  advance: {
    "code-load-doc": "planning",
    "code-plan": (_input, _current, result, _facts) => {
      if (result.zeroWork === true && result.files && Array.isArray(result.files) && result.files.length === 0) return "review"
      return "coding"
    },
    "code-dispatch": (input, current, result, facts) => {
      const agentId = (input as { agentId?: string })?.agentId
      if (current === "coding" && agentId === "sql-developer") {
        return afterSqlDevelopmentStage({ facts, resultFiles: result.files })
      }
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
      if (plan.requiredFiles.length === 0 && (plan.noWorkBasis || facts.zeroWorkRequired === true || facts.claimedNoWork === true)) {
        return noWorkAllowed(facts, context)
      }
      const scope = currentScope(facts, context, false)
      if (!scope) return ["scopeHash:unreadable"]
      if (scope.scopeHash !== plan.scopeHash) return ["scopeHash:stale"]
      const receipts = Array.isArray(facts.reviewReceipts) ? facts.reviewReceipts as ReviewReceipt[] : []
      const missingFiles = missingRequiredFileCoverage(plan, receipts, facts)
      if (missingFiles.length > 0) return [`reviewReceipts:missing-files:${missingFiles.join(",")}`]
      const aggregate = aggregateCodeReview(plan, receipts, scope.scopeHash)
      if (!aggregate.complete) return [`reviewReceipts:missing:${aggregate.missingChecks.join(",")}`]
      if (!aggregate.passed || facts.reviewAggregated !== true) return ["reviewAggregated:not-passed"]
      const coverage = scanCurrentRequirements(facts, context)
      if (coverage.problems.length > 0) return [`requirementCoverage:${coverage.problems.join(",")}`]
      return true
    },
  },
  finalizeHashFacts: ["docHash"],
  finalizeGuard: (input, facts, context) => {
    const problems: string[] = []
    const args = (input ?? {}) as Record<string, unknown>
    const plan = reviewPlanOf(facts)
    const noWork = plan.requiredFiles.length === 0 && Boolean(plan.noWorkBasis)
    // 直接单元测试可能只验证 plan/files 参数而不提供工作区；真实 finalize
    // 的 requireFacts 已强制 workspace 可读性，因此这里不重复制造伪缺失。
    if (context.workspace && typeof facts.docPath === "string") {
      const coverage = scanCurrentRequirements(facts, context, { allowEmpty: noWork })
      if (coverage.problems.length > 0) problems.push(`requirementCoverage:${coverage.problems.join(",")}`)
    }
    if (typeof args.docPath !== "string" || args.docPath !== facts.docPath) {
      problems.push("docPath:finalize-mismatch")
    }
    if (typeof args.docHash !== "string" || args.docHash !== facts.docHash) {
      problems.push("docHash:finalize-mismatch")
    }
    if (!noWork && args.written === false) problems.push("written:false")
    // check/lastCheck 只认 observe 写入的 facts；args.check 不能覆盖或补齐。
    const check = facts.lastCheck as { ok?: unknown } | undefined
    if (!check || check.ok !== true) problems.push("check:not-passed")
    if (check && check.ok !== true) problems.push("lastCheck:not-passed")

    const planned = facts.plan as { tables?: unknown; metrics?: unknown; steps?: unknown } | undefined
    if (!planned) {
      problems.push("plan:missing")
    }

    // 与 codeFinalize 使用同一可信路径集合和磁盘指纹；模型传入的 plan/check
    // 不参与比较或覆盖，显式 files 中的旧 hash/bytes/未登记路径会被定位。
    const inspected = inspectFinalizeFiles({
      facts,
      workspace: context.workspace,
      requestedFiles: args.files,
      requireRequestedCoverage: true,
    })
    problems.push(...inspected.problems)
    return [...new Set(problems)]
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
