import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { onSessionRelease } from "../../sdk/session-lifecycle"
import { resolveDiscoveredPublishVersion, resolveRequestedPublishVersion } from "../../sdk/publish-version"
import type { SessionRuntime } from "../../runtime/session-runtime"
import type {
  AskDataOutcomeVO,
  AskDataPhysicalPlanVO,
  AskDataQuerySlotsVO,
  SqlValidateResponseVO,
} from "../../core/gateway/client"

/** 单轮内允许的最大指标/清洗解析（data_resolve_metrics，非 table_field_query）次数。 */
export const MAX_RESOLVE_ATTEMPTS = 3
/** 单轮内允许的最大表字段元数据补查（table_field_query）次数，不消耗指标解析次数。 */
export const MAX_METADATA_ATTEMPTS = 3
/** 完整问数流程（检索 → 生成 SQL → 校验）最多允许的轮数。 */
export const MAX_WORKFLOW_ROUNDS = 3

/** 本轮检索命中的候选资产引用（校验门禁只允许使用本轮检索命中过的 asset_id）。 */
export interface CandidateRef {
  asset_id: string
  asset_type?: string
}

export interface ResolutionSnapshot {
  publishVersion: number
  query: string
  querySlots: AskDataQuerySlotsVO
  outcome: AskDataOutcomeVO
  candidateMetrics: CandidateRef[]
  candidateCleanings: CandidateRef[]
  /** 本轮候选指标的 physical_plans 快照（按 metric asset_id 索引）。 */
  physicalPlans?: Record<string, AskDataPhysicalPlanVO[]>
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
  /** 当前轮内指标/清洗解析（data_resolve_metrics，非 table_field_query）的调用次数。 */
  resolveAttempts: number
  /** 当前轮内表字段元数据补查（table_field_query）的调用次数。 */
  metadataAttempts: number
  /** 当前轮最近一次解析结果。 */
  resolution?: ResolutionSnapshot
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
    metadataAttempts: 0,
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
    existing.metadataAttempts = 0
    existing.resolution = undefined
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

/** 校验未通过：进入下一轮并强制从第 1 步重新解析；达到上限则标记耗尽。 */
export function advanceRoundAfterValidationFailure(state: DataRunState): { exhausted: boolean; nextRound: number } {
  if (state.round >= MAX_WORKFLOW_ROUNDS) {
    state.exhausted = true
    state.validation = undefined
    return { exhausted: true, nextRound: state.round }
  }
  state.round += 1
  state.resolveAttempts = 0
  state.metadataAttempts = 0
  state.resolution = undefined
  state.validation = undefined
  return { exhausted: false, nextRound: state.round }
}
