import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { onSessionRelease } from "../../sdk/session-lifecycle"
import { resolveDiscoveredPublishVersion, resolveRequestedPublishVersion } from "../../sdk/publish-version"
import type { SessionRuntime } from "../../runtime/session-runtime"
import type {
  AskDataCandidateResourceVO,
  AskDataTimeVO,
  AskDataTopTableVO,
  SqlValidateResponseVO,
} from "../../core/gateway/client"

/** 单轮内允许的最大问数检索（data_resolve_metrics）次数。 */
export const MAX_RESOLVE_ATTEMPTS = 3
/** 完整问数流程（检索 → 生成 SQL → 校验）最多允许的轮数。 */
export const MAX_WORKFLOW_ROUNDS = 3

export interface ResolutionSnapshot {
  publishVersion: number
  /** 本轮提交的最小粒度关键词组。 */
  keywords: string[][]
  /** 本轮提交的时间条件（不参与检索匹配，供生成 SQL 时使用）。 */
  time?: AskDataTimeVO
  /** Top 表及其完整语义规约（已按 boost 得分降序）。 */
  topTables: AskDataTopTableVO[]
  /** 候选资源（诊断命中来源）。 */
  candidateResources: AskDataCandidateResourceVO[]
  /** 校验门禁允许的指标 asset_id（来自 top_tables[].table.metrics 与候选资源）。 */
  allowedMetricIds: string[]
  /** 校验门禁允许的清洗规则 asset_id（来自 top_tables[].table.cleaning_rules 与候选资源）。 */
  allowedCleaningIds: string[]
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
  /** 当前轮内问数检索（data_resolve_metrics）的调用次数。 */
  resolveAttempts: number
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

/**
 * 校验未通过：进入下一轮，保留本轮候选与表语义规约快照（允许按 issues/patch 修正 SQL 后重新校验；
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
  state.validation = undefined
  return { exhausted: false, nextRound: state.round }
}
