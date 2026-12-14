import type { OntologyMetaVO } from "../../core/gateway/client"
import { arrayOf, defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { messageOf, ok, withMeta } from "./presenters"
import {
  activateObjective,
  activeObjectives,
  buildObjectiveContext,
  normalizeMetricKey,
  objectiveSourceTurnId,
  objectiveGap,
  observeUserMessages,
  rememberDiscoveredVersion,
  requestedVersion,
  suspendAllObjectives,
  suspendObjective,
  syncUnsupportedIndex,
  verifyUserEvidence,
  type EvidenceVerification,
  type ObjectiveSourceAssessment,
  type SessionObjective,
} from "./state"
import { dataToolContext } from "./tool-deps"

type ObjectiveAction = "continue" | "switch" | "add" | "suspend" | "general_query"

function objectiveView(objective: SessionObjective) {
  return {
    objectiveId: objective.objectiveId,
    targetRaw: objective.targetRaw,
    ...(objective.targetConceptId ? { targetConceptId: objective.targetConceptId } : {}),
    ...(objective.targetAssetId ? { targetAssetId: objective.targetAssetId } : {}),
    status: objective.status,
    sourceTurnId: objective.sourceTurnId,
    userMessageEvidence: objective.userMessageEvidence,
    userMessageId: objective.userMessageId,
    ...(objective.publishVersion !== undefined ? { publishVersion: objective.publishVersion } : {}),
    ...(objective.policyId ? { policyId: objective.policyId } : {}),
    ...(objective.sourceAssessment ? { sourceAssessment: objective.sourceAssessment } : {}),
    ...(objective.lastCheckedAt ? { lastCheckedAt: objective.lastCheckedAt } : {}),
    ...(objective.lastAttemptAt ? { lastAttemptAt: objective.lastAttemptAt } : {}),
    activatedTurnId: objective.activatedTurnId ?? null,
    activationHistory: objective.activationHistory,
  }
}

function clarification(verification: Extract<EvidenceVerification, { ok: false }>, state: ReturnType<typeof dataToolContext>["state"]) {
  return {
    ok: false as const,
    data: {
      code: verification.code,
      needsClarification: true,
      ...(verification.matchCount !== undefined ? { matchCount: verification.matchCount } : {}),
      activeObjectiveIds: activeObjectives(state).map(objective => objective.objectiveId),
      turnMode: state.turnMode ?? null,
      objectiveContext: buildObjectiveContext(state),
      availableEvidence: state.userMessages.map(message => ({
        messageId: message.messageId,
        sourceTurnId: message.turnId ?? message.sourceTurnId,
        text: message.text,
        current: message.messageId === state.currentUserMessage?.messageId,
      })),
    },
    error: {
      code: verification.code,
      message: verification.message,
    },
  }
}

function requireObjective(state: ReturnType<typeof dataToolContext>["state"], objectiveId: unknown): SessionObjective {
  const id = String(objectiveId ?? "").trim()
  if (!id) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: continue/switch/suspend 需要 objectiveId")
  const objective = state.objectives.get(id)
  if (!objective) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: 未知 objectiveId=${id}；只能继续或切换本会话已登记的目标，不能伪造目标`)
  }
  return objective
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** 只允许明确、单一的独立问题；包含旧目标、否定/转折或指代疑问时交由用户澄清。 */
function isExplicitIndependentMessage(text: string, state?: {
  objectives: Map<string, {
    targetRaw: string
    userMessageEvidence?: string
    targetConceptId?: string
    targetAssetId?: string
    targetNames?: string[]
  }>
}): boolean {
  const normalized = text.replace(/\s+/g, "").toLowerCase()
  if (!normalized || /[?？]|(?:那|呢|继续|追问|上面|之前|刚才|这个|那个|另外|同时|以及|还有|顺便|顺带|接着|然后|但是|不过|如果|不是|不要|不想|不看|不用|无需|不得|不能|并非|而非|代替|冒充|排除|除外|除了|除开)/.test(normalized)) {
    return false
  }
  if (state) {
    for (const objective of state.objectives.values()) {
      const references = [objective.targetRaw, objective.targetConceptId, objective.targetAssetId,
        ...(objective.targetNames ?? [])]
      for (const reference of references) {
        if (!reference) continue
        const target = reference.replace(/\s+/g, "").toLowerCase()
        if (target.length >= 2 && normalized.includes(target)) return false
      }
    }
  }
  return true
}

export function createMetricTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_check_metric_support",
      description: [
        "登记、继续、切换或核查用户的数据目标，并维护跨 turn 的 objective 状态。",
        "action=continue 用 objectiveId 继续历史目标，evidenceText 可来自当前或被引用的历史用户消息；action=switch/add 与 general_query 必须提供当前轮用户原话的精确子串 evidenceText。",
        "仅凭 purpose、objectiveId、targetMetric 或 SQL 不能切换目标；证据不成立时返回 needsClarification 且不改变 active 目标。",
        "add/switch 的新目标在提供 missingSources 时立即核查；未提供则登记为 unchecked。精确命中 Metric 只代表 definition_found，不代表来源完整。",
        "general_query 用于用户明确提出的无关独立问题：挂起当前轮旧目标并登记显式 general_query；无法确定时不要调用，SQL 门禁会要求后端 review。",
        "核查返回 definition_found / partial / unsupported / unknown；unknown 不覆盖已有 unsupported 证据。",
      ].join("\n"),
      parameters: objSchema(
        {
          action: {
            type: "string",
            enum: ["continue", "switch", "add", "suspend", "general_query"],
            description: "未传时：有 objectiveId 按 continue，否则按 add；两者仍需 evidenceText",
          },
          objectiveId: { type: "string", description: "已有目标 ID；continue/suspend 必填，switch 可指定被替换的旧目标" },
          targetMetric: { type: "string", description: "目标原文/指标名；add/switch 新目标必填，continue 若传入必须与原目标一致" },
          evidenceText: { type: "string", description: "用户原始消息的精确子串；switch/add/general_query 必须来自当前轮，continue 可引用历史轮" },
          evidenceTurnId: { type: "string", description: "可选：证据所在 DataForge turnId，用于消除跨轮重复文本歧义" },
          evidenceMessageId: { type: "string", description: "可选：证据所在 dsh 用户消息 ID，用于消除歧义" },
          targetConceptId: str,
          targetAssetId: str,
          policyId: str,
          missingSources: { ...arrayOf(str), description: "缺失来源及其同义词，如 [\"退货\",\"退款\",\"return\",\"refund\"]；提供后执行来源检索" },
          recheck: { type: "boolean", description: "continue 时显式要求重新核查；unknown 不会覆盖已有 unsupported" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
        },
        [],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        observeUserMessages(exec.agent, state)

        const requestedAction = optionalString(args.action) as ObjectiveAction | undefined
        if (requestedAction && !["continue", "switch", "add", "suspend", "general_query"].includes(requestedAction)) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: 不支持的 action=${requestedAction}`)
        }
        const objectiveIdArg = optionalString(args.objectiveId)
        const target = optionalString(args.targetMetric)
        const action: ObjectiveAction = requestedAction ?? (objectiveIdArg && !target ? "continue" : "add")
        const evidenceQuery = {
          evidenceText: optionalString(args.evidenceText) ?? "",
          evidenceTurnId: optionalString(args.evidenceTurnId),
          evidenceMessageId: optionalString(args.evidenceMessageId),
        }

        if (action === "general_query") {
          const verified = verifyUserEvidence(state, { ...evidenceQuery, currentOnly: true })
          if (!verified.ok) return clarification(verified, state)
          const independent = isExplicitIndependentMessage(verified.message.text, state)
          if (!independent) {
            return clarification({ ok: false, code: "GENERAL_QUERY_NOT_EXPLICIT",
              message: "当前消息包含指标、否定、疑问或多目标上下文，不能仅凭片段登记 general_query；请明确提出与历史目标无关的独立查询。" }, state)
          }
          suspendAllObjectives(state)
          state.turnMode = "general_query"
          state.generalQuery = {
            turnId: state.turnId,
            evidenceText: verified.evidenceText,
            messageId: verified.message.messageId,
            sourceTurnId: objectiveSourceTurnId(verified.message, state),
            registeredAt: new Date().toISOString(),
          }
          return ok({
            ok: true,
            decision: "general_query",
            turnMode: "general_query",
            generalQuery: state.generalQuery,
            activeObjectiveIds: [],
            objectiveContext: buildObjectiveContext(state),
            instruction: "已根据本轮用户原话登记独立普通查询；历史目标以 suspended+gateStatus 保留在 objectiveContext 中，显式引用旧 unsupported 目标仍会被后端检查。",
          })
        }

        if (action === "suspend") {
          const objective = requireObjective(state, objectiveIdArg)
          const verified = verifyUserEvidence(state, { ...evidenceQuery, currentOnly: true })
          if (!verified.ok) return clarification(verified, state)
          suspendObjective(objective)
          state.turnMode = "objectives"
          state.generalQuery = undefined
          return ok({
            ok: true,
            decision: "suspended",
            objective: objectiveView(objective),
            activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
            objectiveContext: buildObjectiveContext(state),
          })
        }

        if (action === "continue") {
          const objective = requireObjective(state, objectiveIdArg)
          const verified = verifyUserEvidence(state, evidenceQuery)
          if (!verified.ok) return clarification(verified, state)
          if (target && normalizeMetricKey(target) !== objective.targetKey) {
            throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: continue 不能更换 targetMetric；更换目标请显式使用 action=switch 并提供本轮用户证据")
          }
          const targetEvidence = await targetEvidenceFailure(state, verified.evidenceText,
            objective.targetRaw, optionalString(args.targetConceptId), optionalString(args.targetAssetId),
            gateway, requestedVersion(exec.agent, state, runtime), objective)
          if (targetEvidence.failure) return targetEvidence.failure
          objective.targetNames = targetEvidence.names
          state.turnMode = "objectives"
          state.generalQuery = undefined
          activateObjective(objective, state.turnId)
          objective.activationHistory.push({
            action,
            turnId: state.turnId,
            evidenceText: verified.evidenceText,
            messageId: verified.message.messageId,
            sourceTurnId: objectiveSourceTurnId(verified.message, state),
            registeredAt: new Date().toISOString(),
          })
          const missingSources = normalizeMissingSources(args.missingSources)
          const shouldCheck = args.recheck === true || missingSources.length > 0
          if (!shouldCheck) {
            return ok({
              ok: true,
              decision: objective.status,
              continued: true,
              objective: objectiveView(objective),
              activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
              objectiveContext: buildObjectiveContext(state),
              evidence: evidenceView(verified, state),
              message: "已按用户历史/当前原话重新激活原目标；未重新核查，保留既有状态与 sourceAssessment。需要重查时传 recheck=true 和 missingSources。",
            })
          }
          return checkObjective({
            args, exec, state, runtime, gateway, objective, target: objective.targetRaw,
            missingSources, verified, pinned: requestedVersion(exec.agent, state, runtime),
            activationAction: action,
          })
        }

        // add / switch 都必须引用本轮用户原话。
        const verified = verifyUserEvidence(state, { ...evidenceQuery, currentOnly: true })
        if (!verified.ok) return clarification(verified, state)
        if (!target) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: action=${action} 需要 targetMetric（新目标原文）`)
        }
        const targetKey = normalizeMetricKey(target)
        const targetConceptId = optionalString(args.targetConceptId)
        const targetAssetId = optionalString(args.targetAssetId)
        const policyId = optionalString(args.policyId)
        const oldObjective = action === "switch" && objectiveIdArg ? requireObjective(state, objectiveIdArg) : undefined
        const targetEvidence = await targetEvidenceFailure(state, verified.evidenceText, target,
          targetConceptId, targetAssetId, gateway, requestedVersion(exec.agent, state, runtime))
        if (targetEvidence.failure) return targetEvidence.failure
        if (oldObjective && oldObjective.targetKey === targetKey &&
            (!targetConceptId || targetConceptId === oldObjective.targetConceptId) &&
            (!targetAssetId || targetAssetId === oldObjective.targetAssetId)) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: switch 的新目标与指定旧目标相同；继续原目标请使用 action=continue")
        }

        // add 可复用显式 ID；switch 的 objectiveId 只指向被替换的旧目标，不作为新目标 ID。
        let objective = action === "add" && objectiveIdArg ? state.objectives.get(objectiveIdArg) : undefined
        if (objective && objective.targetKey !== targetKey) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: objectiveId 已属于另一个目标；新增目标请省略该 objectiveId 或使用新 ID")
        }
        if (!objective) {
          objective = [...state.objectives.values()].find(item => item.targetKey === targetKey
            && (!targetConceptId || item.targetConceptId === targetConceptId)
            && (!targetAssetId || item.targetAssetId === targetAssetId))
        }
        const now = new Date().toISOString()
        const sourceTurnId = objectiveSourceTurnId(verified.message, state)
        if (!objective) {
          const baseId = action === "add" && objectiveIdArg ? objectiveIdArg : `objective:${targetKey}`
          let objectiveId = baseId
          let suffix = 2
          while (state.objectives.has(objectiveId)) objectiveId = `${baseId}-${suffix++}`
          objective = {
            objectiveId,
            targetRaw: target,
            targetKey,
            status: "unchecked",
            sourceTurnId,
            userMessageEvidence: verified.evidenceText,
            userMessageId: verified.message.messageId,
            userMessageText: verified.message.text,
            activationHistory: [],
          }
          state.objectives.set(objectiveId, objective)
        } else {
          // 保留首次来源与历次激活审计；目标别名/资产引用只在显式提供时补全。
          objective.targetRaw = target
        }
        if (targetConceptId) objective.targetConceptId = targetConceptId
        if (targetAssetId) objective.targetAssetId = targetAssetId
        objective.targetNames = [...new Set([...(objective.targetNames ?? []), ...targetEvidence.names])]
        if (policyId) objective.policyId = policyId
        if (action === "switch") {
          // 所有校验完成后再结束旧目标对本轮的激活，失败请求不改变 active 目标。
          suspendAllObjectives(state)
        }

        state.turnMode = "objectives"
        state.generalQuery = undefined
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned === "number" && objective.publishVersion === undefined) objective.publishVersion = pinned
        activateObjective(objective, state.turnId)
        objective.activationHistory.push({
          action,
          turnId: state.turnId,
          evidenceText: verified.evidenceText,
          messageId: verified.message.messageId,
          sourceTurnId,
          registeredAt: now,
        })
        if (action === "switch" && objective.status === "suspended") {
          objective.status = objective.suspendedFromStatus ?? "unchecked"
          objective.suspendedFromStatus = undefined
        }

        const missingSources = normalizeMissingSources(args.missingSources)
        if (missingSources.length === 0 && args.recheck !== true) {
          objective.lastAttemptAt = now
          objective.sourceAssessment = {
            ...(objective.sourceAssessment ?? {
              checkedAt: objective.lastCheckedAt ?? now,
              candidates: [],
              missingSources: [],
            }),
            status: objective.status,
            ...(objective.status === "unchecked" || objective.status === "candidate"
              ? { limitation: "目标已登记，但尚未执行来源核查；unchecked/candidate 不能视为来源完整。" }
              : {}),
          }
          syncUnsupportedIndex(state, objective)
          return ok({
            ok: true,
            decision: objective.status,
            registered: true,
            objective: objectiveView(objective),
            activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
            objectiveContext: buildObjectiveContext(state),
            evidence: evidenceView(verified, state),
            instruction: "目标已登记并激活，但尚未完成来源核查（unchecked）。需要核查时提供 missingSources；直接执行目标相关 SQL 将由后端按 objective_unchecked 等规则 review。",
          })
        }
        return checkObjective({
          args, exec, state, runtime, gateway, objective, target,
          missingSources, verified, pinned, activationAction: action,
        })
      },
    }),
  ]
}

function objectiveMentionedInMessage(objective: {
  targetRaw: string
  targetConceptId?: string
  targetAssetId?: string
  targetNames?: string[]
  userMessageEvidence?: string
}, messageText: string, explicitTarget?: string, explicitConcept?: string, explicitAsset?: string): boolean {
  const normalizedMessage = messageText.replace(/\s+/g, "").toLowerCase()
  const references = [
    explicitTarget,
    objective.targetRaw,
    explicitConcept,
    objective.targetConceptId,
    explicitAsset,
    objective.targetAssetId,
    ...(objective.targetNames ?? []),
    // userMessageEvidence 只是“用户说过这句话”的证据，不是目标名称/别名，不能加入 references。
  ]
  return references.some(reference => {
    if (!reference) return false
    const normalized = reference.replace(/\s+/g, "").toLowerCase()
    if (normalized.length < 2) return false
    if (normalizedMessage.includes(normalized)) return true
    // concept:...metric.return_rate / metric:foo 等稳定编码允许以最后一级 code 出现在用户原话。
    const local = normalized.split(/[.:/]/).filter(Boolean).at(-1)
    return !!local && local.length >= 3 && normalizedMessage.includes(local)
  })
}

function positiveTargetEvidence(evidenceText: string): string {
  const clauses = evidenceText
    .split(/[，,；;。！？!?\n]|但是|不过|而非|而是/)
    .map(clause => clause.trim())
    .filter(Boolean)
    .filter(clause => !/(?:不要|不想|不看|不用|无需|不是|不能|不得|并非|而非|代替|冒充|排除|除外|除了|除开)/.test(clause))
  return clauses.join("，")
}

type TargetEvidenceResult = {
  failure?: ReturnType<typeof clarification>
  names: string[]
}

async function targetEvidenceFailure(state: ReturnType<typeof dataToolContext>["state"], evidenceText: string,
                                     target: string, conceptId: string | undefined, assetId: string | undefined,
                                     gateway: ReturnType<typeof dataToolContext>["gateway"],
                                     pinned?: number,
                                     existing?: SessionObjective): Promise<TargetEvidenceResult> {
  const message = positiveTargetEvidence(evidenceText)
  if (!message) {
    return { failure: clarification({ ok: false, code: "OBJECTIVE_TARGET_NOT_IN_EVIDENCE",
      message: "本次 evidenceText 是否定/排除语境，不能用于登记或切换目标；目标与 active 集合均未改变。" }, state), names: [] }
  }
  const initialNames = [target, conceptId, assetId, ...(existing?.targetNames ?? [])]
    .filter((name): name is string => !!name && name.trim().length >= 2)
  const related = existing ?? [...state.objectives.values()].find(objective =>
    objective.targetKey === normalizeMetricKey(target)
    || conceptId && objective.targetConceptId === conceptId
    || assetId && objective.targetAssetId === assetId)
  if (objectiveMentionedInMessage(related ?? { targetRaw: target }, message,
    target, conceptId, assetId)) {
    return { names: [...new Set(initialNames)] }
  }

  // 机器编码与用户中文名称不同，只能用同一钉版 Concept/Metric 的正式名称或别名建立对应，
  // 不能因为 evidenceText 是真实子串就假定它支持本次 targetMetric。
  if (typeof pinned === "number") {
    try {
      const verifiedNames = new Set<string>([...initialNames, ...(related?.targetNames ?? [])])
      const rememberName = (name: unknown) => {
        if (typeof name === "string" && name.trim().length >= 2) verifiedNames.add(name.trim())
      }
      const result = await gateway.client.searchResources({ query: target, limit: 20, publishVersion: pinned })
      const hits = result.data?.hits ?? []
      const key = normalizeMetricKey(target)
      const normalizedTarget = target.replace(/\s+/g, "").toLowerCase()
      const exactIdCandidates = hits.filter(hit => {
        const id = normalizeMetricKey(hit.assetId)
        return id === key || id.endsWith(`:${key}`) || id.endsWith(`.${key}`)
          || conceptId === hit.assetId || assetId === hit.assetId
      })
      // 仅当编码/assetId 唯一时使用该资产；纯名称检索命中多个不同资产时不得任选别名。
      const namedCandidates = hits.filter(hit => hit.name
        && hit.name.replace(/\s+/g, "").toLowerCase() === normalizedTarget)
      const candidates = exactIdCandidates.length === 1 ? exactIdCandidates
        : exactIdCandidates.length > 1 || namedCandidates.length > 1 ? []
          : namedCandidates
      const mentioned = (name: unknown) => typeof name === "string" && name.trim().length >= 2
        && message.replace(/\s+/g, "").includes(name.replace(/\s+/g, ""))
      for (const hit of candidates) {
        rememberName(hit.name)
        if (mentioned(hit.name)) {
          if (related) related.targetNames = [...verifiedNames]
          return { names: [...verifiedNames] }
        }
      }
      if (candidates.length > 0) {
        const details = await gateway.client.publishedByIds(candidates.map(hit => hit.assetId), pinned)
        for (const entity of details.list) {
          const payload = entity.payload ?? {}
          const names = [entity.name, payload.canonicalName, payload.name]
          if (Array.isArray(payload.aliases)) {
            for (const alias of payload.aliases) {
              if (typeof alias === "string") names.push(alias)
              else if (alias && typeof alias === "object" && typeof (alias as Record<string, unknown>).alias === "string") {
                names.push(String((alias as Record<string, unknown>).alias))
              }
            }
          }
          names.forEach(rememberName)
          if (names.some(mentioned)) {
            if (related) related.targetNames = [...verifiedNames]
            return { names: [...verifiedNames] }
          }
        }
      }
    } catch (error) {
      if (related && objectiveMentionedInMessage(related, message, target, conceptId, assetId)) {
        return { names: [...new Set([...initialNames, ...(related.targetNames ?? [])])] }
      }
      return { failure: clarification({ ok: false, code: "OBJECTIVE_TARGET_EVIDENCE_UNAVAILABLE",
        message: `无法通过钉版本体核对目标名称/别名，未改变目标：${error instanceof Error ? error.message : String(error)}` }, state), names: [] }
    }
  }

  return { failure: clarification({ ok: false, code: "OBJECTIVE_TARGET_NOT_IN_EVIDENCE",
    message: `当前用户原话没有明确包含目标“${target}”或其已登记名称/编码；不能仅凭 evidenceText 证明本次 add/switch 的目标。目标与 active 集合均未改变，请向用户确认。` }, state), names: [] }
}

function normalizeMissingSources(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && !!item.trim()).map(item => item.trim()))].slice(0, 10)
    : []
}

function evidenceView(verified: Extract<EvidenceVerification, { ok: true }>, state: ReturnType<typeof dataToolContext>["state"]) {
  return {
    evidenceText: verified.evidenceText,
    messageId: verified.message.messageId,
    sourceTurnId: objectiveSourceTurnId(verified.message, state),
    currentTurn: verified.message.messageId === state.currentUserMessage?.messageId,
  }
}

async function checkObjective(input: {
  args: Record<string, unknown>
  exec: Parameters<Parameters<typeof defineTool>[0]["execute"]>[1]
  state: ReturnType<typeof dataToolContext>["state"]
  runtime: ReturnType<typeof dataToolContext>["runtime"]
  gateway: ReturnType<typeof dataToolContext>["gateway"]
  objective: SessionObjective
  target: string
  missingSources: string[]
  verified: Extract<EvidenceVerification, { ok: true }>
  pinned: number | undefined
  activationAction: ObjectiveAction
}) {
  const { args, exec, state, runtime, gateway, objective, target, verified, pinned, activationAction } = input
  if (typeof pinned !== "number") {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版")
  }
  const missingSources = input.missingSources.length > 0
    ? input.missingSources
    : objective.sourceAssessment?.missingSources ?? []
  if (missingSources.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 至少提供一个 missingSources；否则无法区分‘指标名未命中’和‘来源确实缺失’")
  }
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(args.limit ?? 20) || 20)))
  let meta: OntologyMetaVO | undefined
  const search = async (query: string, entityType?: string) => {
    const envelope = await gateway.client.searchResources({
      query, limit, publishVersion: pinned, ...(entityType ? { entityType } : {}),
    })
    meta = envelope.meta ?? meta
    return envelope.data?.hits ?? []
  }

  try {
    const metricHits = await search(target, "Metric")
    const targetKey = normalizeMetricKey(target)
    const exactMetric = metricHits.find(hit => {
      const id = normalizeMetricKey(hit.assetId)
      const name = String(hit.name ?? "").trim().toLowerCase()
      return id === targetKey || id.endsWith(`:${targetKey}`) || name === target.toLowerCase()
    })
    const checkedAt = new Date().toISOString()
    const publishVersion = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? pinned, pinned)
    if (typeof publishVersion === "number") {
      objective.publishVersion = publishVersion
    }

    if (exactMetric) {
      const metricDetails = await gateway.client.publishedByIds([exactMetric.assetId], publishVersion)
      const metric = metricDetails.list.find(item => item.entityId === exactMetric.assetId)
      const relations = metric?.relations ?? {}
      const rawFromField = relations.fromField ?? (metric?.payload?.fromField as unknown)
      const fromFields = (Array.isArray(rawFromField) ? rawFromField : rawFromField ? [rawFromField] : [])
        .map(String).filter(Boolean)
      let sourceStatus: "source_complete" | "partial" | "unknown" = fromFields.length > 0 ? "source_complete" : "partial"
      const sourceErrors: string[] = []
      if (fromFields.length > 0) {
        try {
          const fields = await gateway.client.publishedByIdsAll(fromFields, publishVersion)
          const found = new Set(fields.list.map(item => item.entityId))
          const missing = fromFields.filter(id => !found.has(id))
          if (missing.length > 0) {
            sourceStatus = "partial"
            sourceErrors.push(`来源字段在当前发布版缺失：${missing.join(",")}`)
          }
        } catch (error) {
          sourceStatus = "unknown"
          sourceErrors.push(`来源字段核查失败：${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        sourceErrors.push("Metric 没有 fromField 来源引用，不能标记 source_complete")
      }
      objective.status = sourceStatus
      objective.targetAssetId = exactMetric.assetId
      objective.lastCheckedAt = checkedAt
      objective.sourceAssessment = {
        status: sourceStatus,
        checkedAt,
        publishVersion,
        candidates: [],
        missingSources,
        exactMetric: { assetId: exactMetric.assetId, name: exactMetric.name ?? null },
        scope: { limit, metricEntityType: "Metric", sources: missingSources, fromFields },
        limitation: sourceStatus === "source_complete"
          ? "仅完成 fromField 存在性与基础依赖核查；分子分母、粒度、时间字段和可加性仍需按 Metric 口径验证。"
          : "精确 Metric 命中只证明定义存在；来源字段缺失或无法核查，目标计算仍需 review。",
        ...(sourceErrors.length > 0 ? { error: sourceErrors.join("；") } : {}),
      }
      syncUnsupportedIndex(state, objective)
      return ok(withMeta({
        ok: true,
        decision: sourceStatus,
        targetMetric: target,
        objective: objectiveView(objective),
        activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
        objectiveContext: buildObjectiveContext(state),
        evidence: evidenceView(verified, state),
        exactMetric: { assetId: exactMetric.assetId, name: exactMetric.name ?? null },
        sourceAssessment: objective.sourceAssessment,
        message: sourceStatus === "source_complete"
          ? "已精确命中 Metric 并完成 fromField 存在性核查，状态为 source_complete；仍须按其 payload 口径生成 SQL。"
          : "已精确命中 Metric，但来源不完整或核查失败，不得视为可直接计算；目标 SQL 将进入 review。",
      }, meta, publishVersion))
    }

    const candidates: NonNullable<ObjectiveSourceAssessment["candidates"]> = []
    const weakHits: Array<{ assetId: string; entityType: string; name?: string | null; query: string }> = []
    for (const source of missingSources) {
      const hits = await search(source)
      const strongToken = source.toLowerCase()
      for (const hit of hits) {
        const id = String(hit.assetId ?? "").toLowerCase()
        const name = String(hit.name ?? "").toLowerCase()
        const strong = strongToken.length >= 2 && (id.includes(strongToken) || name.includes(strongToken))
        if (strong) {
          if (!candidates.some(candidate => candidate.assetId === hit.assetId)) {
            candidates.push({ assetId: hit.assetId, entityType: hit.entityType, name: hit.name ?? null, matchedBy: source })
          }
        } else {
          weakHits.push({ assetId: hit.assetId, entityType: hit.entityType, name: hit.name ?? null, query: source })
        }
      }
    }

    const assessmentBase = {
      checkedAt,
      publishVersion,
      candidates,
      missingSources,
      weakHitCount: weakHits.length,
      searchTarget: target,
      scope: { limit, metricEntityType: "Metric", sources: missingSources },
      activationAction,
      evidenceMessageId: verified.message.messageId,
    } satisfies ObjectiveSourceAssessment

    if (candidates.length > 0) {
      objective.status = "partial"
      objective.lastCheckedAt = checkedAt
      objective.sourceAssessment = {
        ...assessmentBase,
        status: "partial",
        limitation: "找到名称/ID 强相关来源候选，但尚未读取详情并验证必要来源；不能据此宣称可计算。",
      }
      syncUnsupportedIndex(state, objective)
      return ok(withMeta({
        ok: true,
        decision: "partial",
        targetMetric: target,
        objective: objectiveView(objective),
        activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
        objectiveContext: buildObjectiveContext(state),
        evidence: evidenceView(verified, state),
        candidates,
        weakHitCount: weakHits.length,
        message: "未精确命中目标 Metric，但找到强相关来源候选；请读取资产详情判断能否真正计算。当前为 partial，不是 unsupported，也不是 source_complete。",
      }, meta, publishVersion))
    }

    objective.status = "unsupported"
    objective.lastCheckedAt = checkedAt
    objective.sourceAssessment = {
      ...assessmentBase,
      status: "unsupported",
      weakHits: weakHits.slice(0, 20),
      limitation: "该结论仅针对当前发布版检索与给定关键词，不等同于证明业务世界绝对不存在；可补充同义词或精确 assetId 后重新核查。",
    }
    syncUnsupportedIndex(state, objective)
    const gap = objectiveGap(objective)
    return ok(withMeta({
      ok: true,
      decision: "unsupported",
      targetMetric: target,
      objectiveId: objective.objectiveId,
      code: "UNSUPPORTED_METRIC",
      publishVersion: gap.publishVersion ?? pinned,
      missingSources,
      objective: objectiveView(objective),
      activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
      objectiveContext: buildObjectiveContext(state),
      evidence: evidenceView(verified, state),
      weakHits: weakHits.slice(0, 20),
      instruction: "当前目标已登记为 unsupported。不得生成目标指标数值、排名或 Top1；只能说明指定版本和检索范围内缺少来源。覆盖核查必须显式 purpose=source-coverage-probe，且不能借 coverage 做目标或代理排名。用户改问其它目标必须先引用本轮原话执行 switch/add/general_query。",
      limitation: objective.sourceAssessment.limitation,
    }, meta, publishVersion))
  } catch (error) {
    const preservedUnsupported = objective.status === "unsupported"
    objective.lastAttemptAt = new Date().toISOString()
    if (!preservedUnsupported) {
      objective.status = "unknown"
      objective.sourceAssessment = {
        ...(objective.sourceAssessment ?? {
          checkedAt: objective.lastCheckedAt ?? new Date().toISOString(),
          candidates: [],
          missingSources,
        }),
        status: "unknown",
        error: messageOf(error),
      }
      syncUnsupportedIndex(state, objective)
    }
    return ok({
      ok: true,
      decision: preservedUnsupported ? "unsupported" : "unknown",
      targetMetric: target,
      code: "E_METRIC_SUPPORT_CHECK_UNAVAILABLE",
      objectiveId: objective.objectiveId,
      status: objective.status,
      preservedUnsupported,
      objective: objectiveView(objective),
      activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
      objectiveContext: buildObjectiveContext(state),
      evidence: evidenceView(verified, state),
      message: preservedUnsupported
        ? `本次重新核查失败，保留既有 unsupported 状态及来源证据，未用 unknown 覆盖：${messageOf(error)}`
        : `支持度核查失败，目标登记为 unknown；不得当作已确认无来源或来源完整：${messageOf(error)}`,
    })
  }
}
