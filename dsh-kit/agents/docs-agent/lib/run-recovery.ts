/**
 * DSH docs 每轮初始化：同 session 状态、跨 session brief 恢复与预算继承。
 *
 * 宿主和插件都可调用本模块，但身份必须来自可信 envelope / bridge context，
 * 不能由模型输入指定。这里只写 DataForge 业务状态，不启动 child、不做 LLM 决策。
 */
import { loadStateRecord, replaceStageState } from "../../../shared/tools/state-guard"
import { docsGuard } from "../state"
import {
  buildRunIdentity,
  objectiveKeyOf,
  type RunIdentity,
} from "../../../shared/lib/run-identity"
import {
  applyIntentAnswer,
  newResumeToken,
  parsePending,
  recognizeIntent,
  selectPendingCandidate,
  type IntentResult,
} from "../../../shared/lib/intent"
import {
  DEFAULT_RESUME_POLICY,
  recallCandidates,
  rebaseBrief,
  verifyCandidate,
  type VerifiedBrief,
} from "../../../shared/recovery"
import { createReviewBudget, grantRecoveryRetry } from "../../../shared/lib/review-budget"
import { budgetCycleKeyOf } from "../../../shared/lib/run-identity"
import { listDshRecoveryBlocks } from "../../../shared/lib/dsh-run-store"
import { saveSessionBrief, type SessionBrief } from "../../../shared/lib/session-brief"
import { sanitizeForLlm } from "../../../shared/lib/backend"

export interface DshRecoveryIdentityInput {
  hostKey?: string
  tenantId?: string
  userKey?: string
  projectCode?: string
  projectRoot?: string
  directory: string
}

export interface BeginDshDocsRunInput {
  dataforgeSessionId: string
  workspace: string
  runInput?: Record<string, unknown>
  requestText?: string
  identity: DshRecoveryIdentityInput
  noResume?: boolean
  tombstones?: string[]
  /** true=用户明确允许对未知写入结果的同目标发起新 attempt。 */
  recoveryRetry?: boolean
  /**
   * 已从 DSH 会话记录加载的 brief（权威源）。undefined=回退 procs.db；
   * null=DSH 源不可用，调用方必须保持 fail closed。
   */
  briefs?: import("../../../shared/lib/session-brief").SessionBrief[] | null
}

export type DshDocsRecoveryAction =
  | { kind: "ready"; state: string; facts: Record<string, unknown>; recoveryText?: string; recoveredFromSession?: string }
  | { kind: "needs_input"; question: string; candidates?: Array<{ sessionId: string; score: number; phase?: string }>; resumeToken: string }
  | { kind: "answered"; answer: string; evidenceRefs: string[] }
  | { kind: "blocked"; code: string; message: string; unresolvedIssues?: unknown[] }

export interface BeginDshDocsRunResult {
  action: DshDocsRecoveryAction
  identity: RunIdentity
  objectiveKey: string
}

const KNOWN_STAGES = new Set([
  docsGuard.initial,
  docsGuard.finalStage,
  ...(docsGuard.blockedStages ?? []),
  ...Object.keys(docsGuard.allowed),
])

function inputRecord(input: BeginDshDocsRunInput): Record<string, unknown> {
  return {
    // envelope.runInput 是结构化业务输入；requestText 只是本轮用户原话。
    // 必须保留 runInput.text，否则“1”这类候选编号会覆盖选择语义。
    ...(input.requestText ? { text: input.requestText, requestText: input.requestText } : {}),
    ...(input.runInput && typeof input.runInput === "object" ? input.runInput : {}),
  }
}

function explicitRetry(input: BeginDshDocsRunInput, intent: IntentResult): boolean {
  const raw = inputRecord(input)
  return input.recoveryRetry === true ||
    raw.explicitRecoveryRetry === true ||
    raw.recoveryRetry === true ||
    /再修复一次|再试一次|授权重试|恢复重试|recovery[_ -]?retry/i.test(intent.objective)
}

function objectiveKeyFor(identity: RunIdentity, facts: Record<string, unknown>, intent: IntentResult): string {
  if (typeof facts.objectiveKey === "string" && facts.objectiveKey) return facts.objectiveKey
  const docPath = typeof facts.docPath === "string"
    ? facts.docPath
    : typeof facts.artifactPath === "string"
      ? facts.artifactPath
      : typeof intent.scope.docPath === "string"
        ? intent.scope.docPath
        : undefined
  return objectiveKeyOf({
    identity,
    agentId: docsGuard.agentId,
    docPath,
    requirementIds: Array.isArray(facts.requirementIds)
      ? facts.requirementIds.map(String)
      : Array.isArray(intent.scope.requirementIds)
        ? intent.scope.requirementIds.map(String)
        : undefined,
    taskRef: JSON.stringify(intent.scope.taskRef ?? ""),
  })
}

function ensureBudgets(sessionId: string, objectiveKey: string): Record<string, unknown> {
  const record = loadStateRecord(sessionId, docsGuard)
  const facts: Record<string, unknown> = { ...record.facts, objectiveKey }
  const budgets = { ...((facts.reviewBudgets as Record<string, ReturnType<typeof createReviewBudget>>) ?? {}) }
  let changed = facts.objectiveKey !== record.facts.objectiveKey
  for (const gate of docsGuard.reviewBudget?.gates ?? []) {
    if (budgets[gate]) continue
    const docPath = String(facts.docPath ?? facts.artifactPath ?? "doc")
    budgets[gate] = createReviewBudget({
      gate,
      budgetCycleKey: budgetCycleKeyOf({ objectiveKey, gate, docPath }),
      verdictScopeHash: String(facts.docHash ?? ""),
    })
    changed = true
  }
  if (changed) replaceStageState(sessionId, docsGuard, record.state, { ...facts, reviewBudgets: budgets })
  return loadStateRecord(sessionId, docsGuard).facts
}

function needsBudgetCheck(state: string, facts: Record<string, unknown>): boolean {
  return state !== "done" && (state !== docsGuard.initial || facts.reviewBudgets !== undefined)
}

function persistRebased(
  sessionId: string,
  stage: string,
  facts: Record<string, unknown>,
  budgets: Record<string, import("../../../shared/lib/review-budget").ReviewBudget>,
  objectiveKey: string,
): Record<string, unknown> {
  const nextFacts = {
    ...facts,
    objectiveKey,
    reviewBudgets: budgets,
    pendingIntent: undefined,
  }
  replaceStageState(sessionId, docsGuard, stage, nextFacts)
  return nextFacts
}

function answerFromBrief(verified: VerifiedBrief): DshDocsRecoveryAction {
  return {
    kind: "answered",
    answer: `上次任务已完成。目标：${verified.brief.objective ?? "未记录"}。如需修改，请明确说明要调整的内容。`,
    evidenceRefs: verified.validArtifacts.map(artifact => artifact.path),
  }
}

/**
 * 幂等：每轮 prompt 开始时调用。已经 done/blocked 的会话不恢复成运行态；
 * 有 pendingIntent 时只接受候选编号或“新任务”，不会自动选择最高分候选。
 */
export function beginDshDocsRun(input: BeginDshDocsRunInput): BeginDshDocsRunResult {
  const identity = buildRunIdentity({
    hostKey: input.identity.hostKey,
    tenantId: input.identity.tenantId,
    userKey: input.identity.userKey ?? null,
    projectCode: input.identity.projectCode,
    projectRoot: input.identity.projectRoot ?? input.workspace,
    directory: input.identity.directory ?? input.workspace,
    agentId: docsGuard.agentId,
    sessionId: input.dataforgeSessionId,
    parentRunId: null,
  })
  const raw = inputRecord(input)
  let record = loadStateRecord(input.dataforgeSessionId, docsGuard)
  let intent = recognizeIntent(docsGuard.agentId, raw, record.facts)
  const objectiveKey = objectiveKeyFor(identity, record.facts, intent)

  const pending = parsePending(record.facts)
  let forcedSourceSessionId: string | undefined
  if (pending) {
    const selection = selectPendingCandidate(pending, raw)
    if (selection === undefined) {
      return {
        identity,
        objectiveKey,
        action: {
          kind: "needs_input",
          question: "编号无效，请回复 1～3 之间的编号，或回复“新任务”。",
          candidates: pending.candidates,
          resumeToken: pending.token,
        },
      }
    }
    if (selection) forcedSourceSessionId = selection.sessionId
    intent = applyIntentAnswer(pending, raw, (answer, facts) =>
      recognizeIntent(docsGuard.agentId, answer, facts), record.facts)
    const facts = { ...record.facts }
    delete facts.pendingIntent
    replaceStageState(input.dataforgeSessionId, docsGuard, record.state, facts)
    record = { state: record.state, facts }
  }

  if (record.state === "done") {
    const facts = record.facts
    // “继续上次/修改文档”是新的修订意图，不应被 done 永久挡在门外；只有
    // 明确询问结论时才直接回答。真正重开仍需通过下方恢复/rebase 与 guard。
    if (intent.intent === "explain" || intent.intent === "answer" || !/继续|修改|修复|调整|更新|revise|continue/i.test(intent.objective)) {
      return {
        identity,
        objectiveKey,
        action: {
          kind: "answered",
          answer: "当前会话已完成，未重复执行。如需调整，请说明要修改的范围，或新建任务继续。",
          evidenceRefs: typeof facts.artifactPath === "string" ? [facts.artifactPath] : [],
        },
      }
    }
    const reopenedFacts = { ...facts, recoveredFromDone: true }
    delete reopenedFacts.lastReviewPassed
    delete reopenedFacts.designReviewPassed
    replaceStageState(input.dataforgeSessionId, docsGuard, "designing", reopenedFacts)
    record = loadStateRecord(input.dataforgeSessionId, docsGuard)
  }
  if (record.state === "blocked") {
    if (explicitRetry(input, intent)) {
      const budgets = { ...((record.facts.reviewBudgets as Record<string, import("../../../shared/lib/review-budget").ReviewBudget>) ?? {}) }
      const issues = Array.isArray(record.facts.lastReviewIssues) ? record.facts.lastReviewIssues : []
      const gate = issues.find((issue): issue is Record<string, unknown> =>
        Boolean(issue && typeof issue === "object" && typeof (issue as { gate?: unknown }).gate === "string")
      )?.gate as string | undefined
      const selectedGate = gate ?? "docs.req"
      const gateBudget = budgets[selectedGate]
      if (!gateBudget || gateBudget.limit + gateBudget.recoveryRetryUsed - gateBudget.repairsStarted <= 0) {
        if (gateBudget && gateBudget.recoveryRetryUsed >= 1) {
          return {
            identity,
            objectiveKey,
            action: {
              kind: "blocked",
              code: "E_RECOVERY_RETRY_EXHAUSTED",
              message: "恢复重试额度已用完；不能再次自动追加修复次数。请调整交付范围或新建明确的修改任务。",
              unresolvedIssues: Array.isArray(record.facts.lastReviewIssues) ? record.facts.lastReviewIssues : [],
            },
          }
        }
      }
      if (gateBudget) budgets[selectedGate] = grantRecoveryRetry(gateBudget)
      const owner = issues
        .map(issue => issue && typeof issue === "object" ? (issue as { ownerStage?: unknown }).ownerStage : undefined)
        .find((stage): stage is string => typeof stage === "string" && KNOWN_STAGES.has(stage))
      const stage = owner ?? (selectedGate === "docs.design" ? "designing" : "writing")
      const facts = { ...record.facts, reviewBudgets: budgets, recoveryRetryGranted: true }
      replaceStageState(input.dataforgeSessionId, docsGuard, stage, facts)
      return { identity, objectiveKey, action: { kind: "ready", state: stage, facts } }
    }
    return {
      identity,
      objectiveKey,
      action: {
        kind: "blocked",
        code: "E_REVIEW_BLOCKED",
        message: String(record.facts.blockedReason ?? "审查未通过，流程已阻断；可显式授权恢复重试或新建任务"),
        unresolvedIssues: Array.isArray(record.facts.lastReviewIssues) ? record.facts.lastReviewIssues : [],
      },
    }
  }

  // 本 session 有未知写入结果时，先要求核查；显式 recoveryRetry 只解除同 target，
  // 不改变 guard，也不会自动重放旧 dispatch。
  const blocks = listDshRecoveryBlocks(input.dataforgeSessionId)
  if (blocks.length > 0 && input.recoveryRetry !== true && raw.recoveryRetry !== true && raw.explicitRecoveryRetry !== true) {
    return {
      identity,
      objectiveKey,
      action: {
        kind: "blocked",
        code: "E_RECOVERY_RECONCILE_REQUIRED",
        message: `存在 ${blocks.length} 个崩溃后结果未知的派发。请核查工作区文档/DDL；确认继续后显式授权恢复重试。`,
        unresolvedIssues: blocks.map(block => ({
          code: "E_DISPATCH_INTERRUPTED",
          message: `${block.target}/${block.dispatchId}: ${block.reason}`,
        })),
      },
    }
  }

  const hasLocalState = record.state !== docsGuard.initial || Object.keys(record.facts).length > 0
  const knownStages = KNOWN_STAGES
  const recoveryPolicy = { recoveryStage: docsGuard.recoveryStage, workspace: input.workspace }

  const rebaseCandidate = (candidate: VerifiedBrief) => rebaseBrief({
    verified: candidate,
    identity,
    currentAgentId: docsGuard.agentId,
    knownStages,
    initialStage: docsGuard.initial,
    intent: intent.intent,
    explicitRegenerate: /重新生成|重做|从头/.test(intent.objective),
    objectiveConflict: false,
    budgetUnknown: false,
    explicitRecoveryRetry: explicitRetry(input, intent),
    ...recoveryPolicy,
  })

  const saveClarification = (
    question: string,
    candidates: Array<{ sourceSessionId: string; score: number; brief: { phase: string } }>,
  ): BeginDshDocsRunResult => {
    const token = newResumeToken()
    if (candidates.length > 0) {
      const current = loadStateRecord(input.dataforgeSessionId, docsGuard)
      const pendingIntent = {
        token,
        intent,
        createdAt: new Date().toISOString(),
        candidates: candidates.map(candidate => ({
          sessionId: candidate.sourceSessionId,
          score: candidate.score,
          phase: candidate.brief.phase,
        })),
      }
      replaceStageState(input.dataforgeSessionId, docsGuard, current.state, {
        ...current.facts,
        pendingIntent,
      })
    }
    return {
      identity,
      objectiveKey,
      action: {
        kind: "needs_input",
        question,
        resumeToken: token,
        ...(candidates.length > 0 ? {
          candidates: candidates.map(candidate => ({
            sessionId: candidate.sourceSessionId,
            score: candidate.score,
            phase: candidate.brief.phase,
          })),
        } : {}),
      },
    }
  }

  if (forcedSourceSessionId) {
    const recalled = recallCandidates({
      identity,
      input: { ...raw, sessionId: forcedSourceSessionId },
      agentId: docsGuard.agentId,
      compatibleAgentIds: [docsGuard.agentId],
      tombstones: new Set(input.tombstones ?? []),
      directory: identity.directory,
      briefs: input.briefs,
    })
    if (recalled === null) {
      return saveClarification("暂时无法读取上次任务记录。请稍后重试，或明确新建任务；在恢复状态无法确认前不会继续写入。", [])
    }
    const selected = recalled.filter(candidate => candidate.sourceSessionId === forcedSourceSessionId).slice(0, 1)
    const best = selected[0] ? verifyCandidate(selected[0], identity, [selected[0].brief]) : null
    if (!best) {
      return {
        identity,
        objectiveKey,
        action: { kind: "needs_input", question: "所选会话已失效或不属于当前用户/项目，请重新描述要继续的任务。", resumeToken: newResumeToken() },
      }
    }
    const rebased = rebaseCandidate(best)
    if (rebased.kind === "resume-stage") {
      const facts = persistRebased(input.dataforgeSessionId, rebased.stage, rebased.facts, rebased.reviewBudgets, objectiveKey)
      return {
        identity, objectiveKey,
        action: {
          kind: "ready", state: rebased.stage, facts,
          recoveredFromSession: best.sourceSessionId,
          recoveryText: renderRecoveryFacts(best),
        },
      }
    }
    if (rebased.kind === "clarify") return saveClarification(rebased.question, [])
    if (rebased.kind === "answer-only") return { identity, objectiveKey, action: answerFromBrief(rebased.brief) }
  } else if (!input.noResume && hasLocalState) {
    if (needsBudgetCheck(record.state, record.facts) && identity.userKey) {
      const local = recallCandidates({
        identity,
        input: {},
        agentId: docsGuard.agentId,
        compatibleAgentIds: [docsGuard.agentId],
        explicitSessionId: input.dataforgeSessionId,
        directory: identity.directory,
        briefs: input.briefs,
      })
      if (local === null) {
        return saveClarification("暂时无法读取审查预算/历史记录。为避免重复修复或绕过阻断，请明确授权继续一次，或稍后重试；当前不会自动推进写入。", [])
      }
    }
  } else if (!input.noResume && !hasLocalState) {
    const explicit = Boolean(raw.sessionId || raw.sourceSessionId || raw.resumeSessionId)
    if (identity.userKey || explicit) {
      const candidates = recallCandidates({
        identity,
        input: raw,
        agentId: docsGuard.agentId,
        compatibleAgentIds: [docsGuard.agentId],
        tombstones: new Set(input.tombstones ?? []),
        directory: identity.directory,
        briefs: input.briefs,
      })
      if (candidates === null) {
        if (record.state !== docsGuard.initial || record.facts.reviewBudgets) {
          return saveClarification("暂时无法确认历史审查预算，不能按新任务重置。请明确授权恢复重试，或稍后重试。", [])
        }
      } else {
        const top = candidates.slice(0, 3)
        const verifiedTop = top.map(candidate => verifyCandidate(candidate, identity, candidates.map(item => item.brief)))
        const usable = verifiedTop.filter(candidate => candidate.score >= DEFAULT_RESUME_POLICY.askThreshold)
        const best = usable[0]
        if (best && best.score >= DEFAULT_RESUME_POLICY.autoInjectThreshold) {
          const rebased = rebaseCandidate(best)
          if (rebased.kind === "resume-stage") {
            const facts = persistRebased(input.dataforgeSessionId, rebased.stage, rebased.facts, rebased.reviewBudgets, objectiveKey)
            return {
              identity, objectiveKey,
              action: {
                kind: "ready", state: rebased.stage, facts,
                recoveredFromSession: best.sourceSessionId,
                recoveryText: renderRecoveryFacts(best),
              },
            }
          }
          if (rebased.kind === "clarify") return saveClarification(rebased.question, [])
          if (rebased.kind === "answer-only") return { identity, objectiveKey, action: answerFromBrief(rebased.brief) }
        } else if (best && best.score >= DEFAULT_RESUME_POLICY.askThreshold) {
          return saveClarification(
            `找到多个可能相关的上次任务，请回复编号选择要继续的会话，或回复“新任务”：\n` +
              usable.slice(0, 3).map((candidate, index) =>
                `${index + 1}. ${candidate.brief.objective ?? candidate.brief.scope.docPath ?? candidate.sourceSessionId}（${candidate.brief.runStatus}/${candidate.brief.phase}，分数 ${candidate.score}）`,
              ).join("\n"),
            usable,
          )
        }
      }
    }
  }

  const facts = ensureBudgets(input.dataforgeSessionId, objectiveKey)
  return {
    identity,
    objectiveKey,
    action: { kind: "ready", state: loadStateRecord(input.dataforgeSessionId, docsGuard).state, facts },
  }
}

function renderRecoveryFacts(verified: VerifiedBrief): string {
  return [
    `已恢复来源会话 ${verified.sourceSessionId}，阶段=${verified.brief.phase}。`,
    verified.stale ? `产物失效警告：${verified.staleReasons.join("；")}` : "",
    verified.openIssues.length > 0
      ? `未解决问题：${verified.openIssues.slice(0, 12).map(issue => `[${issue.code}] ${issue.message}`).join("\n")}`
      : "",
    "预算已按 gate+budgetCycleKey 取跨 session 最大消耗；不得通过新 session 重置。",
  ].filter(Boolean).join("\n")
}

/** 供宿主在 done/blocked/needs_input 时生成 outcome，不进入模型循环。 */
export function recoveryOutcome(action: DshDocsRecoveryAction): {
  status: "completed" | "blocked" | "needs_input" | "answered"
  state: string
  output?: unknown
  question?: string
  errorCode?: string
  message?: string
  unresolvedIssues?: unknown[]
} {
  if (action.kind === "needs_input") {
    return { status: "needs_input", state: "intake", question: action.question }
  }
  if (action.kind === "answered") {
    return { status: "answered", state: "done", output: action.answer }
  }
  if (action.kind === "blocked") {
    return {
      status: "blocked", state: "blocked", errorCode: action.code,
      message: action.message, unresolvedIssues: action.unresolvedIssues,
    }
  }
  return { status: "completed", state: action.state }
}

export function initialDocsBudgetCycle(objectiveKey: string, gate: "docs.req" | "docs.design", docPath = "doc") {
  // 测试/宿主诊断用；正常初始化由 beginDshDocsRun 完成。
  return createReviewBudget({ gate, budgetCycleKey: `${objectiveKey}|${gate}|${docPath}` })
}

/**
 * DSH 状态推进后保存恢复简报。调用方传 beginDshDocsRun 得到的 identity，
 * 避免再次从 process.env 推导 host/user。失败不得阻断业务主流程。
 */
export function persistDshDocsBrief(input: {
  identity: RunIdentity
  objectiveKey: string
  /** DSH 权威写入；缺省回退 procs.db。 */
  saveBrief?: typeof saveSessionBrief
  runId?: string
  turnId?: string
  requestText?: string
  runStatus?: string
  trigger?: string
  intent?: IntentResult
}): SessionBrief | null {
  try {
    const record = loadStateRecord(input.identity.sessionId, docsGuard)
    const facts = record.facts
    const budgets = (facts.reviewBudgets ?? {}) as Record<string, import("../../../shared/lib/review-budget").ReviewBudget>
    const artifactPath = typeof facts.docPath === "string"
      ? facts.docPath
      : typeof facts.artifactPath === "string" ? facts.artifactPath : undefined
    const issues = Array.isArray(facts.lastReviewIssues) ? facts.lastReviewIssues : []
    const intent = input.intent ?? recognizeIntent(docsGuard.agentId, { text: input.requestText ?? "" }, facts)
    return (input.saveBrief ?? saveSessionBrief)({
      source: {
        sessionId: input.identity.sessionId,
        ...(input.runId ? { runId: input.runId } : {}),
        agentId: docsGuard.agentId,
        createdAt: new Date().toISOString(),
        trigger: input.trigger ?? "dsh-turn",
      },
      identity: {
        hostKey: input.identity.hostKey,
        tenantId: input.identity.tenantId,
        userKey: input.identity.userKey,
        projectCode: input.identity.projectCode,
        projectRoot: input.identity.projectRoot,
        directory: input.identity.directory,
      },
      objectiveKey: input.objectiveKey,
      runStatus: input.runStatus ?? (record.state === "done" ? "completed" : record.state === "blocked" ? "blocked" : "running"),
      scope: intent.scope,
      intent: intent.intent,
      objective: intent.objective || input.requestText,
      phase: record.state,
      facts: sanitizeForLlm({ ...facts, reviewBudgets: undefined }) as Record<string, unknown>,
      reviewBudgets: budgets,
      artifacts: artifactPath ? [{
        kind: "doc",
        path: artifactPath,
        hash: String(facts.docHash ?? ""),
        valid: facts.stale !== true,
        ...(record.state === "done" ? { status: "final" } : {}),
      }] : [],
      openIssues: issues.map((item, index) => {
        const issue = item && typeof item === "object" ? item as Record<string, unknown> : { message: String(item) }
        return {
          code: String(issue.code ?? `ISSUE_${index + 1}`),
          ...(typeof issue.gate === "string" ? { gate: issue.gate } : {}),
          ...(typeof issue.ownerStage === "string" ? { ownerStage: issue.ownerStage } : {}),
          ...(typeof issue.chapter === "number" ? { chapter: issue.chapter } : {}),
          ...(Array.isArray(issue.requirementIds) ? { requirementIds: issue.requirementIds.map(String) } : {}),
          ...(issue.artifactHashes && typeof issue.artifactHashes === "object"
            ? { artifactHashes: issue.artifactHashes as Record<string, string> }
            : {}),
          ...(typeof issue.repair === "string" || typeof issue.repairAction === "string"
            ? { repairAction: String(issue.repairAction ?? issue.repair) }
            : {}),
          message: String(issue.message ?? issue.summary ?? "审查未通过"),
          status: "open" as const,
          severity: typeof issue.severity === "string" ? issue.severity : "error",
        }
      }),
      decisions: Array.isArray(facts.decisions) ? facts.decisions.map(String) : [],
      rejected: Array.isArray(facts.rejected) ? facts.rejected as SessionBrief["rejected"] : [],
      nextActions: typeof facts.nextActions === "string" ? [facts.nextActions] : [],
      stale: facts.stale === true,
      staleReasons: Array.isArray(facts.staleReasons) ? facts.staleReasons.map(String) : [],
      omitted: {},
      engine: "dsh",
      taskType: "req-doc",
    })
  } catch {
    return null
  }
}
