/**
 * df-data-mode 语义规划辅助工具：
 * - data_normalize_semantics：固定发布版只读语义归一（Concept/Metric/维度/绑定/字面值/歧义）；
 * - data_recommend_sources：固定发布版确定性来源排序与覆盖/阻塞/歧义；
 * - data_semantic_package：按会话目标/已确认计划裁剪的最小语义包（含按需推理审计）。
 *
 * 三者都只作为生成 SQL 前的证据与候选，不创建目标/计划/草稿，也不代表 source_complete；
 * 版本与闭环会话绑定复用 state.backend（有数据源时幂等创建，后续 validate/run 复用）。
 */
import { arrayOf, bool, defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { sessionContextForAgent } from "../../sdk/session-context"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok, staleNotice, withMeta } from "./presenters"
import {
  activeObjectives,
  rememberDiscoveredVersion,
  requestedVersion,
  type DataRunState,
  type SessionObjective,
} from "./state"
import { dataToolContext } from "./tool-deps"
import { ensureClosedLoopContext, ensureReadOnlySession } from "./closure"

const PACKAGE_REASONING_INTENTS = [
  "join-path", "value-resolution", "class-hierarchy", "metric-lineage", "impact-analysis",
] as const

function optionalTrimmed(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function stringList(value: unknown, field: string, maxItems: number, maxLength?: number): string[] {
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
    if (!trimmed) continue
    if (maxLength !== undefined && trimmed.length > maxLength) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 单个条目最长 ${maxLength} 字符`)
    }
    if (!list.includes(trimmed)) list.push(trimmed)
  }
  if (list.length > maxItems) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${maxItems} 项`)
  }
  return list
}

function allowedList(
  value: unknown,
  field: string,
  allowed: readonly string[],
  maxItems = 10,
): string[] {
  const list = stringList(value, field, maxItems)
  for (const item of list) {
    if (!allowed.includes(item)) {
      throw new ToolFailure(ErrCodes.E_ARGS,
        `E_ARGS: ${field} 不支持 ${item}；可选值：${allowed.join(", ")}`)
    }
  }
  return list
}

function stringMap(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是键值均为字符串的对象`)
  }
  const result: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const trimmedKey = key.trim()
    if (!trimmedKey || raw === undefined || raw === null) continue
    if (typeof raw === "string") {
      if (raw.trim()) result[trimmedKey] = raw.trim()
    } else if (typeof raw === "number" || typeof raw === "boolean") {
      result[trimmedKey] = String(raw)
    } else {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field}.${trimmedKey} 必须是字符串`)
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.trunc(parsed))) : fallback
}

function warningObjects(code: string, values: unknown): Array<{ code: string; message: string }> {
  if (!Array.isArray(values)) return []
  return values
    .filter((value): value is string => typeof value === "string" && !!value.trim())
    .map(message => ({ code, message }))
}

function resolveObjectiveForRecommendation(
  state: DataRunState,
  objectiveIdArg: string | undefined,
): SessionObjective | undefined {
  if (objectiveIdArg) {
    const objective = state.objectives.get(objectiveIdArg)
    if (!objective) {
      throw new ToolFailure(ErrCodes.E_ARGS,
        `E_ARGS: 未知 objectiveId=${objectiveIdArg}；只能关联本会话已登记的目标，不能伪造目标`)
    }
    return objective
  }
  const active = activeObjectives(state)
  return active.length === 1 ? active[0] : undefined
}

export function createSemanticTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_normalize_semantics",
      description: [
        "在会话钉定的发布版上执行只读轻量语义归一：把用户问题 text 或 terms 确定性匹配到已发布 Concept、Metric、维度、SemanticBinding、业务域/实体 scope 与枚举字面量，返回 ambiguities/unknownTerms/resourceCandidates 与 complete。",
        "用于生成 SQL 前确认术语/指标/字段绑定与歧义；只返回候选证据，不创建目标/计划/草稿，不代表来源已完整，也不替代 analyze-intent 与 SQL 校验。",
        "存在 ambiguities 时不得按返回顺序任选，必须澄清或并列展示候选；unknownTerms 非空不代表业务上不存在对应资产；complete=false 时必须说明归一不完整；stale=true 时必须先重新检索再规划。",
        "text 与 terms 至少提供一个；sessionContextId 由工具自动维护，不要自行传入。",
      ].join("\n"),
      parameters: objSchema(
        {
          text: { type: "string", description: "用户问题原文或规范化描述；与 terms 至少提供一个，最长 10000 字符" },
          terms: { ...arrayOf(str), description: "待归一术语/别名/过滤值，最多 64 个、每个最长 200 字符；与 text 至少提供一个" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "每类候选返回上限，默认 20" },
          filters: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "可选检索过滤，如 {\"layers\":\"dwd,dws\"}",
          },
          includeResourceCandidates: { ...bool, description: "true/false 显式开关资源召回；省略时服务端仅在标准候选为空或存在 unknown terms 时召回" },
          publishVersion: { ...num, description: "兼容保留；会话钉版优先，传入其它版本不会换版" },
        },
        [],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const pinned = requestedVersion(
          exec.agent, state, runtime,
          typeof args.publishVersion === "number" ? args.publishVersion : undefined,
        )
        if (typeof pinned !== "number") {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，再执行语义归一",
          )
        }
        const text = optionalTrimmed(args.text)
        if (text && text.length > 10000) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: text 最长 10000 字符")
        }
        const terms = stringList(args.terms, "terms", 64, 200)
        if (!text && terms.length === 0) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: text 与 terms 至少提供一个")
        }
        if (args.includeResourceCandidates !== undefined && args.includeResourceCandidates !== null
            && typeof args.includeResourceCandidates !== "boolean") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: includeResourceCandidates 必须是布尔值")
        }
        const includeResourceCandidates = typeof args.includeResourceCandidates === "boolean"
          ? args.includeResourceCandidates : undefined
        const filters = stringMap(args.filters, "filters")
        const limit = boundedInt(args.limit, 20, 1, 50)

        const session = await ensureReadOnlySession({
          client: gateway.client,
          state,
          agent: exec.agent,
          publishVersion: pinned,
        })

        const envelope = await gateway.client.semanticNormalize({
          publishVersion: pinned,
          ...(text ? { text } : {}),
          ...(terms.length > 0 ? { terms } : {}),
          ...(session?.contextId ? { sessionContextId: session.contextId } : {}),
          limit,
          ...(filters ? { filters } : {}),
          ...(includeResourceCandidates !== undefined ? { includeResourceCandidates } : {}),
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(
          exec.agent, state, runtime, meta?.publishVersion ?? data?.publishVersion, pinned,
        )
        const serverWarnings = warningObjects("W_SEMANTIC_NORMALIZATION", data?.warnings)
        const ambiguities = data?.ambiguities ?? []
        const unknownTerms = data?.unknownTerms ?? []
        const notice = staleNotice(meta, version)
        return ok(withMeta({
          ok: true,
          publishVersion: version ?? data?.publishVersion ?? pinned,
          ...(data?.currentPublishVersion !== undefined ? { currentPublishVersion: data.currentPublishVersion } : {}),
          ...(data?.stale !== undefined ? { stale: data.stale } : {}),
          normalizedText: data?.normalizedText ?? text ?? "",
          concepts: data?.concepts ?? [],
          candidateMetrics: data?.candidateMetrics ?? [],
          dimensions: data?.dimensions ?? [],
          scope: data?.scope ?? null,
          bindings: data?.bindings ?? [],
          literalCandidates: data?.literalCandidates ?? [],
          ambiguities,
          unknownTerms,
          resourceCandidates: data?.resourceCandidates ?? [],
          complete: data?.complete === true,
          ...(session?.contextId ? { sessionContextId: session.contextId } : {}),
          ...(session?.datasource ? { datasource: session.datasource } : {}),
          warnings: serverWarnings,
          evidenceNotice: "归一结果只是固定发布版上的确定性候选证据，不代表目标已确认或来源完整；存在 ambiguities 时不得按返回顺序任选，必须向用户澄清或并列展示候选；unknownTerms 非空不代表业务上不存在对应资产。",
          ...(data?.complete === false
            ? { incompleteNotice: "complete=false：归一结果不完整，不得声称术语/指标/维度已全部识别，请结合 ambiguities/unknownTerms/warnings 说明限制" }
            : {}),
          ...(ambiguities.length > 0
            ? { ambiguityNotice: "存在多个歧义候选，不得静默选定单一项；必须向用户澄清或并列展示候选" }
            : {}),
          ...(unknownTerms.length > 0
            ? { unknownNotice: "存在未识别术语；可补充同义词、改用 data_search_ontology 检索，或在口径段说明未命中范围" }
            : {}),
          ...(notice ? { versionNotice: notice, stale: true } : {}),
        }, meta, version))
      },
    }),

    defineTool<Record<string, unknown>>({
      name: "data_recommend_sources",
      description: [
        "生成 SQL 前按固定发布版查找目标 Concept/Metric 的确定性来源推荐：按 Metric → Policy acceptedAggregate/指定来源表 → 覆盖必要维度/时间/过滤的绑定表排序，返回 coverageStatus、missingConcepts、blockingReasons、warnings、ambiguities、complete/truncated 及资产版本/内容哈希。",
        "用于多表/多汇总层/多 Policy 或多口径选源，以及提前发现必要维度/时间/过滤缺口；推荐不代表 source_complete，也不替代 SQL 预检中的逐语句来源组与 Policy 校验。",
        "存在 ambiguities、blockingReasons 或 complete=false 时不得自动取 rank=1，必须澄清或并列展示候选与缺口；truncated=true 时不得断言没有其他来源。",
        "targetConceptId 与 metricId 至少提供一个（或由本会话目标推导）；数据源与 sessionContextId 由工具按会话上下文自动绑定，不要自行传入。",
      ].join("\n"),
      parameters: objSchema(
        {
          targetConceptId: { type: "string", description: "目标业务概念 ID（来自 data_normalize_semantics/search 返回的 conceptId）" },
          metricId: { type: "string", description: "目标 Metric ID（如 metric:...）；与 targetConceptId 至少提供一个" },
          dimensionConceptIds: { ...arrayOf(str), description: "需要覆盖的维度 Concept ID 列表" },
          timeConceptIds: { ...arrayOf(str), description: "需要覆盖的时间 Concept ID 列表" },
          filterConceptIds: { ...arrayOf(str), description: "需要覆盖的过滤/状态 Concept ID 列表" },
          scope: { type: "string", description: "可选作用域（业务实体/域/表 scope）；多 scope 时用于限定来源" },
          objectiveId: { type: "string", description: "可选：关联本会话已登记目标；未显式给 targetConceptId/metricId 时可由目标推导" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "返回候选上限，默认 10" },
          publishVersion: { ...num, description: "兼容保留；会话钉版优先，传入其它版本不会换版" },
        },
        [],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const pinned = requestedVersion(
          exec.agent, state, runtime,
          typeof args.publishVersion === "number" ? args.publishVersion : undefined,
        )
        if (typeof pinned !== "number") {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，再查询来源推荐",
          )
        }
        const objectiveIdArg = optionalTrimmed(args.objectiveId)
        const objective = resolveObjectiveForRecommendation(state, objectiveIdArg)
        const explicitMetricId = optionalTrimmed(args.metricId)
        let metricId = explicitMetricId
        let conceptId = optionalTrimmed(args.targetConceptId)
        if (!metricId) {
          const exactMetric = objective?.sourceAssessment?.exactMetric?.assetId
          const candidate = exactMetric ?? objective?.targetAssetId
          if (candidate && /^metric[:/]/i.test(candidate)) metricId = candidate
        }
        if (!conceptId && !explicitMetricId && objective?.targetConceptId) {
          conceptId = objective.targetConceptId
        }
        if (!conceptId && !metricId) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 需要 metricId 或 targetConceptId；请先用 data_normalize_semantics/data_search_ontology 确认候选 ID，或先登记目标",
          )
        }
        const dimensionConceptIds = stringList(args.dimensionConceptIds, "dimensionConceptIds", 64)
        const timeConceptIds = stringList(args.timeConceptIds, "timeConceptIds", 64)
        const filterConceptIds = stringList(args.filterConceptIds, "filterConceptIds", 64)
        const scope = optionalTrimmed(args.scope)
        const limit = boundedInt(args.limit, 10, 1, 50)

        const session = await ensureReadOnlySession({
          client: gateway.client,
          state,
          agent: exec.agent,
          publishVersion: pinned,
        })
        // 后端当前忽略 objectiveId；仅在目标已同步进本轮服务端会话时透传，避免未来校验要求时可伪造未登记目标。
        const registeredObjectiveId = objective
          && state.backend?.objectives.has(objective.objectiveId) ? objective.objectiveId : undefined

        const envelope = await gateway.client.sourceRecommendations({
          publishVersion: pinned,
          ...(session?.contextId ? { sessionContextId: session.contextId } : {}),
          ...(registeredObjectiveId ? { objectiveId: registeredObjectiveId } : {}),
          ...(conceptId ? { targetConceptId: conceptId } : {}),
          ...(metricId ? { metricId } : {}),
          ...(dimensionConceptIds.length > 0 ? { dimensionConceptIds } : {}),
          ...(timeConceptIds.length > 0 ? { timeConceptIds } : {}),
          ...(filterConceptIds.length > 0 ? { filterConceptIds } : {}),
          ...(scope ? { scope } : {}),
          ...(session?.datasource ? { datasource: session.datasource } : {}),
          limit,
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(
          exec.agent, state, runtime, meta?.publishVersion ?? data?.publishVersion, pinned,
        )
        const recommendations = data?.recommendations ?? []
        const ambiguities = data?.ambiguities ?? []
        const warnings = warningObjects("W_SOURCE_RECOMMENDATION", data?.warnings)
        const complete = data?.complete === true
        const truncated = data?.truncated === true
        const notice = staleNotice(meta, version)
        return ok(withMeta({
          ok: true,
          publishVersion: version ?? data?.publishVersion ?? pinned,
          ...(conceptId ? { targetConceptId: conceptId } : {}),
          ...(metricId ? { metricId } : {}),
          recommendations,
          ambiguities,
          complete,
          truncated,
          ...(session?.contextId ? { sessionContextId: session.contextId } : {}),
          ...(session?.datasource ? { datasource: session.datasource } : {}),
          warnings,
          evidenceNotice: "来源推荐只用于固定发布版选源，不代表 source_complete，也不替代 SQL 预检中的逐语句来源组/Policy 校验；存在 ambiguities、blockingReasons 或 complete=false 时不得自动取第一名，必须向用户澄清或并列展示候选与缺口。",
          ...(recommendations.length === 0
            ? { emptyNotice: "固定发布版未返回来源候选；请结合 data_normalize_semantics/data_search_ontology 核对 Concept/Metric ID，不要编造来源表" }
            : {}),
          ...(ambiguities.length > 0
            ? { ambiguityNotice: "存在多个可改变口径/粒度/scope 的候选，必须澄清或并列展示，不能静默选择 rank=1" }
            : {}),
          ...(truncated
            ? { truncationNotice: "truncated=true：候选被截断，不能据此断言没有其他可用来源；可增大 limit 或缩小目标范围" }
            : {}),
          ...(data?.complete === false
            ? { incompleteNotice: "complete=false：存在歧义、截断或阻塞候选，不能视为来源已唯一确定或已覆盖" }
            : {}),
          ...(notice ? { versionNotice: notice, stale: true } : {}),
        }, meta, version))
      },
    }),

    defineTool<Record<string, unknown>>({
      name: "data_semantic_package",
      description: [
        "按本会话目标与已确认语义计划生成固定发布版上的最小语义包：返回裁剪后的 Concept/Metric/绑定、来源推荐、必需过滤、维度、时间语义、join 路径、Policy、值映射、证据引用、歧义与按需推理审计（intent/depth/limit/truncated/complete/evidenceRefs）。",
        "用于生成 SQL 前获取同版上下文，避免读取整份图；只读，不创建目标或计划。sessionContextId、objectiveIds 与已确认计划由工具按闭环状态自动绑定，模型不得自报或改写 planId/planVersion/planHash。",
        "confirmed=false 或 planValid=false 表示计划未确认/未绑定/确认记录无效，语义包只能作为草稿参考，不能作为执行依据；truncated=true 表示裁剪不完整；存在 ambiguities 或推理未执行时必须在结论限制中说明；语义包不替代 analyze-intent 与 SQL 校验。",
      ].join("\n"),
      parameters: objSchema(
        {
          objectiveIds: { ...arrayOf(str), description: "可选：限定本会话已登记的目标 ID 列表；省略时取当前 active 目标" },
          includeReasoning: { ...bool, description: "是否按需执行推理（默认 true）；false 时不返回推理路径" },
          reasoningIntents: {
            type: "array",
            items: { type: "string", enum: [...PACKAGE_REASONING_INTENTS] },
            description: "可选：显式指定按需推理意图；省略时由服务端按计划/候选决定",
          },
          maxPerSection: { type: "integer", minimum: 1, maximum: 200, description: "每类裁剪上限，默认 50；超限由 truncated 显式标记" },
          depth: { type: "integer", minimum: 1, maximum: 2, description: "按需推理深度（1 或 2），默认 1" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "按需推理结果上限，默认 10" },
          publishVersion: { ...num, description: "兼容保留；会话钉版优先，传入其它版本不会换版" },
        },
        [],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const pinned = requestedVersion(
          exec.agent, state, runtime,
          typeof args.publishVersion === "number" ? args.publishVersion : undefined,
        )
        if (typeof pinned !== "number") {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，再查询语义包",
          )
        }
        if (args.includeReasoning !== undefined && args.includeReasoning !== null
            && typeof args.includeReasoning !== "boolean") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: includeReasoning 必须是布尔值")
        }
        const includeReasoning = typeof args.includeReasoning === "boolean"
          ? args.includeReasoning : undefined
        const reasoningIntents = allowedList(args.reasoningIntents, "reasoningIntents", PACKAGE_REASONING_INTENTS)
        if (includeReasoning === false && reasoningIntents.length > 0) {
          throw new ToolFailure(ErrCodes.E_ARGS,
            "E_ARGS: includeReasoning=false 时不能同时指定 reasoningIntents")
        }
        const depth = args.depth === undefined || args.depth === null
          ? undefined : boundedInt(args.depth, 1, 1, 2)
        const limit = boundedInt(args.limit, 10, 1, 50)
        const maxPerSection = boundedInt(args.maxPerSection, 50, 1, 200)

        const explicitObjectiveIds = stringList(args.objectiveIds, "objectiveIds", 20)
        for (const id of explicitObjectiveIds) {
          if (!state.objectives.has(id)) {
            throw new ToolFailure(ErrCodes.E_ARGS,
              `E_ARGS: 未知 objectiveId=${id}；只能为本会话已登记目标生成语义包，不能伪造目标`)
          }
        }
        const active = activeObjectives(state)
        const requestedObjectiveIds = explicitObjectiveIds.length > 0
          ? explicitObjectiveIds
          : active.map(objective => objective.objectiveId)
        if (requestedObjectiveIds.length === 0) {
          throw new ToolFailure(ErrCodes.E_ARGS,
            "E_ARGS: 当前会话没有 active 目标；请先通过 data_check_metric_support 登记目标，或显式传入本会话已登记的 objectiveIds")
        }
        const datasource = sessionContextForAgent(exec.agent)?.datasource?.name?.trim()
        if (!datasource) {
          throw new ToolFailure(ErrCodes.E_ARGS,
            "E_SQL_DATASOURCE: 当前 data-agent 会话没有数据源上下文；语义包需要与会话目标/计划绑定，请先在数据探索页选择数据源")
        }

        const context = await ensureClosedLoopContext({
          client: gateway.client,
          state,
          agent: exec.agent,
          datasource,
          publishVersion: pinned,
        })
        let planBinding: { planId: string; planVersion: number; planHash: string } | undefined
        if (requestedObjectiveIds.length === 1) {
          const targetId = requestedObjectiveIds[0]
          const binding = state.backend?.objectives.get(targetId)
          if (binding && binding.planStatus === "confirmed"
              && binding.planRevision === binding.revision
              && binding.planId && binding.planVersion && binding.planHash) {
            planBinding = {
              planId: binding.planId,
              planVersion: binding.planVersion,
              planHash: binding.planHash,
            }
          }
        }

        const envelope = await gateway.client.semanticPackage({
          publishVersion: pinned,
          sessionContextId: context.sessionContextId,
          objectiveIds: requestedObjectiveIds,
          ...(planBinding ?? {}),
          ...(includeReasoning !== undefined ? { includeReasoning } : {}),
          ...(reasoningIntents.length > 0 ? { reasoningIntents } : {}),
          maxPerSection,
          datasource,
          ...(depth !== undefined ? { depth } : {}),
          limit,
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(
          exec.agent, state, runtime, meta?.publishVersion ?? data?.publishVersion, pinned,
        )
        const warnings = warningObjects("W_SEMANTIC_PACKAGE", data?.warnings)
        const ambiguities = data?.ambiguities ?? []
        const reasoning = data?.reasoning ?? []
        const reasoningSkipped = reasoning.filter(item =>
          item && typeof item === "object" && (item as Record<string, unknown>).called === false)
        const confirmed = data?.confirmed === true
        const planValid = data?.planValid === true
        const truncated = data?.truncated === true
        const notice = staleNotice(meta, version)
        return ok(withMeta({
          ok: true,
          publishVersion: version ?? data?.publishVersion ?? pinned,
          objectiveIds: data?.objectiveIds ?? requestedObjectiveIds,
          ...(data?.planHash ? { planHash: data.planHash } : {}),
          confirmed,
          planValid,
          concepts: data?.concepts ?? [],
          metrics: data?.metrics ?? [],
          bindings: data?.bindings ?? [],
          sourceRecommendations: data?.sourceRecommendations ?? [],
          requiredFilters: data?.requiredFilters ?? null,
          dimensions: data?.dimensions ?? null,
          timeSemantics: data?.timeSemantics ?? null,
          joinPaths: data?.joinPaths ?? [],
          policies: data?.policies ?? [],
          valueMappings: data?.valueMappings ?? [],
          evidenceRefs: data?.evidenceRefs ?? [],
          truncated,
          ambiguities,
          reasoning,
          sessionContextId: context.sessionContextId,
          datasource,
          warnings,
          evidenceNotice: "语义包是固定发布版上按目标/计划裁剪的证据快照，不证明来源完整或口径已最终执行，也不替代 analyze-intent 与 SQL 预检；必须结合计划确认状态、truncated、ambiguities 与 warnings 使用。",
          ...(!confirmed || !planValid
            ? { planNotice: "confirmed/planValid 为 false：计划未确认、未绑定或确认记录无效，语义包只能作为草稿参考，不能作为执行依据；请先完成目标与计划确认。" }
            : {}),
          ...(truncated
            ? { truncationNotice: "truncated=true：语义包被裁剪截断，不能视为完整语义快照；可缩小目标范围或提高 maxPerSection 后重试" }
            : {}),
          ...(ambiguities.length > 0
            ? { ambiguityNotice: "语义包存在歧义候选，不得静默选定单一项；必须向用户澄清或并列展示候选与差异" }
            : {}),
          ...(reasoningSkipped.length > 0
            ? { reasoningNotice: "部分按需推理未执行或降级（见 reasoning[].called/warnings），不得声称已完成相关推理结论" }
            : {}),
          ...(notice ? { versionNotice: notice, stale: true } : {}),
        }, meta, version))
      },
    }),
  ]
}
