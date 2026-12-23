import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { onSessionRelease } from "../../sdk/session-lifecycle"
import { resolveDiscoveredPublishVersion, resolveRequestedPublishVersion } from "../../sdk/publish-version"
import type { SessionRuntime } from "../../runtime/session-runtime"
import type {
  AskDataDecisionVO,
  AskDataOutcomeVO,
  AskDataQuerySlotsVO,
  AskDataTableContextTableVO,
  SqlValidateResponseVO,
} from "../../core/gateway/client"

/** 单轮内允许的最大问数检索与槽位解析（data_resolve_metrics）次数。 */
export const MAX_RESOLVE_ATTEMPTS = 3
/** 单轮内允许的最大完整表本体读取（data_table_context）次数。 */
export const MAX_TABLE_CONTEXT_ATTEMPTS = 3
/** 完整问数流程（检索 → 表本体 → 生成 SQL → 校验）最多允许的轮数。 */
export const MAX_WORKFLOW_ROUNDS = 3

/** 本轮检索命中的候选资产引用（校验门禁只允许使用本轮检索命中过的 asset_id）。 */
export interface CandidateRef {
  asset_id: string
  asset_type?: string
}

export interface ResolutionSnapshot {
  publishVersion: number
  /** 本轮提供的结构化槽位（仅传 question 时缺省）。 */
  querySlots?: AskDataQuerySlotsVO
  outcome: AskDataOutcomeVO
  /** 后端决策结论（metric / adhoc / clarify）；旧版后端可能缺省。 */
  decision?: AskDataDecisionVO
  candidateMetrics: CandidateRef[]
  candidateCleanings: CandidateRef[]
  /** 从本轮资产定义/血缘中提取并去重的关联表 asset_id（第 3 步表本体读取范围）。 */
  relatedTableIds: string[]
}

/** 第 5 步 data_table_context 的完整表本体快照。 */
export interface TableContextSnapshot {
  publishVersion: number
  tableAssetIds: string[]
  tables: AskDataTableContextTableVO[]
  missingTableIds: string[]
}

export interface ValidationSnapshot {
  sql: string
  sqlHash: string
  publishVersion: number
  passed: boolean
  response: SqlValidateResponseVO
}

export interface DataRunState {
  turnId: string
  /** 当前完整流程轮次（1..MAX_WORKFLOW_ROUNDS）。 */
  round: number
  /** 当前轮内问数检索与槽位解析（data_resolve_metrics）的调用次数。 */
  resolveAttempts: number
  /** 当前轮内完整表本体读取（data_table_context）的调用次数。 */
  tableContextAttempts: number
  /** 当前轮最近一次解析结果。 */
  resolution?: ResolutionSnapshot
  /** 当前轮最近一次完整表本体读取结果（第 5~6 步）。 */
  tableContext?: TableContextSnapshot
  /** 当前轮最近一次通过的校验（执行门禁依据）。 */
  validation?: ValidationSnapshot
  /** 达到最大轮数且最后一次校验仍未通过，禁止继续自动重试。 */
  exhausted: boolean
  /** 会话内钉定的发布版。 */
  pinnedPublishVersion?: number
}

const sessionStates = new Map<string, DataRunState>()

onSessionRelease(({ acpSessionId, dataforgeSessionId }) => {
  if (acpSessionId) sessionStates.delete(`agent:${acpSessionId}`)
  if (dataforgeSessionId) sessionStates.delete(`df:${dataforgeSessionId}`)
})

function stateKey(agent?: AgentLike): string {
  const context = sessionContextForAgent(agent)
  if (context) return `df:${context.dataforgeSessionId}`
  return `agent:${agentSessionId(agent) ?? "local"}`
}

function blankState(turnId: string, contextVersion?: number): DataRunState {
  return {
    turnId,
    round: 1,
    resolveAttempts: 0,
    tableContextAttempts: 0,
    exhausted: false,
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
    existing.turnId = turnId
    existing.round = 1
    existing.resolveAttempts = 0
    existing.tableContextAttempts = 0
    existing.resolution = undefined
    existing.tableContext = undefined
    existing.validation = undefined
    existing.exhausted = false
    if (context?.publishVersion !== undefined) existing.pinnedPublishVersion = context.publishVersion
  }
  return existing
}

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
  return version
}

/**
 * 校验未通过：进入下一轮，保留本轮候选与表本体快照（允许按 issues/patch 修正 SQL 后重新校验；
 * 若需更换口径/资产/表，可再调用 data_resolve_metrics 重新检索并刷新快照）；达到上限则标记耗尽。
 */
export function advanceRoundAfterValidationFailure(state: DataRunState): { exhausted: boolean; nextRound: number } {
  if (state.round >= MAX_WORKFLOW_ROUNDS) {
    state.exhausted = true
    state.validation = undefined
    return { exhausted: true, nextRound: state.round }
  }
  state.round += 1
  state.resolveAttempts = 0
  state.tableContextAttempts = 0
  state.validation = undefined
  return { exhausted: false, nextRound: state.round }
}
