import type { SqlMetricIntentVO, SqlOntologyValidateVO } from "../../core/gateway/client"
import type { AgentLike } from "../../sdk/execution"
import type { OntologyGateway } from "../df-ontology-gateway"
import { ErrCodes } from "../../shared/errors"
import { analyzeBindingFields, ensureClosedLoopBinding, type ClosedLoopBinding } from "./closure"
import { messageOf } from "./presenters"
import {
  activeObjectives,
  buildObjectiveContext,
  normalizeGateTarget,
  objectiveGap,
  type DataRunState,
  type SessionObjective,
} from "./state"

export type UnsupportedGateOutcome =
  | { action: "allow"; intent: SqlMetricIntentVO; binding?: ClosedLoopBinding }
  | { action: "write"; intent: SqlMetricIntentVO; binding?: ClosedLoopBinding }
  | { action: "block"; objective?: SessionObjective; intent: SqlMetricIntentVO }
  | { action: "review"; objective?: SessionObjective; intent: SqlMetricIntentVO }
  | { action: "unavailable"; message: string; intent?: SqlMetricIntentVO }

function objectiveContextRequired(message: string): UnsupportedGateOutcome {
  return {
    action: "review",
    intent: {
      decision: "review",
      reason: "objective_context_required",
      errors: [message],
    },
  }
}

function backendFailureReason(message: string): string | undefined {
  const lower = message.toLowerCase()
  if (lower.includes("objectives 会话没有目标") || lower.includes("objective_context_required")
      || lower.includes("objective_bindings_required")) {
    return "objective_context_required"
  }
  for (const token of ["semantic_plan_required", "plan_not_confirmed", "plan_confirmation_required",
    "plan_confirmation_record_invalid", "query_context_conflict"]) {
    if (lower.includes(token)) return token
  }
  return undefined
}

/**
 * 每次 validate/run 都由后端分析意图，包括没有任何历史目标的 SQL。
 * agent 只发送经用户证据登记的目标上下文，不在本地推断 independent 或跳过检查。
 */
export async function evaluateUnsupportedGate(
  gateway: OntologyGateway,
  state: DataRunState,
  sql: string,
  datasource: string,
  publishVersion: number,
  purpose?: string,
  agent?: AgentLike,
): Promise<UnsupportedGateOutcome> {
  let binding: ClosedLoopBinding
  try {
    binding = await ensureClosedLoopBinding({
      client: gateway.client,
      state,
      agent,
      datasource,
      publishVersion,
      sql,
      purpose,
    })
  } catch (error) {
    return { action: "unavailable", message: `闭环会话/目标/计划同步失败：${messageOf(error)}` }
  }
  let intent: SqlMetricIntentVO
  try {
    intent = await gateway.client.analyzeSqlIntent({
      sql,
      datasource,
      publishVersion,
      turnId: state.turnId,
      objectiveContext: buildObjectiveContext(state),
      ...(purpose === "source-coverage-probe" ? { purpose } : {}),
      ...analyzeBindingFields(binding),
    })
  } catch (error) {
    const message = messageOf(error)
    const reason = backendFailureReason(message)
    if (reason) {
      return {
        action: "review",
        intent: { decision: "review", reason, errors: [message] },
      }
    }
    return { action: "unavailable", message }
  }
  if (!intent || typeof intent !== "object") {
    return { action: "unavailable", message: "analyze-intent 未返回决策结果" }
  }

  const active = activeObjectives(state)
  const allObjectives = [...state.objectives.values()]
  const evidenceObjectiveId = intent.semanticEvidence && !Array.isArray(intent.semanticEvidence) && typeof intent.semanticEvidence === "object"
    ? String((intent.semanticEvidence as Record<string, unknown>).objectiveId ?? "")
    : undefined
  const objectiveId = intent.objectiveId || evidenceObjectiveId
  const referencedObjective = intent.reason.startsWith("target_metric_reference:")
    ? allObjectives.find(item => normalizeGateTarget(item.targetKey) === normalizeGateTarget(intent.reason.slice("target_metric_reference:".length)))
    : undefined
  const objective = objectiveId
    // 后端显式给出 objectiveId 时可精确关联 suspended 历史目标；未知 ID 不能改挂到其它目标。
    ? allObjectives.find(item => item.objectiveId === objectiveId)
    : referencedObjective
      // 兼容响应尚未补 objectiveId 的场景：只有唯一 active 目标时才可回填；
      // 多目标/纯历史目标不得凭猜测关联，保留 undefined 并让后端证据/审查决定。
      ?? (active.length === 1 ? active[0] : undefined)

  if (objective && intent.policyId) objective.policyId = intent.policyId
  const rawEvidence = intent.semanticEvidence && !Array.isArray(intent.semanticEvidence) && typeof intent.semanticEvidence === "object"
    ? intent.semanticEvidence as Record<string, unknown>
    : undefined
  if (objective && rawEvidence) {
    if (typeof rawEvidence.policyId === "string") objective.policyId = rawEvidence.policyId
    if (typeof rawEvidence.policyVersion === "number" || typeof rawEvidence.policyVersion === "string") {
      objective.policyVersion = rawEvidence.policyVersion
    }
    // 后端证据里的版本只保留在原始 semanticEvidence；会话目标版本始终使用
    // 本次请求的 pinned（显式锁定/既有钉版），不能被响应改写。
    objective.publishVersion = publishVersion
  }

  if (intent.reason === "resolver_unavailable") {
    return { action: "unavailable", message: `后端语义档案不可用：${intent.reason}`, intent }
  }
  if (intent.decision === "block") {
    // 写场景与目标指标无关：交给通用 /validate 的权威 skippedWrite 标记处置，
    // 不能把 not_readonly 误报成某个缺失指标，也不能在本地直接放行。
    if (intent.reason === "not_readonly" || intent.statements?.some(item => item.readOnly === false)) {
      return { action: "write", intent, binding }
    }
    return { action: "block", ...(objective ? { objective } : {}), intent }
  }
  if (intent.decision === "review" || intent.decision === "parse_error") {
    if (intent.reason === "resolver_unavailable") {
      return { action: "unavailable", message: `后端语义档案不可用：${intent.reason}`, intent }
    }
    return { action: "review", ...(objective ? { objective } : {}), intent }
  }
  if (intent.decision === "allow") return { action: "allow", intent, binding }
  return {
    action: "review",
    ...(objective ? { objective } : {}),
    intent: { ...intent, decision: "review", reason: intent.reason || "unknown_intent_decision" },
  }
}

/** 后端守卫是否明确声明“写场景跳过”；缺失或其它原因均不能由 agent 自行推断为写。 */
export function skippedWrite(data: SqlOntologyValidateVO | undefined): boolean {
  return data?.guard?.status === "skipped" && data.guard.reason === "write"
}

export function writeGuard(data?: SqlOntologyValidateVO) {
  return data?.guard ?? { status: "skipped", reason: "write" }
}

export function semanticIntent(intent: SqlMetricIntentVO) {
  return {
    ...intent,
    decision: intent.decision,
    reason: intent.reason,
    tables: intent.tables ?? [],
    columns: intent.columns ?? [],
    aliases: intent.aliases ?? [],
    groupBy: intent.groupBy ?? false,
    ordered: intent.ordered ?? false,
    ranked: intent.ranked ?? false,
    aggregates: intent.aggregates ?? [],
    windowFunctions: intent.windowFunctions ?? [],
    joins: intent.joins ?? [],
    proxySignals: intent.proxySignals ?? [],
    statements: intent.statements ?? [],
    ruleOrigin: intent.ruleOrigin ?? null,
    policyVersion: intent.policyVersion ?? null,
    missingRequirements: intent.missingRequirements ?? [],
    errors: intent.errors ?? [],
    semanticEvidence: intent.semanticEvidence ?? null,
    unresolvedReferences: intent.unresolvedReferences ?? [],
    ambiguousReferences: intent.ambiguousReferences ?? [],
    missingConcepts: intent.missingConcepts ?? [],
    dimensions: intent.dimensions ?? [],
    filters: intent.filters ?? [],
  }
}

function reviewCode(reason: string): string {
  const normalized = reason.toLowerCase()
  if (normalized.includes("objective_context_required")) return "OBJECTIVE_CONTEXT_REQUIRED"
  if (normalized.includes("objective_unchecked")) return "OBJECTIVE_UNCHECKED_REVIEW_REQUIRED"
  if (normalized.includes("ambiguous")) return "SQL_INTENT_AMBIGUOUS"
  if (normalized.includes("unbound_semantic_field")) return "SQL_INTENT_UNBOUND_SEMANTIC_FIELD"
  if (normalized.includes("unresolved")) return "SQL_INTENT_UNRESOLVED_REFERENCE"
  if (normalized.includes("parse_error")) return "SQL_INTENT_PARSE_ERROR"
  if (normalized.includes("resolver_unavailable")) return "SQL_INTENT_ANALYSIS_UNAVAILABLE"
  return "SQL_INTENT_REVIEW_REQUIRED"
}

function objectiveDetails(objective: SessionObjective | undefined, pinned?: number) {
  if (!objective) return {}
  const gap = objectiveGap(objective)
  return {
    objectiveId: objective.objectiveId,
    targetMetric: objective.targetRaw,
    targetRaw: objective.targetRaw,
    ...(objective.targetConceptId ? { targetConceptId: objective.targetConceptId } : {}),
    ...(objective.targetAssetId ? { targetAssetId: objective.targetAssetId } : {}),
    objectiveStatus: objective.status,
    sourceTurnId: objective.sourceTurnId,
    userMessageEvidence: objective.userMessageEvidence,
    ...(objective.policyId ? { policyId: objective.policyId } : {}),
    ...(objective.policyVersion !== undefined ? { policyVersion: objective.policyVersion } : {}),
    gateStatus: objective.status === "suspended" ? objective.suspendedFromStatus : undefined,
    publishVersion: pinned ?? objective.publishVersion ?? gap.publishVersion ?? intentVersionFallback(objective),
    sourceAssessment: objective.sourceAssessment ?? null,
  }
}

function intentVersionFallback(objective: SessionObjective): number | undefined {
  return objective.sourceAssessment?.publishVersion
}

export function unsupportedGateFailure(outcome: Exclude<UnsupportedGateOutcome, { action: "allow" | "write" }>, pinned?: number, executed = false) {
  const notExecuted = executed ? "" : "，SQL 未执行"
  if (outcome.action === "block") {
    const { objective, intent } = outcome
    const unsupported = objective?.status === "unsupported"
      || objective?.suspendedFromStatus === "unsupported"
    const gap = objective ? objectiveGap(objective) : undefined
    return {
      ok: false as const,
      data: {
        code: unsupported ? "UNSUPPORTED_METRIC" : "SQL_INTENT_BLOCKED",
        ...(gap ? { missingSources: gap.missingSources } : {}),
        ...objectiveDetails(objective, pinned),
        ...(intent.objectiveId ? { backendObjectiveId: intent.objectiveId } : {}),
        ...(intent.policyId ? { policyId: intent.policyId } : {}),
        ...(intent.policyVersion !== undefined ? { policyVersion: intent.policyVersion } : {}),
        ...(intent.missingRequirements ? { missingRequirements: intent.missingRequirements } : {}),
        publishVersion: pinned ?? objective?.publishVersion ?? null,
        reason: intent.reason,
        ruleOrigin: intent.ruleOrigin ?? null,
        semanticIntent: semanticIntent(intent),
        semanticEvidence: intent.semanticEvidence ?? null,
        dimensions: intent.dimensions ?? [],
        filters: intent.filters ?? [],
        unresolvedReferences: intent.unresolvedReferences ?? [],
        missingConcepts: intent.missingConcepts ?? [],
        instruction: intent.reason.startsWith("coverage_probe")
          ? "source-coverage-probe 只允许行数/状态/日期范围核查；不得加入品类维度、目标指标别名或排名计算。"
          : "后端已阻断当前 SQL 服务的目标。不得执行目标指标计算或代理排名，也不得通过修改 purpose、省略目标参数或直接 run_sql 绕过；如用户已改问其它问题，先引用本轮用户原话登记 switch/add/general_query。",
      },
      error: {
        code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
        message: unsupported
          ? `UNSUPPORTED_METRIC: ${objective?.targetRaw ?? intent.objectiveId ?? "当前目标"} 缺少已发布来源，后端 SQL 语义分析判定 ${intent.reason}${notExecuted}`
          : `SQL_INTENT_BLOCKED: 后端判定 ${intent.reason}${notExecuted}`,
      },
    }
  }
  if (outcome.action === "review") {
    const { intent, objective } = outcome
    const code = reviewCode(intent.reason)
    const effectiveAction = intent.closure?.effectiveAction ?? intent.effectiveAction ?? null
    const analysisId = intent.analysisId ?? intent.closure?.analysisId ?? null
    const ambiguous = Array.isArray(intent.ambiguousReferences) && intent.ambiguousReferences.length > 0
    const unresolved = Array.isArray(intent.unresolvedReferences) && intent.unresolvedReferences.length > 0
    const nonClarifiable = code === "OBJECTIVE_CONTEXT_REQUIRED"
      || code === "SQL_INTENT_PARSE_ERROR"
      || code === "SQL_INTENT_ANALYSIS_UNAVAILABLE"
    const clarificationRequired = !nonClarifiable && (
      effectiveAction === "clarify" || effectiveAction === "repair"
      || ambiguous || unresolved
      || /ambiguous|unresolved|missing_concept|fanout|objective_unchecked|plan_|source_missing|source_unknown|requirement/i.test(intent.reason ?? "")
    )
    return {
      ok: false as const,
      data: {
        code,
        reason: intent.reason,
        ...objectiveDetails(objective, pinned),
        publishVersion: pinned ?? objective?.publishVersion ?? null,
        ...(analysisId ? { analysisId } : {}),
        ...(effectiveAction ? { effectiveAction } : {}),
        ...(intent.policyId ? { policyId: intent.policyId } : {}),
        ...(intent.policyVersion !== undefined ? { policyVersion: intent.policyVersion } : {}),
        ...(intent.missingRequirements ? { missingRequirements: intent.missingRequirements } : {}),
        ruleOrigin: intent.ruleOrigin ?? null,
        semanticIntent: semanticIntent(intent),
        semanticEvidence: intent.semanticEvidence ?? null,
        dimensions: intent.dimensions ?? [],
        filters: intent.filters ?? [],
        unresolvedReferences: intent.unresolvedReferences ?? [],
        ambiguousReferences: intent.ambiguousReferences ?? [],
        missingConcepts: intent.missingConcepts ?? [],
        statements: intent.statements ?? [],
        clarificationRequired,
        ...(clarificationRequired ? { nextAction: "clarify" } : {}),
        instruction: code === "OBJECTIVE_CONTEXT_REQUIRED"
          ? "当前轮缺少经用户原话确认的目标上下文。请先向用户确认其目标，并用 data_prepare_query 以目标原文登记（targets 传用户原话中的目标）；若用户明确提出无关独立问题，同样用 data_prepare_query 以该问题目标登记。不得由 agent 自行声明 independent 绕过。"
          : clarificationRequired
            ? "当前 review 需要向用户澄清：调用 data_clarification(action=create, sourceType=\"intent\", sourceAnalysisId=analysisId, questionCode=..., options=[...]) 把歧义候选保存为服务端澄清问题，并向用户展示问题与候选；不得静默选择候选或反复改写 SQL 绕过。用户下一轮回答后先调用 data_clarification(action=answer) 恢复并应用答案，再重新规划/校验 SQL。"
            : "SQL 或目标上下文需要审查，不能确认其可安全服务当前目标。不得反复改写 SQL 绕过；请补充用户目标证据、澄清歧义或简化为可解析查询。",
      },
      error: {
        code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
        message: `${code}: 后端 SQL 语义分析返回 ${intent.reason}，需要 review${notExecuted}`,
      },
    }
  }
  return {
    ok: false as const,
    data: {
      code: "SQL_INTENT_ANALYSIS_UNAVAILABLE",
      ...(outcome.intent ? {
        reason: outcome.intent.reason,
        semanticIntent: semanticIntent(outcome.intent),
        semanticEvidence: outcome.intent.semanticEvidence ?? null,
        unresolvedReferences: outcome.intent.unresolvedReferences ?? [],
        missingConcepts: outcome.intent.missingConcepts ?? [],
      } : {}),
      instruction: "后端 SQL 语义分析或语义档案暂不可用；请稍后重试。不得在未完成目标上下文与意图检查时反复改写 SQL 绕过，也不得把故障解释成无来源或业务不存在。",
    },
    error: {
      code: ErrCodes.E_SQL_GUARD_UNAVAILABLE,
      message: `SQL 语义分析服务不可用，已失败关闭${notExecuted}：${outcome.message}`,
    },
  }
}
