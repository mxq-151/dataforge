/**
 * df-data-mode 服务端多轮澄清工具（WP4）：
 * - create：把归一/预检/review 暴露的歧义或候选保存为服务端可恢复问题；
 * - list：查询当前会话与跨 turn 待回答澄清；
 * - answer：提交用户选择/补充文本；支持跨 turn 根据用户本轮回复自动匹配待回答澄清，
 *   并把服务端 applied 结果同步回本地目标（概念变化时重置核查状态，要求重新规划/校验）。
 *
 * 服务端不自动执行 SQL 或确认计划；agent 也不得替用户预设或自动选择 rank=1 候选。
 */
import { arrayOf, bool, defineTool, num, objSchema, str } from "../../sdk/define-tool"
import type { AgentLike } from "../../sdk/execution"
import { sessionContextForAgent } from "../../sdk/session-context"
import type { OntologyClient, QueryClarificationVO } from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok } from "./presenters"
import {
  activateObjective,
  activeObjectives,
  observeUserMessages,
  requestedVersion,
  syncUnsupportedIndex,
  type DataRunState,
  type PendingClarification,
  type SessionObjective,
} from "./state"
import { dataToolContext } from "./tool-deps"
import { ensureClosedLoopContext, sha256Hex } from "./closure"

const CLARIFICATION_SOURCES = ["normalization", "intent", "plan", "probe", "fanout"] as const
const CLARIFICATION_STATUSES = ["open", "answered", "expired", "cancelled", "all"] as const

interface ClarificationToolInput {
  client: OntologyClient
  state: DataRunState
  agent?: AgentLike
  args: Record<string, unknown>
}

function optionalTrimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function stringList(value: unknown, field: string, maxItems: number): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
  }
  const list: string[] = []
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
    }
    const trimmed = item.trim()
    if (trimmed && !list.includes(trimmed)) list.push(trimmed)
  }
  if (list.length > maxItems) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${maxItems} 项`)
  }
  return list
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseJsonValue(text?: string | null): unknown {
  if (!text || typeof text !== "string") return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function parseOptions(value: unknown): { options: Array<Record<string, unknown>>; multiSelect: boolean } {
  if (typeof value === "string") return parseOptions(parseJsonValue(value))
  if (Array.isArray(value)) return { options: value.filter(isRecord), multiSelect: false }
  if (isRecord(value)) {
    return {
      options: Array.isArray(value.options) ? value.options.filter(isRecord) : [],
      multiSelect: value.multiSelect === true,
    }
  }
  return { options: [], multiSelect: false }
}

function normalizeOptions(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: options 至少包含一个候选，且每个候选必须有非空 id")
  }
  if (value.length > 20) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: options 最多 20 个候选")
  }
  const seen = new Set<string>()
  const options: Array<Record<string, unknown>> = []
  for (const raw of value) {
    if (!isRecord(raw)) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: options 每个候选必须是对象")
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : ""
    if (!id) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: options 每个候选必须有非空字符串 id")
    }
    if (seen.has(id)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: options 候选 id 重复: ${id}`)
    }
    seen.add(id)
    options.push({ ...raw, id })
  }
  return options
}

function presentClarification(row: QueryClarificationVO, fallbackContextId?: string) {
  const parsed = parseOptions(row.optionsJson)
  const answer = parseJsonValue(row.answerJson)
  return {
    clarificationId: row.clarificationId,
    ...(row.sessionContextId ?? fallbackContextId ? { sessionContextId: row.sessionContextId ?? fallbackContextId } : {}),
    ...(row.turnId ? { turnId: row.turnId } : {}),
    status: row.status,
    ...(row.sourceType ? { sourceType: row.sourceType } : {}),
    ...(row.sourceAnalysisId ? { sourceAnalysisId: row.sourceAnalysisId } : {}),
    ...(row.questionCode ? { questionCode: row.questionCode } : {}),
    ...(row.term ? { term: row.term } : {}),
    ...(row.ambiguityType ? { ambiguityType: row.ambiguityType } : {}),
    options: parsed.options,
    multiSelect: parsed.multiSelect,
    ...(row.objectiveId ? { objectiveId: row.objectiveId } : {}),
    ...(row.objectiveRevision !== undefined && row.objectiveRevision !== null
      ? { objectiveRevision: row.objectiveRevision } : {}),
    ...(row.planId ? { planId: row.planId } : {}),
    ...(row.planVersion !== undefined && row.planVersion !== null ? { planVersion: row.planVersion } : {}),
    ...(row.planHash ? { planHash: row.planHash } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
  }
}

function pendingExpired(pending: PendingClarification, now = Date.now()): boolean {
  if (!pending.expiresAt) return false
  const time = Date.parse(pending.expiresAt)
  return Number.isFinite(time) && time <= now
}

function prunePending(state: DataRunState): void {
  state.pendingClarifications = state.pendingClarifications
    .filter(item => !pendingExpired(item))
    .slice(-50)
}

function openPending(state: DataRunState): PendingClarification[] {
  prunePending(state)
  return state.pendingClarifications
}

function upsertPending(state: DataRunState, pending: PendingClarification): void {
  const existing = state.pendingClarifications.filter(item => item.clarificationId !== pending.clarificationId)
  existing.push(pending)
  state.pendingClarifications = existing.slice(-50)
}

function removePending(state: DataRunState, clarificationId: string): void {
  state.pendingClarifications = state.pendingClarifications
    .filter(item => item.clarificationId !== clarificationId)
}

function toPending(row: QueryClarificationVO, fallbackContextId: string, fallbackTurnId: string): PendingClarification {
  const parsed = parseOptions(row.optionsJson)
  return {
    clarificationId: row.clarificationId,
    sessionContextId: row.sessionContextId ?? fallbackContextId,
    turnId: row.turnId ?? fallbackTurnId,
    ...(row.sourceType ? { sourceType: row.sourceType } : {}),
    ...(row.sourceAnalysisId !== undefined ? { sourceAnalysisId: row.sourceAnalysisId } : {}),
    ...(row.questionCode !== undefined ? { questionCode: row.questionCode } : {}),
    ...(row.term !== undefined ? { term: row.term } : {}),
    ...(row.ambiguityType !== undefined ? { ambiguityType: row.ambiguityType } : {}),
    options: parsed.options,
    multiSelect: parsed.multiSelect,
    ...(row.objectiveId !== undefined ? { objectiveId: row.objectiveId } : {}),
    ...(row.objectiveRevision !== undefined ? { objectiveRevision: row.objectiveRevision } : {}),
    ...(row.planId !== undefined ? { planId: row.planId } : {}),
    ...(row.planVersion !== undefined ? { planVersion: row.planVersion } : {}),
    ...(row.planHash !== undefined ? { planHash: row.planHash } : {}),
    ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
    ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
  }
}

/** 仅按候选 id / label / valueCode 做确定性匹配；不按顺序取第一项。 */
function matchOptionIds(message: string, options: Array<Record<string, unknown>>): string[] {
  const normalized = message.replace(/\s+/g, "").toLowerCase()
  if (!normalized) return []
  const matched: string[] = []
  for (const option of options) {
    const id = typeof option.id === "string" ? option.id.trim() : ""
    if (!id) continue
    const candidates = new Set<string>([id])
    for (const key of ["label", "title", "name", "valueCode", "code"]) {
      const value = option[key]
      if (typeof value === "string" && value.trim()) candidates.add(value.trim())
    }
    for (const candidate of candidates) {
      const norm = candidate.replace(/\s+/g, "").toLowerCase()
      if (!norm) continue
      if (normalized === norm || (norm.length >= 2 && normalized.includes(norm))) {
        matched.push(id)
        break
      }
    }
  }
  return [...new Set(matched)]
}

function objectiveViewForClarification(objective: SessionObjective) {
  return {
    objectiveId: objective.objectiveId,
    targetRaw: objective.targetRaw,
    ...(objective.targetConceptId ? { targetConceptId: objective.targetConceptId } : {}),
    ...(objective.targetAssetId ? { targetAssetId: objective.targetAssetId } : {}),
    status: objective.status,
    ...(objective.publishVersion !== undefined ? { publishVersion: objective.publishVersion } : {}),
    activatedTurnId: objective.activatedTurnId ?? null,
  }
}

async function handleCreate(input: ClarificationToolInput, runtime: ReturnType<typeof dataToolContext>["runtime"]) {
  const { client, state, agent, args } = input
  const sourceType = optionalTrimmed(args.sourceType)
  if (!sourceType || !CLARIFICATION_SOURCES.includes(sourceType as typeof CLARIFICATION_SOURCES[number])) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      `E_ARGS: sourceType 必须是 ${CLARIFICATION_SOURCES.join(" / ")} 之一`)
  }
  const questionCode = optionalTrimmed(args.questionCode)
  if (!questionCode) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: questionCode 不能为空（用于稳定标识澄清问题类型）")
  }
  if (questionCode.length > 200) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: questionCode 最长 200 字符")
  const term = optionalTrimmed(args.term)
  if (term && term.length > 200) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: term 最长 200 字符")
  const ambiguityType = optionalTrimmed(args.ambiguityType)
  if (ambiguityType && ambiguityType.length > 128) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: ambiguityType 最长 128 字符")
  const sourceAnalysisId = optionalTrimmed(args.sourceAnalysisId)
  const options = normalizeOptions(args.options)
  if (args.multiSelect !== undefined && args.multiSelect !== null && typeof args.multiSelect !== "boolean") {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: multiSelect 必须是布尔值")
  }
  const multiSelect = args.multiSelect === true
  const ttlHours = args.ttlHours === undefined || args.ttlHours === null
    ? undefined : boundedInt(args.ttlHours, 24, 1, 168)

  const pinned = requestedVersion(agent, state, runtime, typeof args.publishVersion === "number" ? args.publishVersion : undefined)
  if (typeof pinned !== "number") {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 会话未绑定本体发布版；请确认数据源选择或由会话上下文提供 publishVersion 后再创建澄清问题")
  }
  const datasource = sessionContextForAgent(agent)?.datasource?.name?.trim()
  if (!datasource) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_SQL_DATASOURCE: 当前 data-agent 会话没有数据源上下文；澄清问题需要绑定服务端会话，请先在数据探索页选择数据源")
  }

  const objectiveIdArg = optionalTrimmed(args.objectiveId)
  let objective: SessionObjective | undefined
  if (objectiveIdArg) {
    objective = state.objectives.get(objectiveIdArg)
    if (!objective) {
      throw new ToolFailure(ErrCodes.E_ARGS,
        `E_ARGS: 未知 objectiveId=${objectiveIdArg}；只能关联本会话已登记的目标，不能伪造目标`)
    }
  } else {
    const active = activeObjectives(state)
    if (active.length === 1) objective = active[0]
  }

  const context = await ensureClosedLoopContext({
    client, state, agent, datasource, publishVersion: pinned,
  })
  let objectiveRevision: number | undefined
  let planId: string | undefined
  let planVersion: number | undefined
  let planHash: string | undefined
  if (objective) {
    const binding = state.backend?.objectives.get(objective.objectiveId)
    if (!binding) {
      throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR,
        `E_CLOSURE_OBJECTIVE_MISSING: 目标 ${objective.objectiveId} 未完成服务端登记`)
    }
    objectiveRevision = binding.revision
    if (binding.planStatus === "confirmed" && binding.planRevision === binding.revision
        && binding.planId && binding.planVersion && binding.planHash) {
      planId = binding.planId
      planVersion = binding.planVersion
      planHash = binding.planHash
    }
  }
  const optionIds = options.map(option => String(option.id))
  const idempotencyKey = `data-agent-clarify:${sha256Hex([
    context.sessionContextId, sourceType, objective?.objectiveId ?? "", String(objectiveRevision ?? ""),
    planId ?? "", String(planVersion ?? ""), planHash ?? "", questionCode, term ?? "",
    ambiguityType ?? "", optionIds.join(","),
  ].join("|")).slice(0, 40)}`

  const row = await client.createClarification(context.sessionContextId, {
    turnId: state.turnId,
    sourceType,
    ...(sourceAnalysisId ? { sourceAnalysisId } : {}),
    ...(objective ? { objectiveId: objective.objectiveId } : {}),
    ...(objectiveRevision !== undefined ? { objectiveRevision } : {}),
    ...(planId ? { planId, planVersion, planHash } : {}),
    questionCode,
    ...(term ? { term } : {}),
    ...(ambiguityType ? { ambiguityType } : {}),
    options,
    multiSelect,
    ...(ttlHours !== undefined ? { ttlHours } : {}),
    idempotencyKey,
  })
  if (!row?.clarificationId) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, "E_CLARIFICATION_CREATE_FAILED: 服务端未返回 clarificationId")
  }
  const pending = toPending(row, context.sessionContextId, state.turnId)
  if (row.status === "open") upsertPending(state, pending)
  return ok({
    ok: true,
    action: "create",
    clarification: presentClarification(row, context.sessionContextId),
    pendingCount: openPending(state).length,
    nextAction: "请向用户展示问题与候选选项并等待回答；不得替用户选择、不得把第一项当默认答案，也不得绕过澄清直接执行。下一轮用户回答后先调用 data_clarification(action=answer) 恢复并应用答案，再重新规划/校验。",
  })
}

async function handleList(input: ClarificationToolInput) {
  const { client, state, args } = input
  const statusArg = optionalTrimmed(args.status) ?? "open"
  if (!CLARIFICATION_STATUSES.includes(statusArg as typeof CLARIFICATION_STATUSES[number])) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      `E_ARGS: status 必须是 ${CLARIFICATION_STATUSES.join(" / ")} 之一`)
  }
  const limit = boundedInt(args.limit, 50, 1, 200)
  prunePending(state)
  const contextIds = new Set<string>()
  if (state.backend?.contextId) contextIds.add(state.backend.contextId)
  for (const pending of state.pendingClarifications) contextIds.add(pending.sessionContextId)

  const warnings: string[] = []
  const byId = new Map<string, ReturnType<typeof presentClarification>>()
  for (const contextId of contextIds) {
    try {
      const rows = await client.listClarifications(
        contextId, statusArg === "all" ? undefined : statusArg, limit,
      )
      for (const row of rows ?? []) {
        if (!row?.clarificationId) continue
        byId.set(row.clarificationId, presentClarification(row, contextId))
        if (row.status !== "open") removePending(state, row.clarificationId)
        else upsertPending(state, toPending(row, contextId, state.turnId))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`clarification_list_failed:${contextId}: ${message}`)
    }
  }
  const clarifications = [...byId.values()].sort((left, right) =>
    String((right as { createdAt?: string }).createdAt ?? "").localeCompare(String((left as { createdAt?: string }).createdAt ?? "")))
  const pending = openPending(state)
  if (statusArg === "open") {
    for (const item of pending) {
      if (!byId.has(item.clarificationId)) {
        byId.set(item.clarificationId, {
          clarificationId: item.clarificationId,
          sessionContextId: item.sessionContextId,
          status: "open",
          ...(item.sourceType ? { sourceType: item.sourceType } : {}),
          ...(item.questionCode ? { questionCode: item.questionCode } : {}),
          ...(item.term ? { term: item.term } : {}),
          ...(item.ambiguityType ? { ambiguityType: item.ambiguityType } : {}),
          options: item.options,
          multiSelect: item.multiSelect,
          ...(item.objectiveId ? { objectiveId: item.objectiveId } : {}),
          ...(item.objectiveRevision !== undefined && item.objectiveRevision !== null
            ? { objectiveRevision: item.objectiveRevision } : {}),
          ...(item.planId ? { planId: item.planId } : {}),
          ...(item.planVersion !== undefined && item.planVersion !== null
            ? { planVersion: item.planVersion } : {}),
          ...(item.planHash ? { planHash: item.planHash } : {}),
          ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
          ...(item.createdAt ? { createdAt: item.createdAt } : {}),
        })
      }
    }
  }
  return ok({
    ok: true,
    action: "list",
    status: statusArg,
    clarifications: statusArg === "open" ? [...byId.values()] : clarifications,
    count: (statusArg === "open" ? [...byId.values()] : clarifications).length,
    pendingCount: pending.length,
    warnings,
    ...(statusArg === "open" && (statusArg === "open" ? [...byId.values()] : clarifications).length > 0
      ? { nextAction: "存在待回答/未关闭澄清；请向用户展示问题与候选选项，并在用户回答后调用 data_clarification(action=answer) 恢复。" }
      : {}),
  })
}

async function handleAnswer(input: ClarificationToolInput) {
  const { client, state, agent, args } = input
  observeUserMessages(agent, state)
  const clarificationIdArg = optionalTrimmed(args.clarificationId)
  const explicitOptionIds = stringList(args.optionIds, "optionIds", 10)
  const freeTextArg = optionalTrimmed(args.freeText)
  if (freeTextArg && freeTextArg.length > 4000) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: freeText 最长 4000 字符")
  }
  if (explicitOptionIds.length > 0 && freeTextArg) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_ARGS: optionIds 与 freeText 不能同时提交；freeText 只能单独提交用于重新归一")
  }
  prunePending(state)

  let row: QueryClarificationVO
  let pendingLocal: PendingClarification | undefined
  let derivedOptionIds: string[] = []
  let derivedFreeText: string | undefined

  if (clarificationIdArg) {
    pendingLocal = state.pendingClarifications.find(item => item.clarificationId === clarificationIdArg)
    row = await client.getClarification(clarificationIdArg)
  } else {
    const pending = openPending(state)
    if (pending.length === 0) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_CLARIFICATION_NOT_FOUND: 当前没有待回答的澄清问题")
    }
    const currentMessage = state.userMessageSource === "session-events"
      ? state.currentUserMessage?.text?.trim() : undefined
    let chosen: PendingClarification | undefined
    if (explicitOptionIds.length > 0) {
      const matches = pending.filter(item =>
        item.options.length > 0
        && explicitOptionIds.every(id => item.options.some(option => String(option.id) === id)))
      if (matches.length === 1) chosen = matches[0]
      else if (matches.length > 1) {
        const prior = matches.filter(item => item.turnId !== state.turnId)
        if (prior.length === 1) chosen = prior[0]
        else {
          throw new ToolFailure(ErrCodes.E_ARGS,
            `E_CLARIFICATION_AMBIGUOUS: 多个待回答澄清都包含所选候选，请传入 clarificationId；候选澄清：${matches.map(item => item.clarificationId).join(", ")}`)
        }
      } else {
        throw new ToolFailure(ErrCodes.E_ARGS,
          `E_CLARIFICATION_OPTION_INVALID: 当前待回答澄清中没有包含这些候选：${explicitOptionIds.join(", ")}`)
      }
    } else if (freeTextArg) {
      const candidates = pending.filter(item => item.turnId !== state.turnId)
      const pool = candidates.length > 0 ? candidates : pending
      if (pool.length === 1) chosen = pool[0]
      else {
        throw new ToolFailure(ErrCodes.E_ARGS,
          `E_CLARIFICATION_AMBIGUOUS: 存在多个待回答澄清，提交 freeText 前请传入 clarificationId：${pool.map(item => item.clarificationId).join(", ")}`)
      }
    } else {
      if (!currentMessage) {
        throw new ToolFailure(ErrCodes.E_ARGS,
          "E_CLARIFICATION_ANSWER_REQUIRED: 未取得可验证的本轮用户回复；请传入 clarificationId 与 optionIds 或 freeText，或向用户确认后重试")
      }
      const prior = pending.filter(item => item.turnId !== state.turnId)
      if (prior.length === 0) {
        throw new ToolFailure(ErrCodes.E_ARGS,
          "E_CLARIFICATION_ANSWER_REQUIRED: 当前没有上一轮待回答的澄清；若为本轮追问请显式传入 clarificationId 或 optionIds/freeText")
      }
      const matched = prior
        .map(item => ({ pending: item, optionIds: matchOptionIds(currentMessage, item.options) }))
        .filter(item => item.optionIds.length > 0)
      if (matched.length === 1) {
        chosen = matched[0].pending
        derivedOptionIds = matched[0].optionIds
      } else if (matched.length > 1) {
        throw new ToolFailure(ErrCodes.E_ARGS,
          `E_CLARIFICATION_AMBIGUOUS: 本轮回复同时命中多个待回答澄清的候选，请传入 clarificationId：${matched.map(item => `${item.pending.clarificationId}(${item.optionIds.join("/")})`).join(", ")}`)
      } else if (prior.length === 1) {
        chosen = prior[0]
        derivedFreeText = currentMessage.slice(0, 4000)
      } else {
        throw new ToolFailure(ErrCodes.E_ARGS,
          `E_CLARIFICATION_AMBIGUOUS: 存在多个待回答澄清且本轮回复未唯一命中候选，请向用户确认或传入 clarificationId：${prior.map(item => item.clarificationId).join(", ")}`)
      }
    }
    if (!chosen) {
      throw new ToolFailure(ErrCodes.E_ARGS, "E_CLARIFICATION_NOT_FOUND: 未找到可回答的澄清问题")
    }
    pendingLocal = chosen
    row = await client.getClarification(chosen.clarificationId)
  }

  const contextId = row.sessionContextId ?? pendingLocal?.sessionContextId
  const present = presentClarification(row, contextId)
  if (row.status !== "open") {
    removePending(state, row.clarificationId)
    throw new ToolFailure(ErrCodes.E_ARGS,
      `E_CLARIFICATION_NOT_OPEN: 澄清问题状态为 ${row.status}，不能再次回答；请重新请求澄清或按已回答结果继续`)
  }
  const parsedOptions = parseOptions(row.optionsJson)
  const options = parsedOptions.options.length > 0 ? parsedOptions.options : pendingLocal?.options ?? []
  const optionById = new Map(options.map(option => [String(option.id), option]))
  const currentMessage = state.userMessageSource === "session-events"
    ? state.currentUserMessage?.text?.trim() : undefined

  let finalOptionIds = explicitOptionIds.length > 0 ? explicitOptionIds : derivedOptionIds
  let finalFreeText = freeTextArg ?? derivedFreeText
  if (finalOptionIds.length === 0 && !finalFreeText && currentMessage) {
    const matched = matchOptionIds(currentMessage, options)
    if (matched.length > 0) finalOptionIds = matched
    else finalFreeText = currentMessage.slice(0, 4000)
  }
  if (finalOptionIds.length === 0 && !finalFreeText) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_CLARIFICATION_ANSWER_REQUIRED: 必须选择候选或提供补充文本，不能提交空答案")
  }
  if (finalOptionIds.length > 0 && finalFreeText) {
    throw new ToolFailure(ErrCodes.E_ARGS,
      "E_ARGS: optionIds 与 freeText 不能同时提交；freeText 只能单独提交用于重新归一")
  }
  if (finalOptionIds.length > 0) {
    for (const optionId of finalOptionIds) {
      if (!optionById.has(optionId)) {
        throw new ToolFailure(ErrCodes.E_ARGS,
          `E_CLARIFICATION_OPTION_INVALID: 候选不在服务端问题集合中: ${optionId}`)
      }
    }
    if (finalOptionIds.length > 1 && !parsedOptions.multiSelect) {
      throw new ToolFailure(ErrCodes.E_ARGS,
        "E_CLARIFICATION_MULTI_SELECT_NOT_ALLOWED: 该问题为单选，本轮回复命中了多个候选，请向用户澄清唯一选项")
    }
  }

  const chosenOptions = finalOptionIds.map(id => optionById.get(id)).filter((option): option is Record<string, unknown> => !!option)
  const singleChosen = chosenOptions.length === 1 ? chosenOptions[0] : undefined
  const conceptChoice = !!singleChosen && (
    (typeof singleChosen.conceptId === "string" && singleChosen.conceptId.trim() !== "")
    || String(singleChosen.id ?? "").startsWith("concept:")
  )
  const createNewObjectiveRevision = Boolean(row.objectiveId && conceptChoice)
  const idempotencyKey = `data-agent-answer:${row.clarificationId}:${sha256Hex(JSON.stringify({
    optionIds: finalOptionIds, freeText: finalFreeText ?? null,
  })).slice(0, 24)}`

  let answered: QueryClarificationVO
  try {
    answered = await client.answerClarification(row.clarificationId, {
      ...(finalOptionIds.length > 0 ? { optionIds: finalOptionIds } : {}),
      ...(finalFreeText ? { freeText: finalFreeText } : {}),
      ...(row.objectiveRevision !== undefined && row.objectiveRevision !== null
        ? { expectedObjectiveRevision: row.objectiveRevision } : {}),
      ...(row.planHash ? { expectedPlanHash: row.planHash } : {}),
      idempotencyKey,
      ...(createNewObjectiveRevision ? { createNewObjectiveRevision: true } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/clarification_expired|clarification_cancelled|clarification_already_answered|clarification_stale|clarification_not_open/.test(message)) {
      removePending(state, row.clarificationId)
    }
    throw error
  }

  const answerRaw = parseJsonValue(answered.answerJson)
  const answer = isRecord(answerRaw) ? answerRaw : {}
  const appliedObjectiveId = typeof answer.objectiveId === "string" ? answer.objectiveId : undefined
  const appliedConceptId = typeof answer.appliedConceptId === "string" && answer.appliedConceptId.trim()
    ? answer.appliedConceptId.trim() : undefined
  const appliedAssetId = typeof answer.appliedAssetId === "string" && answer.appliedAssetId.trim()
    ? answer.appliedAssetId.trim() : undefined
  const appliedMetricId = typeof answer.appliedMetricId === "string" && answer.appliedMetricId.trim()
    ? answer.appliedMetricId.trim() : undefined
  const appliedRevision = typeof answer.appliedObjectiveRevision === "number"
    ? answer.appliedObjectiveRevision
    : typeof answered.objectiveRevision === "number" ? answered.objectiveRevision : undefined
  const planChangeRequired = answer.planChangeRequired === true
  const requiresRenormalization = answer.requiresRenormalization === true
  const targetChanged = Boolean(appliedConceptId || appliedAssetId || appliedMetricId)

  removePending(state, row.clarificationId)
  const invalidatedIds: string[] = []
  const objectiveId = row.objectiveId ?? pendingLocal?.objectiveId ?? appliedObjectiveId
  if (objectiveId && targetChanged) {
    const remaining = state.pendingClarifications.filter(item => {
      if (item.objectiveId !== objectiveId) return true
      invalidatedIds.push(item.clarificationId)
      return false
    })
    state.pendingClarifications = remaining
  }

  let updatedObjective: SessionObjective | undefined
  if (objectiveId) {
    const objective = state.objectives.get(objectiveId)
    if (objective) {
      updatedObjective = objective
      if (appliedConceptId) objective.targetConceptId = appliedConceptId
      const appliedTargetAsset = appliedMetricId ?? appliedAssetId
      if (appliedTargetAsset) objective.targetAssetId = appliedTargetAsset
      if (targetChanged) {
        objective.status = "unchecked"
        objective.suspendedFromStatus = undefined
        objective.sourceAssessment = undefined
        objective.lastCheckedAt = undefined
        objective.lastAttemptAt = undefined
        objective.targetNames = [...new Set(
          [objective.targetRaw, appliedConceptId].filter((value): value is string => !!value && value.trim().length >= 2),
        )]
        syncUnsupportedIndex(state, objective)
        // 服务端当前 turn 会话中的目标仍绑定旧概念；删除绑定以在下次同步时重新登记新修订。
        state.backend?.objectives.delete(objectiveId)
      } else if (planChangeRequired) {
        const backendBinding = state.backend?.objectives.get(objectiveId)
        if (backendBinding) {
          delete backendBinding.planId
          delete backendBinding.planVersion
          delete backendBinding.planHash
          delete backendBinding.planStatus
          delete backendBinding.planRevision
          backendBinding.confirmedRevisions = []
        }
      }
      state.turnMode = "objectives"
      state.generalQuery = undefined
      activateObjective(objective, state.turnId)
    }
  }

  const answerView = {
    ...answer,
    ...(finalOptionIds.length > 0 ? { optionIds: finalOptionIds } : {}),
    ...(finalFreeText ? { freeText: finalFreeText } : {}),
    requiresRenormalization,
    planChangeRequired,
    ...(appliedConceptId ? { appliedConceptId } : {}),
    ...(appliedAssetId ? { appliedAssetId } : {}),
    ...(appliedMetricId ? { appliedMetricId } : {}),
    ...(appliedRevision !== undefined ? { appliedObjectiveRevision: appliedRevision } : {}),
  }
  return ok({
    ok: true,
    action: "answer",
    recovered: true,
    clarification: presentClarification(answered, contextId),
    answer: answerView,
    applied: {
      objectiveId: objectiveId ?? null,
      objectiveRevision: appliedRevision ?? null,
      conceptId: appliedConceptId ?? null,
      assetId: appliedAssetId ?? null,
      metricId: appliedMetricId ?? null,
      planChangeRequired,
      requiresRenormalization,
    },
    ...(updatedObjective ? { objective: objectiveViewForClarification(updatedObjective) } : {}),
    ...(invalidatedIds.length > 0
      ? {
          invalidatedClarificationIds: invalidatedIds,
          clarificationNotice: "目标修订已变化，同目标下其他待回答澄清已失效；需要时请重新创建或获取澄清问题。",
        }
      : {}),
    pendingCount: openPending(state).length,
    nextAction: requiresRenormalization
      ? "用户以补充文本回答：请将该 freeText 作为目标原文重新 data_prepare_query 更新口径，再按候选重新生成并校验 SQL，不得把自由文本直接当标准口径。"
      : (targetChanged || planChangeRequired)
        ? "澄清已应用并更新目标/计划状态：请重新完成目标核查、计划确认与 SQL 预检/校验，不得复用旧计划或直接执行未重新校验的 SQL。"
        : "澄清已应用：请结合所选候选继续规划并重新校验 SQL，不得直接执行未重新校验的 SQL。",
  })
}

export function createClarificationTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_clarification",
      description: [
        "服务端多轮澄清：create 保存歧义问题与候选（可恢复、按内容去重），list 查看待回答澄清，answer 提交用户回答。",
        "create 用于归一歧义、review/clarify、来源/计划/探查/fanout 歧义需要用户选择时：必须给出非空 options（每项至少含唯一 id，可含 label/description/conceptId/metricId/assetId 等），把问题展示给用户并等待回答；不得替用户选择或把第一项当默认答案，也不得绕过澄清直接执行 SQL。",
        "目标 Concept/Metric 选择类候选如需改变目标，应在候选中提供 conceptId（以及适用的 metricId/assetId）；仅改维度/过滤/绑定的候选不要提供 conceptId，避免误改目标。",
        "answer 支持显式 clarificationId + optionIds/freeText；也支持跨轮恢复：省略 clarificationId 时按上一轮待回答澄清与用户本轮回复的候选 label/id 做确定性匹配；未命中任何候选且只有一个待回答问题时，用户原文会作为 freeText 提交并要求重新归一。",
        "回答后服务端不自动执行 SQL 或确认计划；工具会同步目标/计划状态并给出 nextAction，必须按提示重新归一/确认计划/校验 SQL。stale/expired 问题不会应用到新修订，需重新获取澄清。",
      ].join("\n"),
      parameters: objSchema(
        {
          action: { type: "string", enum: ["create", "list", "answer"] },
          sourceType: { type: "string", enum: [...CLARIFICATION_SOURCES], description: "create 必填：问题来源" },
          sourceAnalysisId: { type: "string", description: "可选：产生问题的分析/预检 analysisId" },
          questionCode: { type: "string", description: "create 必填：澄清问题类型/稳定编码" },
          term: { type: "string", description: "可选：歧义涉及的术语或字段名" },
          ambiguityType: { type: "string", description: "可选：歧义类型（如 concept/metric/fieldOrValue/scope）" },
          options: {
            type: "array",
            items: { type: "object" },
            description: "create 必填：候选对象数组，每项必须有唯一非空 id；可附带 label/description/conceptId/metricId/assetId 等",
          },
          objectiveId: { type: "string", description: "可选：关联本会话已登记目标；省略时若唯一 active 目标则自动关联" },
          multiSelect: { ...bool, description: "create 可选：是否多选，默认单选" },
          ttlHours: { type: "integer", minimum: 1, maximum: 168, description: "create 可选：有效期小时，默认 24" },
          clarificationId: { type: "string", description: "answer 可选：指定澄清 ID；省略时根据待回答澄清与本轮用户回复恢复" },
          optionIds: { ...arrayOf(str), description: "answer 可选：选中的候选 id 列表；单选问题最多一个" },
          freeText: { type: "string", description: "answer 可选：自由补充文本（只能单独提交，将作为重新归一输入）" },
          status: { type: "string", enum: [...CLARIFICATION_STATUSES], description: "list 可选：筛选状态，默认 open" },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "list 可选：返回上限，默认 50" },
          publishVersion: { ...num, description: "兼容保留；会话钉版优先，传入其它版本不会换版" },
        },
        ["action"],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const action = optionalTrimmed(args.action)
        if (!action || !["create", "list", "answer"].includes(action)) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: action 必须是 create / list / answer")
        }
        const input: ClarificationToolInput = {
          client: gateway.client, state, agent: exec.agent, args,
        }
        if (action === "create") return await handleCreate(input, runtime)
        if (action === "list") return await handleList(input)
        return await handleAnswer(input)
      },
    }),
  ]
}
