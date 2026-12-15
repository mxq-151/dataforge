/**
 * data-agent ↔ DataForge 查询闭环会话同步层（对齐 nl2sql-semantic-query-closed-loop.md）。
 *
 * 后端 v1.27 的 analyze-intent / execute 绑定以服务端权威会话为准：
 * - 每个 turn 创建一个服务端 sessionContextId（固定 turnId/publishVersion/datasource）；
 * - 目标在服务端以 candidate 登记，再按本地核查状态迁移；`source_complete` 需要用户确认证据；
 * - 目标驱动预检必须绑定已确认的 semanticPlan（planHash + 服务端确认记录）；
 * - analyze-intent 与执行请求携带同一 sessionContextId/objectiveRevision/planId/planVersion/planHash/attemptId。
 *
 * 本模块只做编排与透传，不修改本地目标事实；服务端状态/修订/哈希以响应为准。
 */
import crypto from "node:crypto"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { agentSessionId, type AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import type {
  QuerySessionVO,
  OntologyClient,
  QueryObjectiveVO,
  SqlObjectiveBindingVO,
} from "../../core/gateway/client"
import {
  activeObjectives,
  type BackendClosureState,
  type BackendObjectiveState,
  type DataRunState,
  type SessionObjective,
} from "./state"

export interface ClosedLoopObjectiveBinding {
  objectiveId: string
  objectiveRevision: number
  planId: string
  planVersion: number
  planHash: string
  statementIndexes: number[]
}

export interface ClosedLoopContextBinding {
  sessionContextId: string
  mode: "objectives" | "general_query"
  turnId: string
  publishVersion: number
  objectiveBindings: ClosedLoopObjectiveBinding[]
  /** 仅单 active 目标时非空：供 analyze-intent 顶层字段与执行请求使用。 */
  primary?: ClosedLoopObjectiveBinding
  activeObjectiveCount: number
}

export interface ClosedLoopBinding extends ClosedLoopContextBinding {
  attemptId: string
  sqlHash: string
}

export interface ClosedLoopContextInput {
  client: OntologyClient
  state: DataRunState
  agent?: AgentLike
  datasource: string
  publishVersion: number
  purpose?: string
}

export interface ClosedLoopSyncInput extends ClosedLoopContextInput {
  sql: string
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex")
}

export function sqlHashOf(sql: string): string {
  return sha256Hex(sql)
}

/** 同一 turn 内同一 SQL 的尝试标识必须稳定：validate/run 与最终执行共享同一 attemptId。 */
export function attemptIdFor(state: DataRunState, sql: string): string {
  return `${state.turnId}-a-${sha256Hex(sql).slice(0, 16)}`
}

/** 后端 ObjectiveStateMachine 的允许迁移图（与 dataforge-server 对齐，按最短路径推进）。 */
const OBJECTIVE_TRANSITIONS: Record<string, string[]> = {
  candidate: ["definition_found", "unchecked", "unsupported", "suspended", "superseded"],
  definition_found: ["unchecked", "partial", "unknown", "source_complete", "unsupported", "suspended", "superseded"],
  unchecked: ["partial", "unknown", "source_complete", "unsupported", "suspended", "superseded"],
  partial: ["unchecked", "unknown", "source_complete", "unsupported", "suspended", "superseded"],
  unknown: ["unchecked", "partial", "source_complete", "unsupported", "suspended", "superseded"],
  source_complete: ["unchecked", "partial", "unknown", "unsupported", "suspended", "superseded"],
  unsupported: ["unchecked", "partial", "suspended", "superseded"],
  suspended: ["unchecked", "partial", "unknown", "source_complete", "unsupported", "superseded"],
  superseded: [],
}

export function objectiveStatusPath(from: string, to: string): string[] | null {
  if (from === to) return []
  const queue: Array<{ status: string; path: string[] }> = [{ status: from, path: [] }]
  const seen = new Set<string>([from])
  while (queue.length > 0) {
    const current = queue.shift() as { status: string; path: string[] }
    for (const next of OBJECTIVE_TRANSITIONS[current.status] ?? []) {
      if (next === to) return [...current.path, next]
      if (!seen.has(next)) {
        seen.add(next)
        queue.push({ status: next, path: [...current.path, next] })
      }
    }
  }
  return null
}

function localObjectiveStatus(objective: SessionObjective): string {
  if (objective.status === "suspended") return "suspended"
  return objective.status
}

function baseStatusForSuspended(objective: SessionObjective): string {
  const candidate = objective.suspendedFromStatus
  if (candidate && candidate !== "candidate" && candidate !== "suspended") return candidate
  return "unchecked"
}

async function ensureBackendSession(input: ClosedLoopContextInput): Promise<BackendClosureState> {
  const { state, client, datasource, publishVersion, agent } = input
  const existing = state.backend
  if (existing && existing.turnId === state.turnId
      && existing.publishVersion === publishVersion
      && existing.datasource === datasource) {
    return existing
  }
  const context = sessionContextForAgent(agent)
  const sessionId = context?.dataforgeSessionId ?? `agent:${agentSessionId(agent) ?? "local"}`
  const idempotencyKey = `data-agent-session:${sha256Hex(
    `${sessionId}|${state.turnId}|${publishVersion}|${datasource}`,
  ).slice(0, 32)}`
  const created = await client.createQuerySession({
    sessionId,
    turnId: state.turnId,
    publishVersion,
    datasource,
    agentId: "data-agent",
    agentType: "agent",
    idempotencyKey,
  })
  const contextId = created?.sessionContextId
  if (!contextId) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
      "E_CLOSURE_SESSION_INVALID: 服务端未返回 sessionContextId，不能绕过服务端会话执行目标查询")
  }
  const backend: BackendClosureState = {
    turnId: state.turnId,
    publishVersion,
    datasource,
    sessionId,
    contextId,
    mode: created.mode === "general_query" ? "general_query" : "objectives",
    objectives: new Map(),
  }
  state.backend = backend
  return backend
}

/**
 * 只读语义工具（normalize/来源推荐）使用的会话绑定：有数据源上下文时确保本轮
 * 服务端查询会话存在（幂等创建，后续 validate/run 复用同一 sessionContextId）；没有
 * 数据源上下文时只在当前 turn/版本已有会话时复用，不强行创建无数据源会话。
 */
export async function ensureReadOnlySession(input: {
  client: OntologyClient
  state: DataRunState
  agent?: AgentLike
  publishVersion: number
}): Promise<{ contextId: string; datasource?: string } | undefined> {
  const { client, state, agent, publishVersion } = input
  const datasource = sessionContextForAgent(agent)?.datasource?.name?.trim()
  const existing = state.backend
  if (!datasource) {
    if (existing && existing.turnId === state.turnId && existing.publishVersion === publishVersion) {
      return {
        contextId: existing.contextId,
        ...(existing.datasource ? { datasource: existing.datasource } : {}),
      }
    }
    return undefined
  }
  const backend = await ensureBackendSession({
    client, state, agent, datasource, publishVersion,
  })
  return {
    contextId: backend.contextId,
    ...(backend.datasource ? { datasource: backend.datasource } : {}),
  }
}

async function ensureMode(
  client: OntologyClient,
  backend: BackendClosureState,
  mode: "objectives" | "general_query",
  reason: string,
): Promise<void> {
  if (backend.mode === mode) return
  const updated: QuerySessionVO = await client.switchQuerySessionMode(backend.contextId, {
    mode,
    reason,
    idempotencyKey: `data-agent-mode:${backend.contextId}:${mode}`,
  })
  backend.mode = updated?.mode === "general_query" ? "general_query"
    : updated?.mode === "objectives" ? "objectives" : mode
}

async function ensureUserConfirmation(
  client: OntologyClient,
  backend: BackendClosureState,
  objective: SessionObjective,
  binding: BackendObjectiveState,
  revision: number,
): Promise<string> {
  const confirmationId = `agent-uc-${sha256Hex(
    `${backend.contextId}|${objective.objectiveId}|${revision}|${objective.userMessageEvidence ?? objective.targetRaw}`,
  ).slice(0, 40)}`
  if (binding.confirmedRevisions.includes(revision)) return confirmationId
  const evidence = (objective.userMessageEvidence ?? objective.targetRaw ?? "").slice(0, 400)
  await client.confirmQueryObjective(backend.contextId, binding.objectiveId, {
    confirmationId,
    objectiveRevision: String(revision),
    reason: `用户原话证据（${objective.userMessageId || objective.sourceTurnId}）: ${evidence}`,
    idempotencyKey: confirmationId,
  })
  binding.confirmedRevisions.push(revision)
  return confirmationId
}

async function moveObjectiveStatus(
  input: ClosedLoopContextInput,
  backend: BackendClosureState,
  objective: SessionObjective,
  binding: BackendObjectiveState,
  target: string,
  reason: string,
): Promise<void> {
  const path = objectiveStatusPath(binding.status, target)
  if (path === null) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
      `E_OBJECTIVE_STATUS_SYNC: 无法把目标 ${objective.objectiveId} 从 ${binding.status} 迁移到 ${target}`)
  }
  for (const next of path) {
    let confirmationRefs: string[] | undefined
    if (next === "source_complete") {
      const confirmationId = await ensureUserConfirmation(input.client, backend, objective, binding, binding.revision)
      confirmationRefs = [`confirmation:${confirmationId}`]
    }
    const updated: QueryObjectiveVO = await input.client.transitionQueryObjective(
      backend.contextId, binding.objectiveId, {
        objectiveRevision: binding.revision,
        toStatus: next,
        reason,
        ...(confirmationRefs ? { confirmationRefs } : {}),
        idempotencyKey: `data-agent-transition:${binding.objectiveId}:${binding.revision}:${next}`,
      },
    )
    const revision = Number(updated?.objectiveRevision ?? binding.revision + 1)
    binding.revision = Number.isFinite(revision) ? revision : binding.revision + 1
    binding.status = String(updated?.status ?? next)
    binding.gateStatus = updated?.gateStatus ?? binding.gateStatus
  }
}

async function ensureObjectiveCandidate(
  input: ClosedLoopContextInput,
  backend: BackendClosureState,
  objective: SessionObjective,
): Promise<BackendObjectiveState> {
  const existing = backend.objectives.get(objective.objectiveId)
  if (existing) return existing
  const evidenceRefs = (objective.sourceAssessment?.candidates ?? [])
    .map(candidate => `asset:${candidate.assetId}`)
    .slice(0, 20)
  const created = await input.client.submitQueryObjective(backend.contextId, {
    objectiveId: objective.objectiveId,
    turnId: input.state.turnId,
    targetRaw: objective.targetRaw,
    ...(objective.targetConceptId ? { targetConceptId: objective.targetConceptId } : {}),
    ...(objective.targetAssetId ? { targetAssetId: objective.targetAssetId } : {}),
    ...(objective.policyId ? { policyId: objective.policyId } : {}),
    raw: {
      targetRaw: objective.targetRaw,
      targetKey: objective.targetKey,
      sourceTurnId: objective.sourceTurnId,
      userMessageEvidence: objective.userMessageEvidence,
    },
    agentId: "data-agent",
    userMessageEvidence: objective.userMessageEvidence ?? objective.targetRaw,
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    idempotencyKey: `data-agent-objective:${objective.objectiveId}`,
  })
  const revision = Number(created?.objectiveRevision ?? 1)
  const binding: BackendObjectiveState = {
    objectiveId: created?.objectiveId ?? objective.objectiveId,
    revision: Number.isFinite(revision) && revision > 0 ? revision : 1,
    status: String(created?.status ?? "candidate"),
    ...(created?.gateStatus ? { gateStatus: String(created.gateStatus) } : {}),
    confirmedRevisions: [],
  }
  backend.objectives.set(objective.objectiveId, binding)
  return binding
}

async function syncObjective(
  input: ClosedLoopContextInput,
  backend: BackendClosureState,
  objective: SessionObjective,
): Promise<BackendObjectiveState> {
  const binding = await ensureObjectiveCandidate(input, backend, objective)
  const local = localObjectiveStatus(objective)
  if (local === "suspended") {
    const base = baseStatusForSuspended(objective)
    await moveObjectiveStatus(input, backend, objective, binding, base,
      "data-agent sync: 挂起前核查状态")
    await moveObjectiveStatus(input, backend, objective, binding, "suspended",
      "data-agent sync: 用户/轮次切换挂起目标，保留显式引用检查")
  } else {
    await moveObjectiveStatus(input, backend, objective, binding, local,
      `data-agent sync: 本地核查状态=${local}`)
  }
  return binding
}

function buildPlanJson(objective: SessionObjective, revision: number, publishVersion: number): Record<string, unknown> {
  const metric: Record<string, unknown> = { origin: "user_explicit" }
  // 只有已发布 Metric 资产才能写入 metricId；字段级派生目标不能冒充 metric 计划。
  if (objective.targetAssetId?.startsWith("metric:")) metric.metricId = objective.targetAssetId
  if (objective.targetConceptId) metric.conceptId = objective.targetConceptId
  if (!metric.metricId && !metric.conceptId) {
    // 未命中 Metric 的 unsupported 目标仍需最小计划承载服务端目标绑定；不伪造指标定义。
    metric.conceptId = objective.targetKey || objective.objectiveId
  }
  const evidenceRefs = (objective.sourceAssessment?.candidates ?? [])
    .map(candidate => `asset:${candidate.assetId}`)
    .slice(0, 20)
  return {
    objectiveId: objective.objectiveId,
    objectiveRevision: revision,
    publishVersion,
    metric,
    assumptions: ["data-agent 最小计划：仅绑定目标并标记用户原话来源；维度/时间/过滤由 SQL 预检与澄清继续核对"],
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
  }
}

async function ensureConfirmedPlan(
  input: ClosedLoopContextInput,
  backend: BackendClosureState,
  objective: SessionObjective,
  binding: BackendObjectiveState,
): Promise<void> {
  if (binding.planId && binding.planRevision === binding.revision
      && binding.planHash && binding.planStatus === "confirmed") {
    return
  }
  if (!binding.planId || binding.planRevision !== binding.revision || !binding.planHash) {
    const planJson = buildPlanJson(objective, binding.revision, backend.publishVersion)
    const draft = await input.client.createSemanticPlan(backend.contextId, planJson)
    if (!draft?.planId || !draft?.planVersion || !draft?.planHash) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
        `E_SEMANTIC_PLAN_INVALID: 服务端未返回完整计划绑定（objective=${objective.objectiveId}）`)
    }
    binding.planId = draft.planId
    binding.planVersion = Number(draft.planVersion)
    binding.planHash = draft.planHash
    binding.planRevision = binding.revision
    binding.planStatus = String(draft.status ?? "draft")
  }
  if (binding.planStatus === "confirmed") return
  const confirmationId = await ensureUserConfirmation(input.client, backend, objective, binding, binding.revision)
  await input.client.confirmSemanticPlan(backend.contextId, binding.planId, binding.planVersion as number, {
    expectedPlanHash: binding.planHash,
    confirmationId,
    confirmedObjectiveRevisions: [String(binding.revision)],
    reason: `data-agent 依据用户原话确认计划：${(objective.userMessageEvidence ?? objective.targetRaw).slice(0, 300)}`,
    idempotencyKey: `data-agent-plan-confirm:${binding.planId}:${binding.planVersion}`,
  })
  binding.planStatus = "confirmed"
}

/**
 * 同步闭环绑定并返回 analyze-intent / 执行请求所需字段。
 * 只针对当前状态做幂等同步；不改变本地目标事实。
 */
export async function ensureClosedLoopContext(input: ClosedLoopContextInput): Promise<ClosedLoopContextBinding> {
  const { client, state, datasource, publishVersion } = input
  const backend = await ensureBackendSession(input)
  const general = state.turnMode === "general_query" && state.generalQuery?.turnId === state.turnId
  const desiredMode: "objectives" | "general_query" = general ? "general_query" : "objectives"
  const objectives = [...state.objectives.values()]
    .sort((left, right) => left.objectiveId.localeCompare(right.objectiveId))

  if (desiredMode === "general_query") {
    if (backend.mode === "objectives") {
      // 先按 objectives 会话登记/同步历史目标（含 suspended），再切换 general_query，
      // 保证后端仍能识别对历史 unsupported 目标的显式引用。
      for (const objective of objectives) {
        await syncObjective(input, backend, objective)
      }
      await ensureMode(client, backend, "general_query",
        state.generalQuery?.evidenceText || "用户明确提出独立查询")
    }
  } else {
    if (backend.mode === "general_query") {
      await ensureMode(client, backend, "objectives", "用户本轮继续目标查询")
    }
    for (const objective of objectives) {
      await syncObjective(input, backend, objective)
    }
  }

  const active = desiredMode === "objectives" ? activeObjectives(state) : []
  const objectiveBindings: ClosedLoopObjectiveBinding[] = []
  if (desiredMode === "objectives") {
    for (const objective of active) {
      const binding = backend.objectives.get(objective.objectiveId)
      if (!binding) {
        throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
          `E_CLOSURE_OBJECTIVE_MISSING: 目标 ${objective.objectiveId} 未完成服务端登记`)
      }
      await ensureConfirmedPlan(input, backend, objective, binding)
      if (!binding.planId || !binding.planVersion || !binding.planHash) {
        throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
          `E_CLOSURE_PLAN_MISSING: 目标 ${objective.objectiveId} 缺少已确认计划绑定`)
      }
      objectiveBindings.push({
        objectiveId: binding.objectiveId,
        objectiveRevision: binding.revision,
        planId: binding.planId,
        planVersion: binding.planVersion,
        planHash: binding.planHash,
        statementIndexes: [],
      })
    }
  }

  return {
    sessionContextId: backend.contextId,
    mode: desiredMode,
    turnId: state.turnId,
    publishVersion,
    objectiveBindings,
    ...(objectiveBindings.length === 1 ? { primary: objectiveBindings[0] } : {}),
    activeObjectiveCount: objectiveBindings.length,
  }
}

/**
 * 同步闭环绑定并返回 analyze-intent / 执行请求所需字段。
 * 只针对当前状态做幂等同步；不改变本地目标事实。
 */
export async function ensureClosedLoopBinding(input: ClosedLoopSyncInput): Promise<ClosedLoopBinding> {
  const context = await ensureClosedLoopContext(input)
  return {
    ...context,
    attemptId: attemptIdFor(input.state, input.sql),
    sqlHash: sqlHashOf(input.sql),
  }
}

/** analyze-intent 请求的闭环字段（单目标走顶层字段，多目标走 objectiveBindings）。 */
export function analyzeBindingFields(binding: ClosedLoopBinding): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    sessionContextId: binding.sessionContextId,
    attemptId: binding.attemptId,
  }
  if (binding.mode === "objectives") {
    if (binding.primary) {
      fields.objectiveRevision = binding.primary.objectiveRevision
      fields.planId = binding.primary.planId
      fields.planVersion = binding.primary.planVersion
      fields.planHash = binding.primary.planHash
    } else if (binding.objectiveBindings.length > 1) {
      fields.objectiveBindings = binding.objectiveBindings satisfies SqlObjectiveBindingVO[]
    }
  }
  return fields
}

/** 执行请求的闭环字段：聚合分析（多语句/多目标）不携带顶层目标/计划字段。 */
export function executionBindingFields(
  binding: ClosedLoopBinding,
  intent: { statements?: unknown[]; closure?: { objectiveBindings?: unknown[] } | null } | undefined,
): Record<string, unknown> {
  const aggregate = binding.mode !== "objectives"
    || binding.activeObjectiveCount > 1
    || (intent?.statements?.length ?? 0) > 1
    || (intent?.closure?.objectiveBindings?.length ?? 0) > 0
  const fields: Record<string, unknown> = {
    sessionContextId: binding.sessionContextId,
    turnId: binding.turnId,
    publishVersion: binding.publishVersion,
    attemptId: binding.attemptId,
    sqlHash: binding.sqlHash,
  }
  if (!aggregate && binding.primary) {
    fields.objectiveRevision = binding.primary.objectiveRevision
    fields.planId = binding.primary.planId
    fields.planVersion = binding.primary.planVersion
    fields.planHash = binding.primary.planHash
  }
  return fields
}

/** 为覆盖探查执行登记 probeId（要求当前 active 目标已绑定确认计划）。 */
export async function registerProbeForExecution(
  input: ClosedLoopSyncInput,
): Promise<{ probeId: string; binding: ClosedLoopBinding }> {
  const binding = await ensureClosedLoopBinding(input)
  if (binding.mode !== "objectives" || !binding.primary) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_PROBE_OBJECTIVE_REQUIRED: source-coverage-probe 执行必须绑定单个 active 目标及其已确认计划")
  }
  const probe = await input.client.registerCoverageProbe(binding.sessionContextId, {
    objectiveId: binding.primary.objectiveId,
    objectiveRevision: binding.primary.objectiveRevision,
    planId: binding.primary.planId,
    planVersion: binding.primary.planVersion,
    planHash: binding.primary.planHash,
    purpose: "source-coverage-probe",
    sql: input.sql,
  })
  if (!probe?.probeId) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "E_PROBE_REGISTER_FAILED: 服务端未返回 probeId")
  }
  return { probeId: probe.probeId, binding }
}
