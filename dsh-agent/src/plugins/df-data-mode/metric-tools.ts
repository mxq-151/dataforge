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
            instruction: "已根据本轮用户原话登记独立普通查询；历史目标保留但不进入本轮 objectiveContext。后端仍对每次 SQL 做最终意图决策，agent 不自行声明 independent 放行。",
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
      objective.status = "definition_found"
      objective.targetAssetId = exactMetric.assetId
      objective.lastCheckedAt = checkedAt
      objective.sourceAssessment = {
        status: "definition_found",
        checkedAt,
        publishVersion,
        candidates: [],
        missingSources,
        exactMetric: { assetId: exactMetric.assetId, name: exactMetric.name ?? null },
        scope: { limit, metricEntityType: "Metric", sources: missingSources },
        limitation: "精确 Metric 命中只证明定义存在；仍需读取 payload、fromField 与必要来源后才能判断 source_complete。",
      }
      syncUnsupportedIndex(state, objective)
      return ok(withMeta({
        ok: true,
        decision: "definition_found",
        targetMetric: target,
        objective: objectiveView(objective),
        activeObjectiveIds: activeObjectives(state).map(item => item.objectiveId),
        objectiveContext: buildObjectiveContext(state),
        evidence: evidenceView(verified, state),
        exactMetric: { assetId: exactMetric.assetId, name: exactMetric.name ?? null },
        message: "已精确命中发布 Metric，状态为 definition_found，而非 source_complete；读取其 payload 口径和来源证据后再生成 SQL，不得以关键词相似的其它指标替代。",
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
