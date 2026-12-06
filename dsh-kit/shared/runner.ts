/**
 * 代码智能体运行器（仅测试 harness 使用）。
 *
 * 生产链路已改由 DSH 原生工具循环驱动，插件不会导入本文件；这里保留 runner
 * 是为了在没有 DSH 运行时的情况下用脚本化 LLM 验证状态机、上下文裁剪与
 * attempt 语义。每次决策由调用方注入的 `llm(prompt)` 完成。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { ToolContext } from "./legacy-tool"
import {
  allowedDispatchTargets,
  applyDispatch,
  assertStageReady,
  assertKnownStage,
  dispatchToolName,
  loadStateRecord,
  markFinalized,
  replaceStageState,
} from "./tools/state-guard"
import { getCodedAgent, type CodedAgentSpec } from "./registry"
import { contractPrompt, loadServerContract, validateOutput, type ServerContract } from "./lib/server-contract"
import { readTextFile } from "./lib/util"
import { summarizeAgainstHistory } from "./lib/doc-history"
import { loadSubagentHistory, recordSubagentRun } from "./lib/subagent-context"
import { defaultContextManager } from "./context-manager"
import { renderContextBundle } from "./context-bundle"
import { classifyToolResult } from "./tools/tool-result"
import { buildRunIdentity, objectiveKeyOf, budgetCycleKeyOf, type RunIdentity } from "./lib/run-identity"
import {
  DEFAULT_RESUME_POLICY,
  recallCandidates,
  rebaseBrief,
  renderCandidateQuestion,
  renderResumeBrief,
  verifyCandidate,
  type VerifiedBrief,
} from "./recovery"
import { latestSessionBrief, saveSessionBrief, deleteSessionBriefs, type SessionBrief } from "./lib/session-brief"
import {
  recognizeIntent,
  newResumeToken,
  parsePending,
  applyIntentAnswer,
  selectPendingCandidate,
  isWriteToolName,
  type IntentResult,
} from "./lib/intent"
import type { TurnOutcome, HandoffEnvelope } from "./lib/turn-outcome"
import { createReviewBudget, parseBudgets } from "./lib/review-budget"
import { sanitizeForLlm } from "./lib/backend"
import type { LlmCompletion, LlmGateway, LlmPromptFunction, LlmRequestMeta, LlmUsage } from "./lib/llm-gateway"

export type { LlmCompletion, LlmGateway, LlmRequest, LlmRequestMeta, LlmUsage } from "./lib/llm-gateway"

export interface CodedEvent {
  type: string
  data: Record<string, unknown>
}

export interface RunCodedAgentInput {
  agentId: string
  sessionId: string
  workspace: string
  input: unknown
  /** 引擎无关的模型网关；与 llm 二选一。子 agent 递归时复用同一实例。 */
  gateway?: LlmGateway
  /** 兼容既有调用方的文本补全回调；新代码优先使用 gateway。 */
  llm?: LlmPromptFunction
  signal?: AbortSignal
  onEvent?: (event: CodedEvent) => void
  /** run 记录目录；缺省不落盘。 */
  dataDir?: string
  /** 已钉定的发布版；缺省由公共库取当前发布版。 */
  publishVersion?: number
  /**
   * 父 agent 派发时自动注入的历史子 agent 结论提示词文本（已按父 agent 的
   * 上下文管理器 select + render）。空/缺省表示无历史。
   */
  priorContextText?: string
  /** 父 run 关联；由 runner 递归派发时自动传入。 */
  parentRunId?: string
  /** 嵌套深度（顶层为 0）。 */
  depth?: number
  /** L0 身份；宿主未传时由 workspace/session 派生，userKey 可能为 null。 */
  identity?: Partial<RunIdentity>
  userKey?: string
  tenantId?: string
  hostKey?: string
  projectCode?: string
  projectRoot?: string
  directory?: string
  /** 关闭自动跨 session 恢复（测试/显式新任务）。 */
  noResume?: boolean
  /** 会话删除墓碑，恢复过滤用。 */
  tombstonedSessionIds?: string[]
}

export interface PromptSectionStats {
  system: number
  state: number
  facts: number
  stageContext: number
  priorContext: number
  allowedTools: number
  toolSchemas: number
  contract: number
  input: number
  transcript: number
  protocol: number
}

/** 一次 LLM 决策及其工具结果，是分析编排是否合理的最小单元。 */
export interface AgentStepTrace {
  index: number
  at: string
  stateBefore: string
  allowedTools: string[]
  promptChars: number
  promptSections: PromptSectionStats
  /** 完整提示词仅在 DATAFORGE_TRACE_PROMPTS=1 时落盘；默认只记录长度与分节。 */
  prompt?: string
  rawResponse: string
  responseChars: number
  llmDurationMs: number
  usage: LlmUsage | null
  parseOk: boolean
  action?: "tool" | "finish"
  tool?: string
  toolInput?: unknown
  callId?: string
  /** 派发步骤对应的子 run ID，可据此直达子 agent 轨迹。 */
  childRunId?: string
  outcome:
    | "pending"
    | "tool_succeeded"
    | "tool_failed"
    | "dispatch_completed"
    | "dispatch_failed"
    | "finish_rejected"
    | "finish_accepted"
    | "decision_rejected"
    | "parse_failed"
    | "llm_failed"
  rejection?: string
  resultChars?: number
  resultPreview?: string
  stateAfter?: string
  durationMs?: number
  /** 本次派发实际选中的历史子 agent 结论数量与渲染体积。 */
  history?: { candidates: number; selected: number; renderedChars: number; targets: string[] }
  /** 本步主 agent 上下文清单：来源、条目、省略、hash（不含正文）。 */
  contextManifest?: {
    strategy: string
    totalChars: number
    omittedCount: number
    sections: import("./context-bundle").ContextSection[]
  }
}

export interface AgentUsageTotal extends LlmUsage {
  /** runner 发起的决策次数（不等于 opencode assistant 消息数）。 */
  llmCalls: number
  /** 是否至少有一次补全拿到了宿主真实 usage。 */
  available: boolean
}

export interface AgentExecutionTrace {
  schemaVersion: 1
  runId: string
  parentRunId: string | null
  depth: number
  agentId: string
  sessionId: string
  status: "running" | "completed" | "blocked" | "failed"
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  initialState: string
  finalState: string | null
  input: unknown
  output?: unknown
  error?: { code: string; message: string }
  steps: number
  toolCalls: number
  dispatches: number
  usage: AgentUsageTotal
  context: {
    priorContextChars: number
    priorContextPresent: boolean
    contract: { vocabularyKeys: number; entityClasses: number; relations: number; warnings: string[] }
  }
  prompt: { totalChars: number; sections: PromptSectionStats | null }
  decisions: AgentStepTrace[]
  children: AgentExecutionTrace[]
  /** 含全部子 agent 的消耗汇总；usage 字段本身只统计当前 agent。 */
  treeUsage: AgentUsageTotal
}

export interface CodedAgentResult {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
  events: CodedEvent[]
  steps: number
  trace?: AgentExecutionTrace
  /** 控制面结果；旧 status/output 保留兼容宿主。 */
  outcome?: TurnOutcome
  intent?: IntentResult
  recovery?: { kind: string; sessionId?: string; stale?: boolean; score?: number }
}

const DecisionSchema = z.object({
  action: z.enum(["tool", "finish"]),
  tool: z.string().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  summary: z.string().optional(),
})

const MAX_STEPS = 30
const MAX_PARSE_FAILURES = 3

export async function runCodedAgent(input: RunCodedAgentInput): Promise<CodedAgentResult> {
  const spec = getCodedAgent(input.agentId)
  if (!spec) {
    return { status: "failed", error: { code: "E_UNKNOWN_AGENT", message: `未知智能体：${input.agentId}` }, events: [], steps: 0 }
  }
  if (!input.gateway && typeof input.llm !== "function") {
    return {
      status: "failed",
      error: { code: "E_LLM_GATEWAY_REQUIRED", message: "未注入模型网关：请提供 gateway 或兼容的 llm 回调" },
      events: [],
      steps: 0,
    }
  }
  const gateway: LlmGateway = input.gateway ?? {
    id: "callback",
    async complete(request) {
      const result = await input.llm!(request.prompt, request.meta, request.signal)
      return typeof result === "string" ? { text: result } : result
    },
  }
  const events: CodedEvent[] = []
  const emit = (type: string, data: Record<string, unknown> = {}): void => {
    // 事件可能被宿主/runstore 持久化：所有原始 input/output 统一递归脱敏。
    const event = { type, data: sanitizeForLlm(data) as Record<string, unknown> }
    events.push(event)
    input.onEvent?.(event)
  }

  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  const runId = `run_${startedMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const identity: RunIdentity = buildRunIdentity({
    ...input.identity,
    hostKey: input.hostKey ?? input.identity?.hostKey,
    tenantId: input.tenantId ?? input.identity?.tenantId,
    userKey: input.userKey ?? input.identity?.userKey,
    projectCode: input.projectCode ?? input.identity?.projectCode,
    projectRoot: input.projectRoot ?? input.identity?.projectRoot,
    directory: input.directory ?? input.identity?.directory,
    workspace: input.workspace,
    agentId: spec.id,
    sessionId: input.sessionId,
    parentRunId: input.parentRunId ?? input.identity?.parentRunId ?? null,
    runId,
  })
  const depth = input.depth ?? 0
  let initialState: string
  try {
    initialState = loadStateRecord(input.sessionId, spec.guard).state
    if (assertKnownStage(spec.guard, initialState).length > 0) throw new Error(`E_STATE_CORRUPT: 未知阶段 ${initialState}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      status: "failed",
      error: { code: "E_STATE_CORRUPT", message: `状态无法读取或已损坏：${message}` },
      events,
      steps: 0,
      outcome: { outcome: "failed", error: { code: "E_STATE_CORRUPT", message } },
    }
  }
  const children: AgentExecutionTrace[] = []
  const usage = emptyUsageTotal()
  const treeUsage = emptyUsageTotal()
  const promptTotals = emptyPromptSections()
  let toolCalls = 0
  let dispatches = 0
  emit("run.created", {
    runId,
    parentRunId: input.parentRunId ?? null,
    depth,
    agentId: spec.id,
    initialState,
  })
  const emptyContract: ServerContract = { vocabulary: {}, entityClasses: [], relations: [], warnings: [] }
  const contractAgentId = spec.parentId ?? spec.id
  const needsContract = ["docs-agent", "code-agent", "data-agent", "onto-agent"].includes(contractAgentId)
  // 后端地址/令牌可能由宿主在 run 前注入；读取发布版也必须使用同一上下文。
  const contract = !needsContract
    ? emptyContract
    : await loadServerContract(input.publishVersion).catch(() => ({
        ...emptyContract,
        warnings: ["服务端契约读取失败"],
      }))
  const contractSummary = {
    vocabularyKeys: Object.keys(contract.vocabulary).length,
    entityClasses: contract.entityClasses.length,
    relations: contract.relations.length,
    warnings: contract.warnings,
  }
  emit("contract.loaded", contractSummary)
  const trace: AgentExecutionTrace = {
    schemaVersion: 1,
    runId,
    parentRunId: input.parentRunId ?? null,
    depth,
    agentId: spec.id,
    sessionId: input.sessionId,
    status: "running",
    startedAt,
    endedAt: null,
    durationMs: null,
    initialState,
    finalState: null,
    input: sanitizeForLlm(input.input),
    steps: 0,
    toolCalls: 0,
    dispatches: 0,
    usage,
    context: {
      priorContextChars: input.priorContextText?.length ?? 0,
      priorContextPresent: Boolean(input.priorContextText),
      contract: contractSummary,
    },
    prompt: { totalChars: 0, sections: null },
    decisions: [],
    children,
    treeUsage,
  }
  const transcript: string[] = []
  let steps = 0
  let parseFailures = 0
  let finalOutput: unknown
  let callSeq = 0
  let dispatchSeq = 0
  // 每次 run 独立命名子 agent 状态文件：同一父会话的新一轮不能复用上次子 agent 的 done。
  // 阶段状态不复用；跨 run 复用的是结论——由 subagent-context 台账在派发时自动注入。
  const runToken = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  let recoveryText = ""
  let recoveryInfo: CodedAgentResult["recovery"]
  let recoveredBudgets: Record<string, ReturnType<typeof createReviewBudget>> = {}
  let intent: IntentResult = recognizeIntent(spec.id, input.input)
  let forcedSourceSessionId: string | undefined
  let turnOutcome: TurnOutcome | undefined
  // objectiveKey 依赖 facts/intent，在恢复成功后保持同一个值，供预算周期使用。
  let currentObjectiveKey: string | undefined

  try {
    if (depth === 0) {
      const initialRecord = loadStateRecord(input.sessionId, spec.guard)
      currentObjectiveKey =
        typeof initialRecord.facts.objectiveKey === "string"
          ? initialRecord.facts.objectiveKey
          : objectiveKeyOf({
        identity,
        agentId: spec.id,
        docPath: typeof initialRecord.facts.docPath === "string"
          ? initialRecord.facts.docPath
          : typeof initialRecord.facts.artifactPath === "string"
            ? initialRecord.facts.artifactPath
            : typeof intent.scope.docPath === "string"
              ? intent.scope.docPath
              : undefined,
        requirementIds: Array.isArray(initialRecord.facts.requirementIds) ? initialRecord.facts.requirementIds.map(String) : intent.scope.requirementIds as string[] | undefined,
        taskRef: JSON.stringify(intent.scope.taskRef ?? ""),
      })
      const currentRecord = initialRecord
      const pending = parsePending(currentRecord.facts)
      if (pending && (typeof input.input === "string" || (input.input && typeof input.input === "object"))) {
        const selection = selectPendingCandidate(pending, input.input)
        if (selection === undefined) {
          // 越界编号：保留 pending，要求重新选择，不猜测用户意图。
          return finishControl({
            outcome: "needs_input",
            question: `编号无效，请回复 1～${pending.candidates?.length ?? 0} 之间的编号，或回复“新任务”。`,
            candidates: pending.candidates,
          })
        }
        if (selection) forcedSourceSessionId = selection.sessionId
        intent = applyIntentAnswer(
          pending,
          input.input,
          (answer, facts) => recognizeIntent(spec.id, answer, facts),
          currentRecord.facts,
        )
        const facts = { ...currentRecord.facts }
        delete facts.pendingIntent
        saveStageState(input.sessionId, spec, currentRecord.state, facts)
      }
      if (intent.disposition === "unsupported") {
        return finishControl({
          outcome: "unsupported",
          reason: "后端查询接口已下线（QueryController / BusinessReadController 已删除），暂时无法完成问数。",
          missingCapability: "data-agent query APIs",
          retryable: false,
        })
      }
      if (intent.disposition === "handoff" && intent.handoff) {
        const handoff: HandoffEnvelope = {
          fromAgentId: spec.id,
          toAgentId: intent.handoff.targetAgentId,
          objective: intent.objective,
          scope: intent.scope,
          artifactRefs: intent.handoff.artifactRefs,
          sourceSessionId: input.sessionId,
        }
        return finishControl({ outcome: "handed_off", handoff })
      }
      if (intent.disposition === "answer" && intent.intent === "explain") {
        // 只解释不启动写流程：优先返回已保存的 brief；没有历史结论时仍允许
        // 当前状态下的只读工具（docs-read/code-load-doc 等）取证后回答。
        const latest = latestSessionBrief(input.sessionId, spec.id, identity)
        if (latest && latest.runStatus === "completed") {
          const verified = verifyCandidate(
            { sourceSessionId: latest.source.sessionId, agentId: latest.source.agentId, score: 100, brief: latest, explicit: true },
            identity,
          )
          return finishControl({
            outcome: "answered",
            answer: `上次任务状态：${latest.runStatus}/${latest.phase}。目标：${latest.objective ?? "未记录"}。${latest.nextActions.join("；")}`,
            evidenceRefs: verified.validArtifacts.map((artifact) => artifact.path),
          })
        }
        intent = { ...intent, disposition: "execute" }
      }
      if (intent.disposition === "clarify" && intent.clarifyingQuestion) {
        const token = newResumeToken()
        const facts = { ...currentRecord.facts, pendingIntent: { token, intent, createdAt: new Date().toISOString() } }
        saveStageState(input.sessionId, spec, currentRecord.state, facts)
        return finishControl({
          outcome: "needs_input",
          question: intent.clarifyingQuestion,
          pendingIntent: intent,
          resumeToken: token,
        })
      }

      const hasLocalState = currentRecord.state !== spec.guard.initial || Object.keys(currentRecord.facts).length > 0
      const explicitRetry = /再修复一次|再试一次|授权重试|恢复重试|recovery[_ -]?retry/i.test(intent.objective) ||
        (input.input && typeof input.input === "object" &&
          ((input.input as Record<string, unknown>).explicitRecoveryRetry === true ||
            (input.input as Record<string, unknown>).recoveryRetry === true))
      const knownStages = new Set([
        spec.guard.initial,
        spec.guard.finalStage,
        ...(spec.guard.blockedStages ?? []),
        ...Object.keys(spec.guard.allowed),
      ])
      const recoveryPolicy = {
        recoveryStage: spec.guard.recoveryStage,
        workspace: input.workspace,
      }
      if (forcedSourceSessionId) {
        // 用户已从候选列表中明确选择：即使 pending 清理后出现客观状态，也只恢复该会话。
        const recalled = recallCandidates({
          identity,
          input: { ...(input.input && typeof input.input === "object" ? input.input : {}), sessionId: forcedSourceSessionId },
          agentId: spec.id,
          compatibleAgentIds: [spec.id],
          tombstones: new Set(input.tombstonedSessionIds ?? []),
          directory: identity.directory,
        })
        if (recalled === null) {
          return askCandidateQuestion("暂时无法读取上次任务记录。请稍后重试，或明确新建任务；在恢复状态无法确认前不会继续写入。", [])
        }
        const selected = recalled
          .filter((candidate) => candidate.sourceSessionId === forcedSourceSessionId)
          .slice(0, 1)
        const verifiedSelected = selected.map((candidate) => verifyCandidate(candidate, selected && selected[0] ? [selected[0].brief] : []))
        const best = verifiedSelected[0]
        if (best) {
          const rebased = rebaseBrief({
            verified: best,
            identity,
            currentAgentId: spec.id,
            knownStages,
            initialStage: spec.guard.initial,
            intent: intent.intent,
            explicitRecoveryRetry: explicitRetry,
            ...recoveryPolicy,
          })
          if (rebased.kind === "resume-stage") {
            saveStageState(input.sessionId, spec, rebased.stage, {
              ...rebased.facts,
              objectiveKey: currentObjectiveKey,
              reviewBudgets: rebased.reviewBudgets,
            })
            recoveredBudgets = rebased.reviewBudgets
            recoveryText = renderResumeBrief(best)
            recoveryInfo = { kind: rebased.kind, sessionId: best.sourceSessionId, stale: best.stale, score: best.score }
            emit("recovery.selected", recoveryInfo)
          } else if (rebased.kind === "clarify") {
            // 预算/阶段澄清不是候选选择：不绑定编号，避免回复编号被误当成授权重试。
            return askCandidateQuestion(rebased.question, [])
          } else if (rebased.kind === "answer-only") {
            return finishControl({
              outcome: "answered",
              answer: `上次任务已完成。目标：${best.brief.objective ?? "未记录"}。如需修改，请明确说明要调整的内容。`,
              evidenceRefs: rebased.artifacts.map((artifact) => artifact.path),
            })
          }
        } else {
          return finishControl({
            outcome: "needs_input",
            question: "所选会话已失效或不属于当前用户/项目，请重新描述要继续的任务。",
          })
        }
      } else if (!input.noResume && hasLocalState) {
        // 本地有未完成/阻断状态时，无法查询历史预算就不能按“零消耗”继续写。
        const needsBudgetCheck = currentRecord.state !== "done" &&
          (currentRecord.state !== spec.guard.initial || currentRecord.facts.reviewBudgets !== undefined)
        if (needsBudgetCheck && identity.userKey) {
          const localQuery = recallCandidates({
            identity,
            input: {},
            agentId: spec.id,
            compatibleAgentIds: [spec.id],
            sessionId: input.sessionId,
            directory: identity.directory,
          })
          if (localQuery === null) {
            return askCandidateQuestion(
              "暂时无法读取审查预算/历史记录。为避免重复修复或绕过阻断，请明确授权继续一次，或稍后重试；当前不会自动推进写入。",
              [],
            )
          }
        }
      } else if (!input.noResume && !hasLocalState) {
        const explicit = Boolean(
          (input.input as Record<string, unknown> | null)?.sessionId ||
          (input.input as Record<string, unknown> | null)?.sourceSessionId,
        )
        if (!identity.userKey && !explicit) {
          emit("recovery.skipped", { reason: "missing-user-key" })
        } else {
          const candidates = recallCandidates({
            identity,
            input: input.input && typeof input.input === "object" ? (input.input as Record<string, unknown>) : {},
            agentId: spec.id,
            compatibleAgentIds: [spec.id],
            tombstones: new Set(input.tombstonedSessionIds ?? []),
            directory: identity.directory,
          })
          let availableCandidates = candidates
          if (availableCandidates === null) {
            if (currentRecord.state !== spec.guard.initial || currentRecord.facts.reviewBudgets) {
              return askCandidateQuestion("暂时无法确认历史审查预算，不能按新任务重置。请明确授权恢复重试，或稍后重试。", [])
            }
            emit("recovery.skipped", { reason: "brief-store-unavailable" })
            availableCandidates = []
          }
          const policy = DEFAULT_RESUME_POLICY
          const top = availableCandidates.slice(0, 3)
          const verifiedTop = top.map((candidate) => verifyCandidate(candidate, identity, availableCandidates.map((item) => item.brief)))
          const usable = verifiedTop.filter((candidate) => candidate.score >= policy.askThreshold)
          const best = usable[0]
          if (best && best.score >= policy.autoInjectThreshold) {
            const rebased = rebaseBrief({
              verified: best,
              identity,
              currentAgentId: spec.id,
              knownStages,
              initialStage: spec.guard.initial,
              intent: intent.intent,
              explicitRegenerate: /重新生成|重做|从头/.test(intent.objective),
              objectiveConflict: false,
              budgetUnknown: false,
              explicitRecoveryRetry: explicitRetry,
              ...recoveryPolicy,
            })
            if (rebased.kind === "resume-stage") {
              saveStageState(input.sessionId, spec, rebased.stage, {
                ...rebased.facts,
                objectiveKey: currentObjectiveKey,
                reviewBudgets: rebased.reviewBudgets,
              })
              recoveredBudgets = rebased.reviewBudgets
              recoveryText = renderResumeBrief(best)
              recoveryInfo = { kind: rebased.kind, sessionId: best.sourceSessionId, stale: best.stale, score: best.score }
              emit("recovery.selected", recoveryInfo)
            } else if (rebased.kind === "clarify") {
              return askCandidateQuestion(rebased.question, [])
            } else if (rebased.kind === "answer-only") {
              return finishControl({
                outcome: "answered",
                answer: `上次任务已完成。目标：${best.brief.objective ?? "未记录"}。如需修改，请明确说明要调整的内容。`,
                evidenceRefs: rebased.artifacts.map((artifact) => artifact.path),
              })
            } else if (rebased.kind === "new-task") {
              recoveryInfo = { kind: "new-task", sessionId: best.sourceSessionId, stale: best.stale }
            }
          } else if (best && best.score >= policy.askThreshold) {
            return askCandidateQuestion(renderCandidateQuestion(usable), usable)
          }
        }
      }
      const afterRecovery = loadStateRecord(input.sessionId, spec.guard)
      initialState = afterRecovery.state
      // objectiveKey 是预算周期的稳定组成部分；只写控制元数据，不改变阶段/审查结论。
      saveStageState(input.sessionId, spec, afterRecovery.state, {
        ...afterRecovery.facts,
        objectiveKey: currentObjectiveKey,
        ...(Object.keys(recoveredBudgets).length > 0 ? { reviewBudgets: recoveredBudgets } : {}),
      })
    }

    while (steps < MAX_STEPS) {
      if (input.signal?.aborted) {
        return finishControl({ outcome: "cancelled" })
      }
      steps += 1
      const stateRecord = loadStateRecord(input.sessionId, spec.guard)
      const state = stateRecord.state
      if (spec.guard.blockedStages?.includes(state)) {
        const reason = blockedReason(stateRecord.facts)
        return finish("blocked", { code: "E_REVIEW_BLOCKED", message: blockedReason(stateRecord.facts) })
      }
      if (state === "done") {
        return finishControl({
          outcome: "answered",
          answer: "当前会话已完成，未重复执行。如需调整，请新建任务并说明要修改的范围。",
        })
      }
      if (assertKnownStage(spec.guard, state).length > 0) {
        return finish("failed", {
          code: "E_STATE_CORRUPT",
          message: `未知阶段 ${state}，已停止执行；请新建会话或从有效恢复点继续。`,
        })
      }
      const rendered = buildPrompt(spec, state, stateRecord.facts, input.input, transcript, contract, input.priorContextText ?? "", input.workspace, steps === 1, recoveryText)
      const allowed = allowedNames(spec, state)
      const stepTrace: AgentStepTrace = {
        index: steps,
        at: new Date().toISOString(),
        stateBefore: state,
        allowedTools: allowed,
        promptChars: rendered.text.length,
        promptSections: rendered.sections,
        ...(rendered.manifest ? { contextManifest: rendered.manifest } : {}),
        ...(process.env.DATAFORGE_TRACE_PROMPTS === "1" ? { prompt: rendered.text } : {}),
        rawResponse: "",
        responseChars: 0,
        llmDurationMs: 0,
        usage: null,
        parseOk: false,
        outcome: "pending",
      }
      trace.decisions.push(stepTrace)
      addPromptSections(promptTotals, rendered.sections)
      trace.prompt.totalChars += rendered.text.length
      trace.prompt.sections = promptTotals
      const stepStarted = Date.now()
      const settleStep = (outcome: AgentStepTrace["outcome"], rejection?: string): void => {
        stepTrace.outcome = outcome
        if (rejection) stepTrace.rejection = rejection
        stepTrace.stateAfter = loadStateRecord(input.sessionId, spec.guard).state
        stepTrace.durationMs = Date.now() - stepStarted
      }
      const llmStarted = Date.now()
      let completion: string | LlmCompletion
      try {
        completion = await gateway.complete({
          prompt: rendered.text,
          meta: {
            runId,
            agentId: spec.id,
            sessionId: input.sessionId,
            step: steps,
            state,
          },
          signal: input.signal,
        })
      } catch (error) {
        stepTrace.llmDurationMs = Date.now() - llmStarted
        const message = error instanceof Error ? error.message : String(error)
        settleStep("llm_failed", message)
        return finish("failed", {
          code: "E_LLM",
          message: error instanceof Error ? error.message : String(error),
        })
      }
      const text = typeof completion === "string" ? completion : completion.text
      stepTrace.rawResponse = String(sanitizeForLlm(text))
      stepTrace.responseChars = text.length
      stepTrace.llmDurationMs = Date.now() - llmStarted
      usage.llmCalls += 1
      if (typeof completion === "object" && completion.usage) {
        stepTrace.usage = normalizeUsage(completion.usage)
        addUsage(usage, stepTrace.usage)
      }
      emit("llm.completed", {
        runId,
        step: steps,
        state,
        durationMs: stepTrace.llmDurationMs,
        promptChars: stepTrace.promptChars,
        responseChars: stepTrace.responseChars,
        usage: stepTrace.usage,
      })
      const decision = parseDecision(text)
      stepTrace.parseOk = Boolean(decision)
      if (!decision) {
        parseFailures += 1
        const rejection = `无法解析为结构化决策：${preview(text)}`
        transcript.push(`助手返回了无法解析的响应：${preview(text)}`)
        if (parseFailures >= MAX_PARSE_FAILURES) {
          settleStep("parse_failed", rejection)
          return finish("blocked", { code: "E_LLM_STRUCTURED", message: "连续返回非法 JSON 决策" })
        }
        settleStep("parse_failed", rejection)
        continue
      }
      parseFailures = 0
      stepTrace.action = decision.action

      if (decision.action === "finish") {
        if (intent.intent === "explain") {
          const answer = decision.summary ?? "已根据当前可读证据完成说明"
          finalOutput = { kind: "answered", answer, state }
          settleStep("finish_accepted")
          // explain 不进入交付 finalize，也不写 done；只读工具取得的事实仍保留。
          return finishControl({
            outcome: "answered",
            answer,
            evidenceRefs: typeof stateRecord.facts.docPath === "string" ? [stateRecord.facts.docPath] : [],
            output: { state, facts: selectValidationFacts(stateRecord.facts) },
          })
        }
        if (intent.intent === "validate_only") {
          const validationOutput = {
            kind: "validation-report",
            summary: decision.summary ?? "验证完成",
            state,
            facts: selectValidationFacts(stateRecord.facts),
          }
          finalOutput = validationOutput
          settleStep("finish_accepted")
          // 同上：validate_only 只结束本轮验证，不推进/终结交付状态。
          return finishControl({ outcome: "answered", answer: decision.summary ?? "验证完成", output: validationOutput })
        }
        if (state !== "done") {
          settleStep("finish_rejected", `当前阶段 ${state} 尚未完成 finalize`)
          transcript.push(`finish 被拒绝：当前阶段 ${state} 尚未完成 finalize。请继续调用允许的工具。`)
          continue
        }
        finalOutput = finalOutput ?? { summary: decision.summary ?? "completed" }
        settleStep("finish_accepted")
        return finish("completed")
      }

      const toolName = decision.tool?.trim()
      stepTrace.tool = toolName
      stepTrace.toolInput = sanitizeForLlm(decision.input)
      if (!toolName) {
        settleStep("decision_rejected", "tool 决策缺少 tool 字段")
        transcript.push("tool 决策缺少 tool 字段。")
        continue
      }

      // 子 agent 派发：<parent>-dispatch 是 runner 虚拟工具，由代码递归执行子 agent，
      // 成功后通过 applyDispatch 推进父状态机（审查通过/回退/阻断都在这里硬编码）。
      const dispatchName = dispatchToolName(spec.id)
      if (toolName === dispatchName) {
        if (intent.intent === "validate_only") {
          const rejection = `validate_only 只允许只读加载与检查，不能调用 ${dispatchName}`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }
        const subAgents = spec.subAgents ?? []
        if (subAgents.length === 0 || !allowed.includes(dispatchName)) {
          const rejection = `当前状态 ${state} 不允许派发子智能体。`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }
        const dispatchEntry = spec.tools.find((item) => item.name === dispatchName)
        const parsedDispatch = dispatchEntry
          ? validateInput(dispatchEntry, decision.input)
          : { ok: false as const, message: "派发工具未注册" }
        if (!parsedDispatch.ok) {
          const rejection = `工具 ${dispatchName} 输入不合法：${parsedDispatch.message}`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }
        const dispatchInput = parsedDispatch.value as { agentId?: string; instruction?: unknown }
        const target = String(dispatchInput.agentId ?? "")
        if (!subAgents.includes(target)) {
          const rejection = `未知子智能体 ${target || "(空)"}；可用：${subAgents.join(", ")}`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }
        const targetWhitelist = allowedDispatchTargets(spec.guard, state)
        if (targetWhitelist && !targetWhitelist.includes(target)) {
          const rejection = `当前阶段 ${state} 只能派发：${targetWhitelist.join(", ")}；不能派发 ${target}。`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }

        const dispatchCallId = `subagent_${++dispatchSeq}`
        // 子 agent 上下文自动注入：由父 agent 的上下文管理器决定业务策略——
        // 从台账取历史（预算内时间线）→ select 按目标相关性筛选 → render 成提示词文本。
        // 如 A1→B1→A1：第二次的 A1 能看到 A1/B1 上一轮结论（怎么筛由各 agent 类的管理器定）。
        const manager = spec.contextManager ?? defaultContextManager
        const history = loadSubagentHistory(input.sessionId, spec.id)
        const priorContext = manager.select({
          target,
          instruction: dispatchInput.instruction,
          history,
          facts: stateRecord.facts,
        })
        const priorContextText = priorContext.length > 0 ? manager.render(priorContext) : ""
        stepTrace.callId = dispatchCallId
        stepTrace.history = {
          candidates: history.length,
          selected: priorContext.length,
          renderedChars: priorContextText.length,
          targets: priorContext.map((record) => record.agentId),
        }
        dispatches += 1
        emit("subagent.started", {
          runId,
          parentRunId: input.parentRunId ?? null,
          agentId: target,
          state,
          callId: dispatchCallId,
          priorRuns: priorContext.length,
          priorContextChars: priorContextText.length,
        })
        const subResult = await runCodedAgent({
          agentId: target,
          sessionId: `${input.sessionId}:${target}:${runToken}:${dispatchSeq}`,
          workspace: input.workspace,
          input: manager.buildInput({
            parentInput: input.input,
            instruction: dispatchInput.instruction,
            facts: stateRecord.facts,
          }),
          gateway,
          signal: input.signal,
          dataDir: input.dataDir,
          publishVersion: input.publishVersion,
          priorContextText,
          parentRunId: runId,
          depth: depth + 1,
          onEvent: (event) => emit("subagent.event", { agentId: target, callId: dispatchCallId, event: event.type }),
        })
        if (subResult.trace) {
          children.push(subResult.trace)
          addUsage(treeUsage, subResult.trace.treeUsage)
          stepTrace.childRunId = subResult.trace.runId
        }
        // 结论落库：由管理器提炼业务字段（distill），未提炼时按原文截断保留；
        // 成功与失败都记，失败原因对同一子 agent 的重试同样是上下文。
        const distilled = manager.distill({
          agentId: target,
          status: subResult.status,
          output: subResult.output,
          error: subResult.error ?? null,
        })
        recordSubagentRun(input.sessionId, {
          parentAgentId: spec.id,
          agentId: target,
          instruction: distilled?.instruction ?? dispatchInput.instruction,
          status: subResult.status,
          output: distilled
            ? distilled.output
            : subResult.status === "completed"
              ? subResult.output
              : (subResult.error ?? subResult.output ?? null),
        })
        emit("subagent.completed", {
          agentId: target,
          status: subResult.status,
          callId: dispatchCallId,
          output: summarize(JSON.stringify(subResult.output ?? subResult.error ?? null)),
        })
        const detail = truncate(JSON.stringify(subResult.output ?? subResult.error ?? null, null, 2), 8_000)
        stepTrace.resultChars = detail.length
        stepTrace.resultPreview = summarize(String(sanitizeForLlm(detail)))
        if (subResult.status !== "completed" || subResult.outcome?.outcome !== "completed") {
          const control = subResult.outcome?.outcome ?? subResult.status
          settleStep("dispatch_failed", `${control}: ${subResult.error?.message ?? "子 agent 未完成业务 finalize"}`)
          transcript.push(`子智能体 ${target} 返回 ${control}，不是业务审查/交付完成：\n${detail}\n父状态未推进；请根据原因补充信息、重试或改派。`)
          continue
        }
        const outcome = asRecord(subResult.output) ?? { summary: subResult.output }
        const nextState = applyDispatch(
          input.sessionId,
          spec.guard,
          { agentId: target, instruction: dispatchInput.instruction },
          outcome,
          { sessionId: input.sessionId, workspace: input.workspace, directory: input.workspace },
        )
        settleStep("dispatch_completed")
        if (nextState !== state) emit("state.entered", { state: nextState, from: state, via: dispatchName, runId })
        transcript.push(
          `子智能体 ${target} 返回（completed）：\n${detail}\n父状态：${state} → ${nextState}。${
            nextState === "blocked" ? "审查连续未通过，运行将阻断。" : "请继续当前状态允许的下一步。"
          }`,
        )
        continue
      }

      const entry = spec.tools.find((item) => item.name === toolName)
      if (!entry) {
        const rejection = `工具 ${toolName} 不存在；当前可用：${allowed.join(", ")}`
        settleStep("decision_rejected", rejection)
        transcript.push(rejection)
        continue
      }
      const parsedInput = validateInput(entry, decision.input)
      if (!parsedInput.ok) {
        const rejection = `工具 ${toolName} 输入不合法：${parsedInput.message}`
        settleStep("decision_rejected", rejection)
        transcript.push(rejection)
        continue
      }

      const callId = `call_${++callSeq}`
      stepTrace.callId = callId
      toolCalls += 1
      emit("tool.started", { runId, tool: toolName, state, input: sanitizeForLlm(decision.input ?? {}), callId })
      try {
        const result = await entry.definition.execute(parsedInput.value as never, toolContext(input))
        const textResult = typeof result === "string" ? result : JSON.stringify(result)
        stepTrace.resultChars = textResult.length
        stepTrace.resultPreview = summarize(String(sanitizeForLlm(textResult)))
        const classified = classifyToolResult(textResult, {
          check: spec.guard.checkTools?.includes(toolName),
          producesVerdict: spec.guard.checkTools?.includes(toolName),
        })
        if (classified.execution === "failed") {
          const failure = failureOf(textResult) ?? `${classified.code}: ${classified.message}`
          emit("tool.failed", {
            runId,
            tool: toolName,
            state,
            error: failure,
            callId,
            failureKind: classified.failureKind,
            retryable: classified.retryable,
          })
          settleStep("tool_failed", failure)
          transcript.push(`工具 ${toolName} 执行失败（${classified.failureKind ?? "permanent"}）：${failure}`)
          if (toolName === spec.guard.finalizeTool && classified.code === "E_STATE_FACTS") {
            const missing = Array.isArray(classified.raw.missing) ? classified.raw.missing.map(String) : []
            const target = recoverFinalizeFailure(state, missing)
            if (target) transcript.push(`已退回 ${target}：旧审查结论或范围证据失效，必须重新读取/审查当前产物。`)
          }
          continue
        }
        if (classified.verdict === "failed") {
          emit("tool.verdict", {
            runId,
            tool: toolName,
            state,
            verdict: classified.verdict,
            code: classified.code,
            callId,
          })
        }
        if (intent.intent === "validate_only" && isWriteToolName(toolName)) {
          const rejection = `validate_only 只允许只读加载与检查，不能调用 ${toolName}`
          settleStep("decision_rejected", rejection)
          transcript.push(rejection)
          continue
        }
        if (toolName === spec.guard.finalizeTool) {
          if (intent.intent === "validate_only") {
            const validationOutput = { kind: "validation-report", summary: "验证完成", payload: parseEnvelope(textResult) }
            finalOutput = validationOutput
            settleStep("tool_succeeded")
            // 验证运行不得写入业务 done：保持当前阶段与审查 facts。
            return finishControl({ outcome: "answered", answer: "验证完成", output: validationOutput })
          }
          const finalFacts = loadStateRecord(input.sessionId, spec.guard).facts
          const finalMissing = assertStageReady(spec.guard, state, finalFacts, true, input.workspace, { sessionId: input.sessionId })
          const submitted = parsedInput.value
          for (const hashKey of spec.guard.finalizeHashFacts ?? []) {
            if (typeof submitted[hashKey] !== "string" || typeof finalFacts[hashKey] !== "string") continue
            const normalize = (value: string): string => (value.startsWith("sha256:") ? value.slice(7) : value)
            if (normalize(submitted[hashKey] as string) !== normalize(finalFacts[hashKey] as string)) {
              finalMissing.push(`${hashKey}:output-mismatch`)
            }
          }
          if (finalMissing.length > 0) {
            const message = `finalize 缺少有效产物/审查证据：${finalMissing.join(", ")}`
            settleStep("finish_rejected", message)
            const recoveryStage = recoverFinalizeFailure(state, finalMissing)
            if (recoveryStage) {
              emit("state.entered", { state: recoveryStage, from: state, via: "finalize-hash-mismatch", runId })
              transcript.push(`${message}。已退回 ${recoveryStage}：请重新读取/审查当前产物，旧审查结论不得复用。`)
            } else {
              transcript.push(`${message}。请回到 review/修复阶段重新校验。`)
            }
            continue
          }
          const payload = parseEnvelope(textResult) ?? { summary: textResult }
          const contractIssues = validateOutput(contractAgentId, payload, contract)
          if (contractIssues.length > 0) {
            const message = `输出不符合服务端契约：${contractIssues.slice(0, 8).join("；")}`
            emit("tool.failed", { runId, tool: toolName, state, error: message, callId })
            settleStep("tool_failed", message)
            transcript.push(`finalize 被服务端契约拒绝：${message}。请修正后重新调用 ${toolName}。`)
            continue
          }
          markFinalized(input.sessionId, spec.guard)
          // 相对上一历史版本生成变更摘要，随最终输出交给宿主展示。
          let output: Record<string, unknown> = payload
          try {
            const docPath =
              (typeof submitted.artifactPath === "string" ? submitted.artifactPath : undefined) ??
              (typeof finalFacts.artifactPath === "string" ? finalFacts.artifactPath : undefined) ??
              (typeof finalFacts.docPath === "string" ? finalFacts.docPath : undefined)
            if (docPath) {
              const content = readTextFile(input.workspace, docPath)
              const changes = summarizeAgainstHistory({
                workspace: input.workspace,
                docPath,
                content,
                recordCurrent: true,
              }).changes
              output = { ...payload, changes }
            }
          } catch {
            output = payload
          }
          emit("tool.succeeded", { runId, tool: toolName, state, output: summarize(textResult), callId })
          emit("state.entered", { state: "done", from: state, runId })
          finalOutput = output
          settleStep("tool_succeeded")
          return finish("completed")
        }
        emit("tool.succeeded", { runId, tool: toolName, state, output: summarize(textResult), callId })
        settleStep("tool_succeeded")
        transcript.push(`工具 ${toolName} 返回：\n${truncate(textResult, entry.definition.maxResultChars ?? 8_000)}`)
        const next = loadStateRecord(input.sessionId, spec.guard).state
        if (next !== state) {
          emit("state.entered", { state: next, from: state, runId })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        emit("tool.failed", { runId, tool: toolName, state, error: message, callId })
        settleStep("tool_failed", message)
        transcript.push(`工具 ${toolName} 失败：${message}`)
      }
    }

    return finish("blocked", { code: "E_MAX_STEPS", message: `超过最大步数 ${MAX_STEPS}` })
  } finally {
    if (depth === 0) persistBrief("checkpoint")
    saveRunRecord(input, spec, events, trace)
  }

  function saveStageState(sessionId: string, agent: CodedAgentSpec, state: string, facts: Record<string, unknown>): void {
    // 通过 applyDispatch 的零推进等价入口会额外写 lastDispatch，因此直接复用
    // markFinalized 之外的状态存储在 state-guard 中并未导出；用同 agent 的
    // load+save 轻量封装由下方 import 的 replaceStageState 完成。
    replaceStageState(sessionId, agent.guard, state, facts)
  }

  /** finalize 证据失效：执行 agent 自己声明的回退策略，runner 不含业务阶段分支。 */
  function recoverFinalizeFailure(currentState: string, missing: string[]): string | null {
    const policy = spec.guard.recoverFinalize
    if (!policy) return null
    const record = loadStateRecord(input.sessionId, spec.guard)
    const recovery = policy(record.facts, missing, { workspace: input.workspace, sessionId: input.sessionId })
    if (!recovery || assertKnownStage(spec.guard, recovery.stage).length > 0) return null
    const facts = { ...record.facts }
    for (const key of recovery.clear ?? []) delete facts[key]
    Object.assign(facts, recovery.patch ?? {})
    saveStageState(input.sessionId, spec, recovery.stage, facts)
    emit("state.entered", { state: recovery.stage, from: currentState, via: "finalize-hash-mismatch", runId })
    return recovery.stage
  }

  function persistBrief(trigger: string): void {
    try {
      const record = loadStateRecord(input.sessionId, spec.guard)
      const facts = record.facts
      const objectiveKey = objectiveKeyOf({
        identity,
        agentId: spec.id,
        docPath: typeof facts.docPath === "string" ? facts.docPath : undefined,
        requirementIds: Array.isArray(facts.requirementIds) ? facts.requirementIds.map(String) : intent.scope.requirementIds as string[] | undefined,
        taskRef: JSON.stringify(intent.scope.taskRef ?? ""),
      })
      const budgets = parseBudgets(facts.reviewBudgets)
      const gates = spec.guard.reviewBudget?.gates ?? spec.guard.reviewGates ?? []
      for (const gate of gates) {
        if (!budgets[gate] && spec.guard.reviewBudget) {
          budgets[gate] = createReviewBudget({
            gate,
            budgetCycleKey: spec.guard.reviewBudget.cycleKey(gate, facts, objectiveKey),
            verdictScopeHash: spec.guard.reviewBudget.verdictScopeHash?.(facts) ?? "",
          })
        }
      }
      const issuesRaw = facts.lastReviewIssues ?? facts.lastCheckIssues ?? facts.lastPlanIssues
      const issues = Array.isArray(issuesRaw)
        ? issuesRaw.map((item) => {
            const issue = item && typeof item === "object" ? (item as Record<string, unknown>) : { message: String(item) }
            return {
              code: String(issue.code ?? "ISSUE"),
              gate: typeof issue.gate === "string" ? issue.gate : spec.guard.reviewGates?.[0],
              ownerStage: typeof issue.ownerStage === "string" ? issue.ownerStage : undefined,
              chapter: typeof issue.chapter === "number" ? issue.chapter : undefined,
              requirementIds: Array.isArray(issue.requirementIds) ? issue.requirementIds.map(String) : undefined,
              artifactHashes: issue.artifactHashes as Record<string, string> | undefined,
              repairAction: typeof issue.repair === "string" ? issue.repair : typeof issue.repairAction === "string" ? issue.repairAction : undefined,
              message: String(issue.message ?? ""),
              status: "open" as const,
            }
          })
        : []
      const artifacts = []
      const artifactPath =
        typeof facts.docPath === "string" ? facts.docPath : typeof facts.artifactPath === "string" ? facts.artifactPath : undefined
      if (artifactPath) artifacts.push({ kind: "doc", path: artifactPath, hash: String(facts.docHash ?? "") })
      if (Array.isArray(facts.files)) {
        for (const file of facts.files.slice(0, 100)) {
          if (file && typeof file === "object") {
            const item = file as Record<string, unknown>
            if (typeof item.path === "string") artifacts.push({ kind: "code", path: item.path, hash: String(item.hash ?? "") })
          }
        }
      }
      saveSessionBrief({
        source: {
          sessionId: input.sessionId,
          runId,
          parentSessionId: input.sessionId.includes(":") ? input.sessionId.split(":")[0] : undefined,
          agentId: spec.id,
          createdAt: startedAt,
          trigger,
        },
        identity,
        objectiveKey,
        runStatus:
          turnOutcome?.outcome === "completed"
            ? "completed"
            : turnOutcome?.outcome === "blocked"
              ? "blocked"
              : turnOutcome?.outcome === "failed"
                ? "failed"
                : turnOutcome && turnOutcome.outcome !== "completed"
                  ? "paused"
                  : trace.status === "completed"
                    ? "completed"
                    : trace.status === "blocked"
                      ? "blocked"
                      : trace.status === "failed"
                        ? "failed"
                        : "running",
        scope: intent.scope,
        intent: intent.intent,
        objective: intent.objective,
        phase: record.state,
        facts: sanitizeForLlm({
          ...facts,
          ...(facts.model ? { model: undefined } : {}),
          reviewBudgets: undefined,
        }) as Record<string, unknown>,
        reviewBudgets: budgets,
        artifacts,
        openIssues: issues,
        decisions: Array.isArray(facts.decisions) ? facts.decisions.map(String) : [],
        rejected: Array.isArray(facts.rejected) ? (facts.rejected as SessionBrief["rejected"]) : [],
        nextActions: typeof facts.nextActions === "string" ? [facts.nextActions] : [],
        stale: Boolean(facts.stale),
        staleReasons: Array.isArray(facts.staleReasons) ? facts.staleReasons.map(String) : [],
        omitted: {},
      })
    } catch {
      // brief 是恢复能力，不得阻断主流程。
    }
  }

  /** 记录候选编号映射；candidates 为空表示这是普通澄清，不解析编号。 */
  function askCandidateQuestion(question: string, candidates: Array<{ sourceSessionId: string; score: number; brief: SessionBrief }>): CodedAgentResult {
    const token = newResumeToken()
    if (candidates.length > 0) {
      const record = loadStateRecord(input.sessionId, spec.guard)
      const pending = {
        token,
        intent,
        createdAt: new Date().toISOString(),
        candidates: candidates.map((candidate) => ({
          sessionId: candidate.sourceSessionId,
          score: candidate.score,
          phase: candidate.brief.phase,
        })),
      }
      saveStageState(input.sessionId, spec, record.state, { ...record.facts, pendingIntent: pending })
    }
    return finishControl({
      outcome: "needs_input",
      question,
      resumeToken: token,
      candidates,
    })
  }

  function finishControl(outcome: TurnOutcome): CodedAgentResult {
    turnOutcome = outcome
    const mapped = controlResult(outcome)
    finalOutput = mapped.output
    trace.status = mapped.status
    trace.error = mapped.error
    const endedAt = new Date()
    trace.endedAt = endedAt.toISOString()
    trace.durationMs = endedAt.getTime() - startedMs
    trace.finalState = loadStateRecord(input.sessionId, spec.guard).state
    trace.steps = steps
    trace.toolCalls = toolCalls
    trace.dispatches = dispatches
    addUsage(treeUsage, usage)
    const result: CodedAgentResult = {
      status: mapped.status,
      output: mapped.output,
      error: mapped.error,
      events,
      steps,
      trace,
      outcome,
      intent,
      ...(recoveryInfo ? { recovery: recoveryInfo } : {}),
    }
    persistBrief(outcome.outcome === "blocked" ? "blocked" : "paused")
    emit(`run.${mapped.status}`, { runId, outcome: outcome.outcome, error: mapped.error ?? null })
    return result
  }

  function finish(
    status: "completed" | "blocked" | "failed",
    error?: { code: string; message: string },
  ): CodedAgentResult {
    const endedAt = new Date()
    trace.status = status
    trace.endedAt = endedAt.toISOString()
    trace.durationMs = endedAt.getTime() - startedMs
    trace.finalState = loadStateRecord(input.sessionId, spec.guard).state
    trace.output = finalOutput
    trace.error = error
    trace.steps = steps
    trace.toolCalls = toolCalls
    trace.dispatches = dispatches
    addUsage(treeUsage, usage)
    const outcome: TurnOutcome = status === "completed"
      ? { outcome: "completed", output: finalOutput, finalizedRunId: runId }
      : status === "blocked"
        ? { outcome: "blocked", errorCode: error?.code ?? "E_BLOCKED", state: trace.finalState ?? "blocked", unresolvedIssues: loadStateRecord(input.sessionId, spec.guard).facts.lastReviewIssues, reason: error?.message }
        : { outcome: "failed", error: error ?? { code: "E_FAILED", message: "运行失败" } }
    const result: CodedAgentResult = { status, output: finalOutput, error, events, steps, trace, outcome, intent, ...(recoveryInfo ? { recovery: recoveryInfo } : {}) }
    emit(`run.${status}`, {
      runId,
      parentRunId: input.parentRunId ?? null,
      error: error ?? null,
      output: finalOutput,
      steps,
      durationMs: trace.durationMs,
      usage,
      treeUsage,
    })
    return result
  }
}

function buildPrompt(
  spec: CodedAgentSpec,
  state: string,
  facts: Record<string, unknown>,
  input: unknown,
  transcript: string[],
  contract: ServerContract,
  priorContextText: string,
  workspace?: string,
  firstStep = false,
  recoveryText = "",
): {
  text: string
  sections: PromptSectionStats
  manifest?: {
    strategy: string
    totalChars: number
    omittedCount: number
    sections: import("./context-bundle").ContextSection[]
  }
} {
  const allowed = allowedNames(spec, state)
  const tools = spec.tools
    .filter((entry) => allowed.includes(entry.name))
    .map((entry) => {
      let schema = "{}"
      try {
        schema = JSON.stringify(z.toJSONSchema(z.object(entry.definition.args), { target: "draft-07", io: "input" }))
      } catch {
        schema = "{}"
      }
      return `### ${entry.name}\n${entry.definition.description}\ninput schema: ${schema}`
    })
    .join("\n\n")
  const stateSection = [
    "## 当前状态",
    `${state}${spec.guard.labels?.[state] ? `（${spec.guard.labels[state]}）` : ""}`,
    ...(spec.guard.notes?.[state] ? [spec.guard.notes[state]] : []),
  ].join("\n")
  const mainStrategy = spec.contextManager?.main
  const omittedFactKeys = new Set(mainStrategy?.omitFactKeys ?? [])
  const promptFacts = sanitizeFacts(
    Object.fromEntries(Object.entries(facts).filter(([key]) => !omittedFactKeys.has(key))),
  )
  const factsSection = [
    "## 已记录事实（来自已成功的工具与子 agent 结论）",
    JSON.stringify(promptFacts, null, 2),
  ].join("\n")
  let stageContextText = ""
  let contextManifest: {
    strategy: string
    totalChars: number
    omittedCount: number
    sections: import("./context-bundle").ContextSection[]
  } | undefined
  if (mainStrategy) {
    try {
      const strategyInput = { state, facts, input, workspace }
      const bundle = firstStep && mainStrategy.buildInitialContext
        ? mainStrategy.buildInitialContext(strategyInput)
        : mainStrategy.buildStageContext(strategyInput)
      stageContextText = renderContextBundle(bundle)
      contextManifest = {
        strategy: spec.contextManager?.id ?? spec.id,
        totalChars: bundle.totalChars,
        omittedCount: bundle.omittedCount,
        sections: bundle.sections,
      }
    } catch (error) {
      // 上下文选择失败不能阻断主流程：退回 facts，并在清单里显式记录。
      const message = error instanceof Error ? error.message : String(error)
      stageContextText = `## 阶段上下文\n（选择失败，已退回完整 facts 摘要：${message}）`
      contextManifest = { strategy: `${spec.contextManager?.id ?? spec.id}:error`, totalChars: 0, omittedCount: 0, sections: [] }
    }
  }
  const priorSection = priorContextText
    ? [
        "## 历史子 agent 执行结论（同父会话自动注入）",
        "以下是本父会话此前派发各子 agent（含你自己与兄弟 agent）的指令与结论，按时间排列；与当前任务相关时直接引用，不要重复劳动。",
        priorContextText,
      ].join("\n")
    : ""
  const allowedSection = ["## 本状态允许的工具", allowed.length > 0 ? allowed.join(", ") : "（仅 finalize）"].join("\n")
  const toolsSection = ["## 工具清单", tools || "（无）"].join("\n")
  const inputSection = ["## 用户输入", JSON.stringify(input, null, 2)].join("\n")
  const transcriptSection = [
    "## 已完成步骤",
    transcript.length > 0 ? transcript.map((line, index) => `[${index + 1}] ${line}`).join("\n\n") : "（无）",
  ].join("\n")
  const protocolSection = [
    "## 决策协议",
    "你运行在宿主的结构化决策循环中，不是 opencode 原生工具调用循环：禁止发起任何原生 tool call / function call；即使运行环境显示同名工具，也不要直接调用。",
    "要调用工具时，只在回复正文中返回一个 JSON 对象，不要 Markdown 或解释，由宿主执行：",
    '{"action":"tool","tool":"工具名","input":{...}}',
    '或 {"action":"finish","summary":"..."}（仅在 finalize 已成功后）',
    "工具必须来自「本状态允许的工具」；越阶段调用会被代码拒绝。",
  ].join("\n")
  const contractSection = contractPrompt(contract)
  const sections: PromptSectionStats = {
    system: spec.prompt.length,
    state: stateSection.length,
    facts: factsSection.length,
    stageContext: stageContextText.length,
    priorContext: priorSection.length,
    allowedTools: allowedSection.length,
    toolSchemas: toolsSection.length,
    contract: contractSection.length,
    input: inputSection.length,
    transcript: transcriptSection.length,
    protocol: protocolSection.length,
  }
  // 按缓存友好度排列：稳定内容在前，随状态变化的工具清单其次，易变内容最后。
  // provider 的 prefix cache 从第一个不同 token 起失效，state/facts/transcript
  // 每步都可能变化，放在前部会让后面的工具 schema 与契约无法复用缓存。
  const text = [
    spec.prompt,
    "",
    contractSection,
    "",
    protocolSection,
    "",
    allowedSection,
    "",
    toolsSection,
    "",
    stateSection,
    "",
    factsSection,
    ...(stageContextText ? ["", stageContextText] : []),
    ...(recoveryText ? ["", recoveryText] : []),
    ...(priorSection ? ["", priorSection] : []),
    "",
    inputSection,
    "",
    transcriptSection,
  ].join("\n")
  return { text, sections, ...(contextManifest ? { manifest: contextManifest } : {}) }
}

function allowedNames(spec: CodedAgentSpec, state: string): string[] {
  if (state === "done") return []
  if (assertKnownStage(spec.guard, state).length > 0) return []
  const allowed = spec.guard.allowed[state]
  // 未知/未声明阶段默认不暴露任何工具，避免 prompt 诱导与 guard 不一致。
  const names = allowed ? [...allowed] : []
  const finalizeStages = spec.guard.finalizeStages ?? [spec.guard.finalStage]
  // 子 agent 的 allowed 通常只列取证工具；finalize 由 finalizeStages 单独授权，
  // 这里必须补进提示词，否则模型看不到 finalize 的 schema。
  if (finalizeStages.includes(state) && !names.includes(spec.guard.finalizeTool)) {
    names.push(spec.guard.finalizeTool)
  }
  return names
}

function validateInput(
  entry: { name: string; definition: { args: z.ZodRawShape } },
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  try {
    const schema = z.object(entry.definition.args)
    return { ok: true, value: schema.parse(input ?? {}) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

function toolContext(input: RunCodedAgentInput): ToolContext {
  return {
    sessionID: input.sessionId,
    messageID: "",
    directory: input.workspace,
    worktree: input.workspace,
    input: input.input,
    signal: input.signal,
  }
}

function parseDecision(text: string): z.infer<typeof DecisionSchema> | null {
  const json = firstBalancedObject(text) ?? text.trim()
  try {
    const parsed = DecisionSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function firstBalancedObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

function parseEnvelope(text: string): unknown {
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const { ok: _ok, ...rest } = parsed as Record<string, unknown>
      return rest
    }
    return parsed
  } catch {
    return null
  }
}

/**
 * 工具返回 `{ok:false}` 时按失败处理，不能推进状态或触发 finalize。
 *
 * 修复循环依赖失败详情：docs-validate 的 issues、code-check 的 issues、
 * data-validate 的 errors、状态闸的 expected/current 都必须带回去，
 * 否则模型只能盲目重试。按优先级拼装，整包 JSON 兜底。
 */
function failureOf(text: string): string | null {
  let parsed: Record<string, unknown> | undefined
  try {
    const value = JSON.parse(text) as unknown
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>
    }
  } catch {
    return null
  }
  if (!parsed || parsed.ok !== false) return null
  const code = String(parsed.code ?? "E_TOOL_FAILED")
  const message = String(parsed.message ?? "工具执行失败")
  const detailKeys = [
    "issues",
    "errors",
    "gaps",
    "warnings",
    "expected",
    "missing",
    "requirements",
    "hint",
    "next",
    "current",
  ]
  const details: string[] = []
  for (const key of detailKeys) {
    const value = parsed[key]
    if (value === undefined || value === null) continue
    const text2 = JSON.stringify(value)
    if (text2 && text2 !== "[]" && text2 !== "{}" && text2 !== '""') {
      details.push(`${key}=${text2.length > 800 ? `${text2.slice(0, 800)}…` : text2}`)
    }
  }
  const detail = details.length > 0 ? `；${details.join("；")}` : details.length === 0 && message === "工具执行失败" ? `；detail=${truncate(text, 1_200)}` : ""
  return `${code}: ${message}${detail}`
}

function saveRunRecord(
  input: RunCodedAgentInput,
  spec: CodedAgentSpec,
  events: CodedEvent[],
  trace: AgentExecutionTrace,
): void {
  if (!input.dataDir) return
  try {
    const dir = path.join(input.dataDir, "runs")
    fs.mkdirSync(dir, { recursive: true })
    // 每个 agent run（含子 agent）独立一个文件；父 run 的 trace.children 还带有子树，
    // 便于直接打开父文件分析编排，子文件则用于单会话定位。
    const record = {
      id: trace.runId,
      schemaVersion: 2,
      agentId: spec.id,
      parentRunId: trace.parentRunId,
      depth: trace.depth,
      sessionId: input.sessionId,
      workspace: input.workspace,
      status: trace.status,
      steps: trace.steps,
      toolCalls: trace.toolCalls,
      dispatches: trace.dispatches,
      startedAt: trace.startedAt,
      endedAt: trace.endedAt,
      durationMs: trace.durationMs,
      usage: trace.usage,
      treeUsage: trace.treeUsage,
      input: input.input,
      output: trace.output,
      error: trace.error ?? null,
      trace,
      events,
      createdAt: trace.startedAt,
    }
    // 递归脱敏整个 run 文档（含 trace.children/events/rawResponse/toolInput），
    // 不能只脱敏顶层 input；先序列化再解析可覆盖嵌套副本。
    const safeRecord = sanitizeForLlm(record)
    fs.writeFileSync(path.join(dir, `${trace.runId}.json`), `${JSON.stringify(safeRecord, null, 2)}\n`)
  } catch {
    // 记录失败不影响对话。
  }
}

function emptyUsageTotal(): AgentUsageTotal {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    cost: 0,
    messages: 0,
    llmCalls: 0,
    available: false,
    messageIds: [],
  }
}

function normalizeUsage(usage: Partial<LlmUsage>): LlmUsage {
  const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
  return {
    input: number(usage.input),
    output: number(usage.output),
    reasoning: number(usage.reasoning),
    cacheRead: number(usage.cacheRead),
    cacheWrite: number(usage.cacheWrite),
    total: number(usage.total),
    cost: number(usage.cost),
    messages: number(usage.messages),
    modelId: usage.modelId ?? null,
    providerId: usage.providerId ?? null,
    messageIds: Array.isArray(usage.messageIds) ? usage.messageIds : [],
  }
}

function addUsage(target: AgentUsageTotal, source: LlmUsage | AgentUsageTotal): void {
  target.input += source.input
  target.output += source.output
  target.reasoning += source.reasoning
  target.cacheRead += source.cacheRead
  target.cacheWrite += source.cacheWrite
  target.total += source.total
  target.cost += source.cost
  target.messages += source.messages
  if ("llmCalls" in source) {
    target.llmCalls += source.llmCalls
    target.available ||= source.available
  } else {
    // 每次 LLM 请求的 llmCalls 由调用点统一 +1；这里只累计宿主上报的真实 token。
    target.available = true
  }
  if (source.messageIds?.length) {
    target.messageIds = [...(target.messageIds ?? []), ...source.messageIds]
  }
}

function emptyPromptSections(): PromptSectionStats {
  return {
    system: 0,
    state: 0,
    facts: 0,
    stageContext: 0,
    priorContext: 0,
    allowedTools: 0,
    toolSchemas: 0,
    contract: 0,
    input: 0,
    transcript: 0,
    protocol: 0,
  }
}

function addPromptSections(target: PromptSectionStats, source: PromptSectionStats): void {
  for (const key of Object.keys(target) as Array<keyof PromptSectionStats>) {
    target[key] += source[key]
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** 进展游标/重复动作属于运行时内部事实，不注入提示词，避免干扰模型判断。 */
const INTERNAL_FACT_KEYS = new Set([
  "progressArtifacts",
  "noProgress",
  "repeatAction",
  "wroteSinceStart",
  "lastReadDocHash",
])

/** 注入提示词的 facts 做体积约束，避免审查问题把上下文撑爆。 */
function sanitizeFacts(facts: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, rawValue] of Object.entries(facts)) {
    if (INTERNAL_FACT_KEYS.has(key)) continue
    const value = sanitizeForLlm(rawValue)
    const text = JSON.stringify(value)
    if (text && text.length > 6_000) {
      out[key] = `${text.slice(0, 6_000)}…[truncated]`
    } else {
      out[key] = value
    }
  }
  return out
}

function selectValidationFacts(facts: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(facts.docPath ? { docPath: facts.docPath } : {}),
    ...(facts.docHash ? { docHash: facts.docHash } : {}),
    ...(facts.lastReviewIssues ? { issues: facts.lastReviewIssues } : {}),
    ...(facts.lastCheck ? { check: facts.lastCheck } : {}),
    ...(facts.lastPlanIssues ? { planIssues: facts.lastPlanIssues } : {}),
  }
}

function controlResult(outcome: TurnOutcome): {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
} {
  switch (outcome.outcome) {
    case "completed":
      return { status: "completed", output: outcome.output }
    case "answered":
      return { status: "completed", output: { kind: "answered", answer: outcome.answer, evidenceRefs: outcome.evidenceRefs ?? [], ...(outcome.output ? { report: outcome.output } : {}) } }
    case "handed_off":
      return { status: "completed", output: { kind: "handed_off", handoff: outcome.handoff } }
    case "needs_input":
      return { status: "blocked", output: { kind: "needs_input", question: outcome.question, candidates: outcome.candidates ?? [], resumeToken: outcome.resumeToken } }
    case "unsupported":
      return { status: "failed", error: { code: "E_UNSUPPORTED", message: outcome.reason }, output: { kind: "unsupported", missingCapability: outcome.missingCapability } }
    case "blocked":
      return { status: "blocked", error: { code: outcome.errorCode, message: outcome.reason ?? outcome.errorCode }, output: outcome.unresolvedIssues }
    case "failed":
      return { status: "failed", error: outcome.error }
    case "cancelled":
      return { status: "blocked", error: { code: "E_CANCELLED", message: "运行已取消" } }
  }
}

function blockedReason(facts: Record<string, unknown>): string {
  const issues = facts.lastReviewIssues
  if (Array.isArray(issues) && issues.length > 0) {
    const messages = issues
      .slice(0, 8)
      .map((issue) => {
        const item = issue as Record<string, unknown>
        return `${String(item.code ?? "ISSUE")}: ${String(item.message ?? "")}`
      })
      .join("；")
    return `审查连续未通过，流程已阻断。最后一轮问题：${messages}`
  }
  return "审查连续未通过，流程已阻断；请查看 lastReviewIssues。"
}

function summarize(text: string): unknown {
  return text.length <= 2_000 ? text : `${text.slice(0, 2_000)}…`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated]`
}

function preview(text: string): string {
  return text.length <= 300 ? text : `${text.slice(0, 300)}…`
}
