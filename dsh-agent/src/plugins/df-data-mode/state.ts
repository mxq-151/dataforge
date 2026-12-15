import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { onSessionRelease } from "../../sdk/session-lifecycle"
import { resolveDiscoveredPublishVersion, resolveRequestedPublishVersion } from "../../sdk/publish-version"
import type { SessionRuntime } from "../../runtime/session-runtime"
import type { SqlObjectiveRequestVO, SqlObjectiveStatus } from "../../core/gateway/client"

export type ObjectiveStatus = SqlObjectiveStatus

export interface ObjectiveCandidate {
  assetId: string
  entityType: string
  name?: string | null
  matchedBy?: string
}

export interface UnsupportedMetricGap {
  metric: string
  checkedAt: string
  publishVersion?: number
  candidates: ObjectiveCandidate[]
  missingSources: string[]
}

export interface ObjectiveSourceAssessment {
  status?: ObjectiveStatus
  checkedAt: string
  publishVersion?: number
  candidates: ObjectiveCandidate[]
  missingSources: string[]
  weakHitCount?: number
  exactMetric?: { assetId: string; name?: string | null }
  scope?: Record<string, unknown>
  limitation?: string
  error?: string
  [key: string]: unknown
}

export interface ObjectiveActivationEvidence {
  action: "continue" | "switch" | "add" | "general_query"
  turnId: string
  evidenceText: string
  messageId: string
  sourceTurnId: string
  registeredAt: string
}

export interface SessionObjective {
  objectiveId: string
  /** 最近一次模型抽取的目标原文；原始证据在 userMessageEvidence 中保留。 */
  targetRaw: string
  targetKey: string
  targetConceptId?: string
  targetAssetId?: string
  /** 已由用户原话或钉版资产核实、可用于后续 continue 对应的正式名称/别名。 */
  targetNames?: string[]
  status: ObjectiveStatus
  /** suspended 前的核查状态，继续原目标时恢复，避免丢失 unsupported 证据。 */
  suspendedFromStatus?: ObjectiveStatus
  sourceTurnId: string
  userMessageEvidence: string
  userMessageId: string
  userMessageText?: string
  publishVersion?: number
  sourceAssessment?: ObjectiveSourceAssessment
  policyId?: string
  policyVersion?: number | string
  lastCheckedAt?: string
  lastAttemptAt?: string
  activatedTurnId?: string
  lastActiveTurnId?: string
  activationHistory: ObjectiveActivationEvidence[]
}

export interface UserMessageRecord {
  messageId: string
  /** 事件序号；测试/宿主未提供时为 undefined。 */
  seq?: number
  /** dsh 持久事件中的数字 turn，仅作无法映射 DataForge turnId 时的来源标识。 */
  dshTurn?: number
  /** 已能与 DataForge turnId 关联时的当前轮标识。 */
  turnId?: string
  sourceTurnId: string
  text: string
  observedAt: string
}

export interface GeneralQueryRegistration {
  turnId: string
  evidenceText: string
  messageId: string
  sourceTurnId: string
  registeredAt: string
}

/** 跨 turn 保留的待回答澄清：保存服务端 clarificationId、会话与选项，供下一轮恢复回答。 */
export interface PendingClarification {
  clarificationId: string
  sessionContextId: string
  turnId: string
  sourceType?: string
  sourceAnalysisId?: string | null
  questionCode?: string | null
  term?: string | null
  ambiguityType?: string | null
  options: Array<Record<string, unknown>>
  multiSelect: boolean
  objectiveId?: string | null
  objectiveRevision?: number | null
  planId?: string | null
  planVersion?: number | null
  planHash?: string | null
  expiresAt?: string | null
  createdAt?: string | null
}

export interface BackendObjectiveState {
  objectiveId: string
  /** 服务端当前目标修订；每次 transition 自增。 */
  revision: number
  status: string
  gateStatus?: string
  /** 当前修订绑定的已确认计划。 */
  planId?: string
  planVersion?: number
  planHash?: string
  planStatus?: string
  planRevision?: number
  /** 已在该 objectiveRevision 上写入 user_confirmed 记录。 */
  confirmedRevisions: number[]
}

/**
 * 当前 turn 对应的服务端权威查询会话（sessionContextId）。
 * 后端会话固定绑定 turnId/publishVersion/datasource，因此新 turn 或换版/换数据源时重建。
 */
export interface BackendClosureState {
  turnId: string
  publishVersion: number
  datasource: string
  sessionId: string
  contextId: string
  mode: "objectives" | "general_query"
  objectives: Map<string, BackendObjectiveState>
}

export interface PreparedTargetState {
  objectiveId: string
  objectiveRevision: number
  targetRaw: string
  status: string
  metricId?: string | null
  conceptId?: string | null
  metricName?: string | null
  fromFields?: string[]
  planId: string
  planVersion: number
  planHash: string
  planStatus: string
  decision: string
  warnings?: string[]
}

export interface PreparedQueryState {
  turnId: string
  publishVersion: number
  datasource: string
  sessionContextId: string
  status: string
  evidenceText: string
  targets: PreparedTargetState[]
}

export interface DataRunState {
  turnId: string
  /** 同一会话内连续因 error 级 issue 被拒的次数（成功执行后清零）。 */
  consecutiveRejections: number
  /** 会话内钉定的发布版。 */
  pinnedPublishVersion?: number
  /** 跨 turn 保留的目标记录；是否参与本轮分析由 activatedTurnId/status 决定。 */
  objectives: Map<string, SessionObjective>
  /** 当前 turn 的后端闭环会话绑定（懒加载；不跨 turn 复用）。 */
  backend?: BackendClosureState
  /** data_prepare_query 的一次准备结果；仅当 turn/publishVersion/datasource 一致时复用。 */
  prepared?: PreparedQueryState
  /** 从 dsh 会话事件流读取的直接用户消息，作为唯一可校验证据来源。 */
  userMessages: UserMessageRecord[]
  currentUserMessage?: UserMessageRecord
  /** 已读到的最大用户消息事件序号，用于区分新 turn 的新消息。 */
  lastObservedMessageSeq?: number
  userMessageSource: "session-events" | "unavailable"
  turnMode?: "objectives" | "general_query"
  generalQuery?: GeneralQueryRegistration
  /** 待回答澄清；跨 turn 保留，供 review/clarify 用户回答后恢复（按 id 去重，最多保留最近若干条）。 */
  pendingClarifications: PendingClarification[]
  /**
   * @deprecated 仅保留 unsupported 目标的诊断索引；SQL 门禁不再依据它决定是否调用分析。
   * 新代码请使用 objectives。
   */
  unsupportedMetrics: Map<string, UnsupportedMetricGap>
}

const sessionStates = new Map<string, DataRunState>()

onSessionRelease(({ acpSessionId, dataforgeSessionId }) => {
  if (acpSessionId) sessionStates.delete(`agent:${acpSessionId}`)
  if (dataforgeSessionId) sessionStates.delete(`df:${dataforgeSessionId}`)
})

export const REPAIR_LIMIT = 3

function stateKey(agent?: AgentLike): string {
  const context = sessionContextForAgent(agent)
  if (context) return `df:${context.dataforgeSessionId}`
  return `agent:${agentSessionId(agent) ?? "local"}`
}

/** 新用户轮次（turnId 变化）清零修复计数；钉定版本与目标档案跨轮保留。 */
export function requestedVersion(
  agent: AgentLike | undefined,
  state: DataRunState,
  runtime: SessionRuntime,
  argumentVersion?: number,
): number | undefined {
  return resolveRequestedPublishVersion({
    lockedVersion: sessionContextForAgent(agent)?.publishVersion,
    pinnedVersion: state.pinnedPublishVersion ?? runtime.publishVersion,
    argumentVersion,
  })
}

export function rememberDiscoveredVersion(
  agent: AgentLike | undefined,
  state: DataRunState,
  runtime: SessionRuntime,
  backendVersion?: number | null,
  requestedFallback?: number,
): number | undefined {
  const version = resolveDiscoveredPublishVersion({
    lockedVersion: sessionContextForAgent(agent)?.publishVersion,
    currentVersion: state.pinnedPublishVersion ?? runtime.publishVersion ?? requestedFallback,
    backendVersion,
  })
  if (sessionContextForAgent(agent)?.publishVersion === undefined && typeof version === "number") {
    state.pinnedPublishVersion = version
    runtime.publishVersion = version
  }
  if (state.backend && typeof version === "number" && state.backend.publishVersion !== version) {
    // 服务端会话固定发布版；换版必须重新创建会话与目标/计划绑定。
    state.backend = undefined
  }
  return version
}

function suspendForNewTurn(objective: SessionObjective): void {
  if (objective.status !== "suspended") {
    objective.suspendedFromStatus = objective.status
    objective.status = "suspended"
  }
  if (objective.activatedTurnId !== undefined) {
    objective.lastActiveTurnId = objective.activatedTurnId
    objective.activatedTurnId = undefined
  }
}

function blankState(turnId: string, contextVersion?: number): DataRunState {
  return {
    turnId,
    consecutiveRejections: 0,
    objectives: new Map(),
    pendingClarifications: [],
    userMessages: [],
    userMessageSource: "unavailable",
    unsupportedMetrics: new Map(),
    ...(contextVersion !== undefined ? { pinnedPublishVersion: contextVersion } : {}),
  }
}

export function dataState(agent?: AgentLike): DataRunState {
  const context = sessionContextForAgent(agent)
  const key = stateKey(agent)
  const turnId = context?.turnId ?? "local"
  const existing = sessionStates.get(key)
  if (!existing) {
    const next = blankState(turnId, context?.publishVersion)
    sessionStates.set(key, next)
    return next
  }
  if (existing.turnId !== turnId) {
    // 历史目标和证据保留，只结束它们对新轮次的激活状态。
    for (const objective of existing.objectives.values()) suspendForNewTurn(objective)
    existing.turnId = turnId
    existing.consecutiveRejections = 0
    existing.currentUserMessage = undefined
    existing.turnMode = undefined
    existing.generalQuery = undefined
    // 后端查询会话固定绑定 turnId：新 turn 必须重新建立会话/目标/计划绑定。
    existing.backend = undefined
    existing.prepared = undefined
    if (context?.publishVersion !== undefined) existing.pinnedPublishVersion = context.publishVersion
  }
  return existing
}

interface RawSessionEvent {
  type?: unknown
  seq?: unknown
  data?: unknown
}

function readSessionEvents(agent?: AgentLike): { available: boolean; events: RawSessionEvent[] } {
  const session = (agent as { session?: {
    snapshotEvents?: () => unknown
    ownEvents?: () => unknown
  } } | undefined)?.session
  if (!session) return { available: false, events: [] }
  try {
    let raw: unknown
    if (typeof session.snapshotEvents === "function") raw = session.snapshotEvents()
    else if (typeof session.ownEvents === "function") raw = session.ownEvents()
    else return { available: false, events: [] }
    if (!Array.isArray(raw)) return { available: false, events: [] }
    return { available: true, events: raw as RawSessionEvent[] }
  } catch {
    // 某些宿主只暴露只读投影或禁止同步读取；此时按“无可靠原文”处理，绝不接受模型自述。
    return { available: false, events: [] }
  }
}

function messageText(data: Record<string, unknown>): string {
  if (typeof data.text === "string") return data.text
  if (!Array.isArray(data.content)) return ""
  return data.content
    .map(block => {
      if (typeof block === "string") return block
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        return (block as Record<string, unknown>).text as string
      }
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

/**
 * 从 dsh 持久 user/message 事件保存用户原文。只接收 source.kind=user 的直接消息，
 * 排除 agent.inject 等合成上下文；没有事件流时明确标记 unavailable。
 */
export function observeUserMessages(agent: AgentLike | undefined, state: DataRunState): void {
  const { available, events } = readSessionEvents(agent)
  if (!available) {
    state.userMessageSource = "unavailable"
    return
  }
  state.userMessageSource = "session-events"
  const existingById = new Map(state.userMessages.map(message => [message.messageId, message]))
  const extracted: UserMessageRecord[] = []
  let dshTurn: number | undefined
  let maxSeq = state.lastObservedMessageSeq

  for (const event of events) {
    if (event.type === "turn/start") {
      const turn = (event.data as Record<string, unknown> | undefined)?.turn
      if (typeof turn === "number") dshTurn = turn
      continue
    }
    if (event.type !== "user/message") continue
    const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : undefined
    if (!data || data.role !== "user") continue
    const source = data.source as Record<string, unknown> | undefined
    if (source?.kind !== undefined && source.kind !== "user") continue
    const text = messageText(data)
    if (!text) continue
    const seq = typeof event.seq === "number" ? event.seq : undefined
    const messageId = String(data.id ?? (seq !== undefined ? `event:${seq}` : `user:${extracted.length}`))
    const previous = existingById.get(messageId)
    const sourceTurnId = previous?.sourceTurnId
      ?? (dshTurn !== undefined ? `dsh-turn:${dshTurn}` : seq !== undefined ? `session-event:${seq}` : messageId)
    extracted.push({
      messageId,
      ...(seq !== undefined ? { seq } : {}),
      ...(dshTurn !== undefined ? { dshTurn } : {}),
      ...(previous?.turnId !== undefined ? { turnId: previous.turnId } : {}),
      sourceTurnId,
      text,
      observedAt: previous?.observedAt ?? new Date().toISOString(),
    })
    if (seq !== undefined) maxSeq = Math.max(maxSeq ?? -1, seq)
  }

  const previousCurrent = state.currentUserMessage
  const newMessages = extracted.filter(message =>
    message.seq !== undefined && (state.lastObservedMessageSeq === undefined || message.seq > state.lastObservedMessageSeq),
  )
  const latestNew = newMessages.at(-1)
  let current = previousCurrent?.turnId === state.turnId ? previousCurrent : undefined
  if (latestNew) {
    // 同一 DataForge turn 内用户追加消息时，最新直接消息才是 general_query/switch 的当前证据；
    //  earlier 消息若已标记同一 turnId，仍可作为 add/continue 的补充证据。
    current = latestNew
  } else if (!current && state.lastObservedMessageSeq === undefined && extracted.length > 0) {
    current = extracted.at(-1)
  }
  if (current) {
    current.turnId = state.turnId
    const stored = extracted.find(message => message.messageId === current?.messageId)
    if (stored) {
      stored.turnId = state.turnId
      stored.sourceTurnId = state.turnId
      current = stored
    }
  }
  // 同一 DataForge turn 内可能存在多条直接用户消息（例如补充要求）；
  // 它们都可作为本轮证据，但跨轮相同文本仍需显式消歧。
  if (dshTurn !== undefined) {
    for (const message of extracted) {
      if (message.dshTurn === dshTurn) message.turnId = state.turnId
    }
  }
  state.currentUserMessage = current
  state.userMessages = extracted
  state.lastObservedMessageSeq = maxSeq
}

export interface EvidenceQuery {
  evidenceText: string
  /** switch/add/general_query 必须指向当前轮；continue 可引用历史消息。 */
  currentOnly?: boolean
  evidenceTurnId?: string
  evidenceMessageId?: string
}

export type EvidenceVerification =
  | { ok: true; message: UserMessageRecord; evidenceText: string }
  | { ok: false; code: string; message: string; matchCount?: number }

export function verifyUserEvidence(state: DataRunState, query: EvidenceQuery): EvidenceVerification {
  const evidenceText = query.evidenceText.trim()
  if (!evidenceText) {
    return { ok: false, code: "OBJECTIVE_EVIDENCE_REQUIRED", message: "必须提供用户原始消息的非空 evidenceText；不能仅凭 objectiveId、purpose 或 SQL 改变目标。" }
  }
  if (state.userMessageSource !== "session-events") {
    return {
      ok: false,
      code: "USER_MESSAGE_EVIDENCE_UNAVAILABLE",
      message: "当前工具上下文没有可验证的用户原始消息，无法登记或切换目标；请向用户澄清并在下一轮由宿主提供真实消息事件。",
    }
  }
  let candidates = state.userMessages.filter(message => message.text.includes(evidenceText))
  if (query.currentOnly) {
    if (!state.currentUserMessage) {
      return { ok: false, code: "CURRENT_USER_MESSAGE_UNAVAILABLE", message: "未读取到本轮用户原始消息，不能据此新增、切换或登记 general_query；请要求用户明确复述问题。" }
    }
    const currentMessageId = state.currentUserMessage.messageId
    const inCurrent = candidates.filter(message => message.messageId === currentMessageId)
    // 最新消息包含 evidenceText 时它是最明确的当前证据；否则仍允许引用本 turn 较早的补充消息。
    candidates = inCurrent.length > 0
      ? inCurrent
      : candidates.filter(message => message.turnId === state.turnId
          || message.messageId === currentMessageId)
  }
  if (query.evidenceMessageId) {
    candidates = candidates.filter(message => message.messageId === query.evidenceMessageId)
  }
  if (query.evidenceTurnId) {
    candidates = candidates.filter(message =>
      message.turnId === query.evidenceTurnId || message.sourceTurnId === query.evidenceTurnId,
    )
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      code: "OBJECTIVE_EVIDENCE_NOT_FOUND",
      message: "evidenceText 不是当前或已保存历史用户消息的精确子串；目标未改变。请引用用户原话，不得根据 SQL 或准备执行的查询伪造切换依据。",
    }
  }
  const uniqueMessages = new Map(candidates.map(message => [message.messageId, message]))
  if (uniqueMessages.size > 1) {
    return {
      ok: false,
      code: "OBJECTIVE_EVIDENCE_AMBIGUOUS",
      matchCount: uniqueMessages.size,
      message: "evidenceText 匹配多条用户消息，无法唯一确定所指轮次；请用 evidenceTurnId/evidenceMessageId 消歧或向用户澄清。目标未改变。",
    }
  }
  return { ok: true, message: candidates[0], evidenceText }
}

export function objectiveSourceTurnId(message: UserMessageRecord, state: DataRunState): string {
  if (message.turnId === state.turnId || message.messageId === state.currentUserMessage?.messageId) return state.turnId
  return message.turnId ?? message.sourceTurnId
}

export function activateObjective(objective: SessionObjective, turnId: string): void {
  if (objective.status === "suspended") {
    objective.status = objective.suspendedFromStatus ?? "unchecked"
  }
  objective.suspendedFromStatus = undefined
  objective.activatedTurnId = turnId
  objective.lastActiveTurnId = turnId
}

export function suspendObjective(objective: SessionObjective): void {
  if (objective.status === "suspended") return
  objective.suspendedFromStatus = objective.status
  objective.status = "suspended"
  if (objective.activatedTurnId !== undefined) {
    objective.lastActiveTurnId = objective.activatedTurnId
    objective.activatedTurnId = undefined
  }
}

export function suspendAllObjectives(state: DataRunState): void {
  for (const objective of state.objectives.values()) suspendObjective(objective)
}

export function activeObjectives(state: DataRunState): SessionObjective[] {
  return [...state.objectives.values()].filter(objective =>
    objective.activatedTurnId === state.turnId && objective.status !== "suspended",
  )
}

export function buildObjectiveContext(state: DataRunState): {
  mode: "objectives" | "general_query"
  objectives: SqlObjectiveRequestVO[]
} {
  const generalQuery = state.turnMode === "general_query" && state.generalQuery?.turnId === state.turnId
  const selected = generalQuery ? [...state.objectives.values()] : activeObjectives(state)
  return {
    mode: generalQuery ? "general_query" : "objectives",
    objectives: selected.map(objective => ({
      objectiveId: objective.objectiveId,
      targetRaw: objective.targetRaw,
      ...(objective.targetConceptId ? { targetConceptId: objective.targetConceptId } : {}),
      ...(objective.targetAssetId ? { targetAssetId: objective.targetAssetId } : {}),
      ...(objective.targetNames?.length ? { targetNames: objective.targetNames } : {}),
      status: generalQuery ? "suspended" : objective.status,
      ...(generalQuery && objective.suspendedFromStatus ? { gateStatus: objective.suspendedFromStatus } : {}),
      sourceTurnId: objective.sourceTurnId,
      userMessageEvidence: objective.userMessageEvidence,
      ...(objective.publishVersion !== undefined ? { publishVersion: objective.publishVersion } : {}),
      ...(objective.policyId ? { policyId: objective.policyId } : {}),
    })),
  }
}

export function objectiveGap(objective: SessionObjective): UnsupportedMetricGap {
  const assessment = objective.sourceAssessment
  return {
    metric: objective.targetKey,
    checkedAt: objective.lastCheckedAt ?? assessment?.checkedAt ?? new Date().toISOString(),
    ...(objective.publishVersion !== undefined ? { publishVersion: objective.publishVersion } : {}),
    candidates: assessment?.candidates ?? [],
    missingSources: assessment?.missingSources ?? [],
  }
}

export function syncUnsupportedIndex(state: DataRunState, objective: SessionObjective): void {
  if (objective.status === "unsupported") state.unsupportedMetrics.set(objective.objectiveId, objectiveGap(objective))
  else state.unsupportedMetrics.delete(objective.objectiveId)
}

export function normalizeMetricKey(value: string): string {
  return value.trim().toLowerCase().replace(/^metric:/, "")
}

/** 与后端 SqlMetricIntentAnalyzer#normalizeTarget 同口径，用于把 block 原因映射回目标。 */
export function normalizeGateTarget(value: string): string {
  return normalizeMetricKey(value).replace(/[^a-z0-9_一-龥]+/gi, "_")
}
