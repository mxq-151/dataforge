import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import { onSessionRelease } from "../../sdk/session-lifecycle"
import { resolveDiscoveredPublishVersion, resolveRequestedPublishVersion } from "../../sdk/publish-version"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { SessionRuntime } from "../../runtime/session-runtime"
import type {
  AskDataCandidateResourceVO,
  AskDataTableSummaryVO,
  AskDataTimeVO,
  AskDataWarningVO,
  SqlValidateResponseVO,
  TableArtifact,
} from "../../core/gateway/client"

/** 单轮内允许的最大问数检索（data_resolve_metrics）次数。 */
export const MAX_RESOLVE_ATTEMPTS = 3
/** 完整问数流程（检索 → 生成 SQL → 校验）最多允许的轮数。 */
export const MAX_WORKFLOW_ROUNDS = 3
/** 单轮额外 table-context 调用上限（data_get_table_context）。 */
export const MAX_TABLE_CONTEXT_CALLS = 3
/** 单轮累计表上下文上限（含 top-1 内嵌表）；需覆盖 ADS/DWS/DIM/DWD 降层证明链路。 */
export const MAX_TABLES_PER_ROUND = 5
/** 单轮按需明细读取（data_get_detail）上限。 */
export const MAX_DETAIL_CALLS_PER_ROUND = 2
/** 同一会话按需明细读取（data_get_detail）累计上限。 */
export const MAX_DETAIL_CALLS_PER_SESSION = 6
/** 每会话旁路缓存的执行结果条数上限。 */
export const MAX_CACHED_EXECUTION_RESULTS = 10

export interface ResolutionSnapshot {
  publishVersion: number
  /** 本轮提交的最小粒度关键词组。 */
  keywords: string[][]
  /** 本轮提交的时间条件（不参与检索匹配，供生成 SQL 时使用）。 */
  time?: AskDataTimeVO
  /** Top 表摘要（7 键，含 related_tables 可关联表，已按 boost 得分降序）。 */
  topTables: AskDataTableSummaryVO[]
  /** 候选资源（诊断命中来源）。 */
  candidateResources: AskDataCandidateResourceVO[]
  /** top-1 表上下文（服务端内嵌，可能为 null）。 */
  topTableArtifact: TableArtifact | null
  /** 检索告警（保留供 instruction / 回答使用）。 */
  warnings: AskDataWarningVO[]
}

export interface TableContextSnapshot {
  publishVersion: number
  /** asset_id → TableArtifact；含 top-1（若内嵌存在）与按需拉取的表。 */
  artifacts: Record<string, TableArtifact>
  /** missing_table_ids 原样累积（去重保序）。 */
  missing: string[]
  /** 表上下文侧告警（累积去重按 code+message）。 */
  warnings: AskDataWarningVO[]
  /** 本轮已调用 data_get_table_context 次数。 */
  calls: number
}

export interface ValidationSnapshot {
  /** 实际执行的有效 SQL（校验返回 optimizedSql 且与提交 SQL 不同时为优化后的 SQL）。 */
  sql: string
  /** 提交校验的原始 SQL（优化后与 sql 可能不同）。 */
  submittedSql?: string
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
  /** 本轮表上下文快照（与 resolution 同生命周期）。 */
  tableContext?: TableContextSnapshot
  /** 当前轮最近一次通过的校验（执行门禁依据）。 */
  validation?: ValidationSnapshot
  /** 达到最大轮数且最后一次校验仍未通过，禁止继续自动重试。 */
  exhausted: boolean
  /** 会话内钉定的发布版。 */
  pinnedPublishVersion?: number
  /** 执行结果旁路缓存（executionId → 完整结果；供 data_get_detail execution_rows 读取）。 */
  executionResults: Map<string, ExecutionResultRecord>
  /** 当前轮 data_get_detail 调用次数。 */
  detailCallsInRound: number
  /** 当前会话 data_get_detail 累计调用次数。 */
  detailCallsInSession: number
}

/** data_run_sql 执行结果旁路缓存记录（完整 rows，供按需分页读取）。 */
export interface ExecutionResultRecord {
  executionId: string
  columns: string[]
  rows: unknown[][]
  sql?: string
  submittedSql?: string
  datasource?: string
  status?: string
  success?: boolean
  errorMessage?: string | null
  at: number
}

/** 每次成功检索后的表上下文基线：仅含 top-1 内嵌 artifact（若有），计数与缺失/告警清零。 */
export function resetTableContextForResolution(resolution: ResolutionSnapshot): TableContextSnapshot {
  return {
    publishVersion: resolution.publishVersion,
    artifacts: resolution.topTableArtifact ? { [resolution.topTableArtifact.asset_id]: resolution.topTableArtifact } : {},
    missing: [],
    warnings: [],
    calls: 0,
  }
}

const sessionStates = new Map<string, DataRunState>()

/** 已成功执行的查询记录（data_run_sql 成功后登记），供 data_present_result 校验视图对 SQL 的引用。 */
export interface ExecutedQueryRecord {
  executedSql: string
  submittedSql?: string
  executionId?: string
  columns?: string[]
  datasource?: string
  at: number
}

const MAX_EXECUTED_QUERIES = 20
const executedQueries = new Map<string, ExecutedQueryRecord[]>()

onSessionRelease(({ acpSessionId, dataforgeSessionId }) => {
  if (acpSessionId) {
    sessionStates.delete(`agent:${acpSessionId}`)
    executedQueries.delete(`agent:${acpSessionId}`)
  }
  if (dataforgeSessionId) {
    sessionStates.delete(`df:${dataforgeSessionId}`)
    executedQueries.delete(`df:${dataforgeSessionId}`)
  }
})

/** SQL 规范化（去首尾空白、末尾分号与多余空白），仅用于比较同一 SQL 文本。 */
export function normalizeSqlText(sql: string): string {
  return String(sql ?? "")
    .trim()
    .replace(/;\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** 登记一条已成功执行的查询；同一 SQL/执行 ID 只保留最新记录（会话级，跨轮次可用）。 */
export function rememberExecutedQuery(agent: AgentLike | undefined, record: Omit<ExecutedQueryRecord, "at">): void {
  const key = stateKey(agent)
  const normalizedExecuted = normalizeSqlText(record.executedSql)
  const normalizedSubmitted = record.submittedSql ? normalizeSqlText(record.submittedSql) : undefined
  const list = (executedQueries.get(key) ?? []).filter(item => {
    if (record.executionId && item.executionId && item.executionId === record.executionId) return false
    const currentExecuted = normalizeSqlText(item.executedSql)
    if (currentExecuted === normalizedExecuted) return false
    if (normalizedSubmitted && currentExecuted === normalizedSubmitted) return false
    return true
  })
  list.push({ ...record, at: Date.now() })
  executedQueries.set(key, list.slice(-MAX_EXECUTED_QUERIES))
}

/** 按执行 ID 优先、SQL 文本其次，在当前会话已成功执行的查询中查找。 */
export function findExecutedQuery(
  agent: AgentLike | undefined,
  sql: string,
  executionId?: string,
): ExecutedQueryRecord | undefined {
  const list = executedQueries.get(stateKey(agent)) ?? []
  if (executionId) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index].executionId === executionId) return list[index]
    }
  }
  const normalized = normalizeSqlText(sql)
  if (!normalized) return undefined
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (normalizeSqlText(item.executedSql) === normalized) return item
    if (item.submittedSql && normalizeSqlText(item.submittedSql) === normalized) return item
  }
  return undefined
}

function stateKey(agent?: AgentLike): string {
  const context = sessionContextForAgent(agent)
  if (context) return `df:${context.dataforgeSessionId}`
  return `agent:${agentSessionId(agent) ?? "local"}`
}

/** 旁路登记一条执行结果（供 data_get_detail execution_rows 按需分页读取）；超出会话容量时淘汰最旧记录。 */
export function rememberExecutionResult(
  state: DataRunState,
  record: Omit<ExecutionResultRecord, "at">,
): void {
  if (!record.executionId) return
  state.executionResults.delete(record.executionId)
  state.executionResults.set(record.executionId, { ...record, at: Date.now() })
  while (state.executionResults.size > MAX_CACHED_EXECUTION_RESULTS) {
    const oldest = state.executionResults.keys().next().value as string | undefined
    if (oldest === undefined) break
    state.executionResults.delete(oldest)
  }
}

export function findExecutionResult(state: DataRunState, executionId: string): ExecutionResultRecord | undefined {
  return state.executionResults.get(executionId)
}

/** data_get_detail 调用限额检查与计数（单轮 2 次、会话累计 6 次；超限返回 E_DETAIL_LIMIT）。 */
export function beginDetailCall(state: DataRunState): { round: number; session: number } {
  if (state.detailCallsInRound >= MAX_DETAIL_CALLS_PER_ROUND) {
    throw new ToolFailure(
      ErrCodes.E_DETAIL_LIMIT,
      `E_DETAIL_LIMIT: 单轮最多调用 data_get_detail ${MAX_DETAIL_CALLS_PER_ROUND} 次（当前轮已用 ${state.detailCallsInRound} 次），不得重试；请基于已有摘要与证据继续`,
    )
  }
  if (state.detailCallsInSession >= MAX_DETAIL_CALLS_PER_SESSION) {
    throw new ToolFailure(
      ErrCodes.E_DETAIL_LIMIT,
      `E_DETAIL_LIMIT: 同一会话累计最多调用 data_get_detail ${MAX_DETAIL_CALLS_PER_SESSION} 次（已用 ${state.detailCallsInSession} 次），不得重试`,
    )
  }
  state.detailCallsInRound += 1
  state.detailCallsInSession += 1
  return { round: state.detailCallsInRound, session: state.detailCallsInSession }
}

function blankState(turnId: string, contextVersion?: number): DataRunState {
  return {
    turnId,
    round: 1,
    resolveAttempts: 0,
    exhausted: false,
    executionResults: new Map(),
    detailCallsInRound: 0,
    detailCallsInSession: 0,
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
    existing.tableContext = undefined
    existing.validation = undefined
    existing.exhausted = false
    existing.detailCallsInRound = 0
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
 * 校验未通过：进入下一轮，保留本轮候选、表语义规约快照与已拉取的表上下文
 * （允许按 issues/patch 修正 SQL 后重新校验或补拉表；若需更换口径/资产/表，
 * 可再调用 data_resolve_metrics 重新检索并整体重置快照）；达到上限则标记耗尽。
 * 换轮时 tableContext.calls 归零，artifacts / missing / warnings 保留。
 */
export function advanceRoundAfterValidationFailure(state: DataRunState): { exhausted: boolean; nextRound: number } {
  if (state.tableContext) state.tableContext.calls = 0
  state.detailCallsInRound = 0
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
