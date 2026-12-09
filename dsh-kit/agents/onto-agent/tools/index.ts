/**
 * onto-agent 的建模工具（直接调用 onto-agent/lib 的确定性实现）。
 *
 * 读面能力（设计稿 §7.3）：
 * - onto-load-existing：已发布本体 + 当前草稿；
 * - onto-search-resources：资源检索，用于复用；
 * - onto-infer：只读推理；
 * - onto-check-model：服务端权威校验 + 本地确定性兜底。
 *
 * 建模工具链（§8.4）：
 * - onto-stage-plan → onto-stage-context → onto-merge-model，按 unit 顺序推进；
 * - 完整 ModelSpec 只存会话态，工具之间传 modelRef/modelHash/counts。
 */
import { z } from "zod"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import { sanitizeForLlm } from "../../../shared/lib/backend"
import {
  activePublishVersionPin,
  missingPublishVersionResult,
  withPublishVersionPin,
} from "../../../shared/lib/ontology"
import type { ToolContext, ToolDefinition } from "../../types"
import { resolveDdlContext } from "../lib/context-source"
import { MODELING_STAGES, STAGE_LABELS, planStage, type ModelingStage } from "../lib/stages"
import { buildStageContext } from "../lib/stage-context"
import { mergeModelSpec } from "../lib/merge"
import { checkModelSpec, type ModelIssue } from "../lib/validate"
import { completeModelFromDdl, ensureAttributeCoverage, ensureTableEntities } from "../lib/context-completion"
import { ensureSemanticSeeds } from "../lib/semantic-seeds"
import { semanticSignalRules } from "../lib/semantic-signals"
import { loadModelingVocabulary, stageModelingContract, type ModelingVocabulary } from "../lib/modeling-contract"
import { modelSpecFragmentSchema } from "../lib/fragment-schema"
import { normalizeModelSpec, type ModelSpec } from "../lib/model-spec"
import {
  getPlan,
  loadOntoSession,
  markUnitMerged,
  modelCounts,
  modelHashOf,
  nextStageAfter,
  saveOntoSession,
  setPlan,
  updateOntoSession,
} from "../lib/model-store"
import { inferExisting, loadExistingOntology, searchExistingResources, validateModelOnServer } from "../lib/existing"
import { loadStateRecord } from "../../../shared/tools/state-guard"
import { ontoGuard } from "../state"

const stageSchema = z.enum(["entities", "attributes", "relations"])
const MODEL_REF = "session"

const ddlSource = {
  ddlDigest: z.string().optional().describe("建模会话的 DDL 指纹；工具按需从后端加载 DdlContext"),
  context: z.any().optional().describe("显式 DdlContext（离线/单测用）；正常建模只传 ddlDigest"),
}

function asModel(value: unknown): ModelSpec | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return normalizeModelSpec(value)
}

function modelKeyOf(args: Record<string, unknown>, ctx: ToolContext): string | undefined {
  if (typeof args.modelKey === "string" && args.modelKey.trim()) return args.modelKey.trim()
  const input = ctx.input
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const key = (input as Record<string, unknown>).modelKey
    if (typeof key === "string" && key.trim()) return key.trim()
  }
  // 工作空间固定为 .../build_onto/{modelKey}；旧前端未传 modelKey 时也能恢复。
  const workspace = String(ctx.directory || ctx.workspace || "")
  const match = /[\\/]build_onto[\\/]([^\\/]+)/.exec(workspace)
  return match?.[1]
}

function projectKeyOf(args: { projectKey?: unknown }, ctx: ToolContext): string | undefined {
  if (typeof args.projectKey === "string" && args.projectKey.trim()) return args.projectKey.trim()
  const input = ctx.input
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const key = (input as Record<string, unknown>).projectKey
    if (typeof key === "string" && key.trim()) return key.trim()
  }
  return undefined
}

/**
 * DDL 上下文来源：工具实参优先，其次 run 输入。
 *
 * 设计稿要求初始上下文由代码建立，不应强迫模型在每一步重复传 ddlDigest；
 * run 输入里的 ddlDigest/context 作为兜底，但仍以显式工具实参为准。
 */
function ddlSourceOf(
  args: Record<string, unknown>,
  ctx: ToolContext,
): { context?: unknown; ddlDigest?: string; modelKey?: string } {
  const modelKey = modelKeyOf(args, ctx)
  if (args.context !== undefined) return { context: args.context, ...(modelKey ? { modelKey } : {}) }
  if (typeof args.ddlDigest === "string" && args.ddlDigest) return { ddlDigest: args.ddlDigest, ...(modelKey ? { modelKey } : {}) }
  const input = ctx.input
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    if (record.context !== undefined) return { context: record.context, ...(modelKey ? { modelKey } : {}) }
    if (typeof record.ddlDigest === "string" && record.ddlDigest) {
      return { ddlDigest: record.ddlDigest, ...(modelKey ? { modelKey } : {}) }
    }
  }
  return modelKey ? { modelKey } : {}
}

type OwnerStage = "entities.units" | "attributes.units" | "relations.units"

/** 把问题路径/阶段映射回最早可修复阶段；路径优先于后端 stage 字段。 */
function ownerStageOf(issue: { path?: string | null; stage?: string | null }): OwnerStage {
  const path = issue.path ?? ""
  if (path === "/relations" || path.startsWith("/relations/")) return "relations.units"
  if (path.includes("/attributes")) return "attributes.units"
  if (/^\/entities\/\d+(\/|$)/.test(path)) {
    return path.includes("/attributes") ? "attributes.units" : "entities.units"
  }
  if (issue.stage === "relations") return "relations.units"
  if (issue.stage === "attributes") return "attributes.units"
  if (issue.stage === "entities") return "entities.units"
  return "entities.units"
}

function withOwnerStage(issue: ModelIssue): ModelIssue & { ownerStage: OwnerStage } {
  return { ...issue, ownerStage: ownerStageOf(issue) }
}

/**
 * 自检通过后，模型可能已经并行发出下一个 context/merge 调用。
 * 这些调用不再执行写入，也不作为错误；返回幂等收口提示，引导立即 finalize。
 */
function submitGate(toolName: string, ctx: ToolContext): Record<string, unknown> | null {
  const state = loadOntoSession(ctx.sessionId)
  const record = loadStateRecord(ctx.sessionId, ontoGuard)
  if (record.state !== "submit" && record.state !== "check") return null
  // check 态必须允许真正的自检调用；只拦截并行到达的旧阶段写/读工具。
  if (record.state === "check" && toolName === "onto-check-model") return null
  const submitted = record.state === "submit"
  return {
    ok: true,
    code: submitted ? "E_ALREADY_PASSED" : "E_CHECK_REQUIRED",
    passed: submitted,
    noop: true,
    stageComplete: true,
    stage: null,
    unitIndex: 0,
    unitsTotal: 0,
    message: submitted
      ? "onto-check-model 已通过；可补充 openQuestions（只能提交该字段），否则当前只需调用 onto-finalize。本次多余调用未修改模型。"
      : "当前阶段产物已合并，请先调用 onto-check-model；本次并行到达的旧调用未修改模型。",
    modelRef: MODEL_REF,
    modelHash: state.modelHash,
    counts: modelCounts(state.model),
    nextTool: submitted ? "onto-finalize" : "onto-check-model",
  }
}

/**
 * 自检通过后，允许一个不改变实体/关系的 openQuestions 补充。
 *
 * 覆盖告警要求模型记录“为何不采纳候选”，而模型常在 check 返回后才提交这些说明。
 * 若仍按旧阶段写入处理，说明会被 noop 丢弃。这里只合并问题清单，并同步状态哈希；
 * 任何实体、属性、域或关系变更仍被拒绝，必须回到对应阶段重新自检。
 */
function appendPostCheckQuestions(
  ctx: ToolContext,
  fragment: ModelSpec,
  state: ReturnType<typeof loadOntoSession>,
): Record<string, unknown> | null {
  const record = loadStateRecord(ctx.sessionId, ontoGuard)
  if (record.state !== "submit" || fragment.openQuestions.length === 0) return null
  if (fragment.entities.length > 0 || fragment.relations.length > 0 || fragment.domains.length > 0 || fragment.terms.length > 0) {
    return {
      ok: false,
      code: "E_MODEL_LOCKED_AFTER_CHECK",
      message: "自检通过后只能补充 openQuestions；实体、属性、关系、域与术语变更必须回到对应阶段并重新 onto-check-model",
      modelHash: state.modelHash,
      nextTool: "onto-stage-plan",
    }
  }
  const current = normalizeModelSpec(state.model)
  const seen = new Set(current.openQuestions.map(question => `${question.question}\u0000${question.targetRef ?? ""}`))
  const additions = fragment.openQuestions.filter(question => {
    const key = `${question.question}\u0000${question.targetRef ?? ""}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const model = additions.length > 0
    ? { ...current, openQuestions: [...current.openQuestions, ...additions] }
    : current
  const saved = updateOntoSession(ctx.sessionId, { model })
  return {
    ok: true,
    noop: false,
    questionsAdded: additions.length,
    stageComplete: true,
    modelRef: MODEL_REF,
    modelHash: saved.modelHash,
    counts: modelCounts(saved.model),
    nextTool: "onto-finalize",
  }
}

// ── 已有本体 / 检索 / 推理 ─────────────────────────────────────────────

const PUBLISHED_ASSET_TOOLS = new Set(["onto-load-existing", "onto-search-resources", "onto-infer"])

/** 直接执行 onto 工具的旧运行时也必须继承同一钉定策略与脱敏出口。 */
function directTool<TInput, TOutput>(
  tool: ToolDefinition<TInput, TOutput>,
): ToolDefinition<TInput, TOutput> {
  return {
    ...tool,
    async execute(args, ctx) {
      const active = activePublishVersionPin()
      const version = active?.version ?? ctx.publishVersion ?? (ctx.backend && typeof ctx.backend === "object"
        ? (ctx.backend as { publishVersion?: number }).publishVersion
        : undefined)
      const policy = active ?? {
        version: typeof version === "number" && version > 0 ? version : undefined,
        resolutionError: missingPublishVersionResult(),
      }
      // load-existing 本身承担“无发布版时降级”的职责：跳过已发布资产读取，
      // 继续尝试草稿与 DDL，不能在状态机入口把首次建模永久堵在 load-existing。
      if (!policy.version && PUBLISHED_ASSET_TOOLS.has(tool.name) && tool.name !== "onto-load-existing") {
        return sanitizeForLlm({
          ok: false,
          ...(policy.resolutionError ?? missingPublishVersionResult()),
        }) as TOutput
      }
      return withPublishVersionPin(policy, async () => sanitizeForLlm(await tool.execute(args, ctx)) as TOutput)
    },
  }
}

const loadExistingToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-load-existing",
  description:
    "建模前的第一步：加载已发布业务本体摘要（业务域、术语）、当前建模草稿，以及草稿的 modelHash/counts。返回 available 与 warnings；服务端没有草稿接口时 warnings 会说明，不得伪造已有本体。intent=validate_only 且存在草稿时，下一步可直接 onto-check-model。",
  inputSchema: z.object({
    projectKey: z.string().optional().describe("项目标识；缺省从 run 输入读取"),
    modelKey: z.string().optional().describe("当前建模记录 key；缺省从 run 输入读取"),
    publishVersion: z.number().int().positive().optional().describe("显式发布版；缺省用 run 钉定版本"),
    intent: z.enum(["create", "revise", "validate_only"]).optional().describe("建模意图"),
  }),
  outputSchema: successObjectSchema({ modelHash: z.string().min(1), skipToCheck: z.boolean() }),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const publishVersion = activePublishVersionPin()?.version
      ?? (typeof args.publishVersion === "number" ? args.publishVersion : ctx.publishVersion)
    const loaded = await loadExistingOntology({
      ...(publishVersion ? { publishVersion } : {}),
      ...(projectKeyOf(args, ctx) ? { projectKey: projectKeyOf(args, ctx) } : {}),
      ...(modelKeyOf(args, ctx) ? { modelKey: modelKeyOf(args, ctx) } : {}),
    })
    const state = loadOntoSession(ctx.sessionId)
    const runInput = ctx.input && typeof ctx.input === "object" && !Array.isArray(ctx.input)
      ? ctx.input as Record<string, unknown>
      : {}
    const runModel = asModel(runInput.currentModel)
    // UI 每轮传入上一阶段的完整模型，优先级高于后端旧草稿，避免重复生成已完成阶段。
    const model = runModel ?? loaded.draftModel ?? state.model
    saveOntoSession(ctx.sessionId, {
      ...state,
      model,
      existing: loaded.snapshot,
    })
    const validateOnly = args.intent === "validate_only"
    const targetStage = runInput.stage === "attributes" || runInput.stage === "relations"
      ? runInput.stage
      : "entities"
    return {
      ...loaded.snapshot,
      targetStage,
      modelRef: MODEL_REF,
      modelHash: modelHashOf(model),
      counts: modelCounts(model),
      skipToCheck: validateOnly && Boolean(loaded.draftModel),
      ...(validateOnly && !loaded.draftModel
        ? { note: "没有可校验的草稿；请先提供 DDL 指纹并完成建模，或改用 intent=create/revise。" }
        : {}),
    }
  },
}

const searchResourcesToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-search-resources",
  description:
    "在已发布本体中检索资源（业务域/术语/表/指标等），用于复用已有概念、避免重复造实体。只返回命中摘要与 assetId；需要详情时再按 assetId 读取。",
  inputSchema: z.object({
    query: z.string().min(1).describe("自然语言或业务短语，后端按空格切分并做 AND→OR 降级"),
    entityType: z.string().optional().describe("限定资产类型，如 SourceEntity / Metric / BusinessTerm"),
    limit: z.number().int().positive().max(50).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 30_000,
  async execute(args, ctx) {
    const result = await searchExistingResources({
      query: String(args.query ?? ""),
      ...(ctx.publishVersion ? { publishVersion: ctx.publishVersion } : {}),
      ...(typeof args.entityType === "string" ? { entityType: args.entityType } : {}),
      ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
    })
    return { ...result }
  },
}

const inferToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-infer",
  description:
    "在已发布本体上做只读推理（关系路径/影响面/指标血缘/约束闭包/类层级/取值解析）。返回推理结论、依据与未知种子；llm 来源的结论只能作为候选，不能直接写入模型。",
  inputSchema: z.object({
    intent: z.enum([
      "relation-path",
      "impact-analysis",
      "metric-lineage",
      "constraint-closure",
      "class-hierarchy",
      "value-resolution",
    ]),
    seeds: z.array(z.string().min(1)).min(1).max(50).describe("推理种子资产 id"),
    relations: z.array(z.string()).optional(),
    depth: z.number().int().positive().max(4).optional(),
    limit: z.number().int().positive().max(100).optional(),
    minConfidence: z.number().min(0).max(1).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    return await inferExisting({
      intent: args.intent as Parameters<typeof inferExisting>[0]["intent"],
      seeds: Array.isArray(args.seeds) ? (args.seeds as string[]) : [],
      ...(ctx.publishVersion ? { publishVersion: ctx.publishVersion } : {}),
      ...(Array.isArray(args.relations) ? { relations: args.relations as string[] } : {}),
      ...(typeof args.depth === "number" ? { depth: args.depth } : {}),
      ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
      ...(typeof args.minConfidence === "number" ? { minConfidence: args.minConfidence } : {}),
    })
  },
}

// ── 建模工具链 ────────────────────────────────────────────────────────

const stagePlanToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-stage-plan",
  description:
    "规划某一建模阶段的 unit。entities 按表级清单分组；attributes 按实体分组；relations 按外键连通分量分组。返回有序 units（index 从 1 开始）与 modelHash；不要自行划分 unit。",
  inputSchema: z.object({
    ...ddlSource,
    stage: stageSchema,
    currentModel: z.any().optional().describe("离线/单测用；正常建模从会话态读取"),
    maxTablesPerUnit: z.number().int().positive().max(500).optional(),
    maxEntitiesPerUnit: z.number().int().positive().max(50).optional(),
    maxRelationTablesPerUnit: z.number().int().positive().max(50).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const noop = submitGate("onto-stage-plan", ctx)
    if (noop) return noop
    const context = await resolveDdlContext(ddlSourceOf(args, ctx))
    const stage = args.stage as ModelingStage
    const explicit = asModel(args.currentModel)
    const state = loadOntoSession(ctx.sessionId)
    const model = explicit ?? state.model
    const units = planStage(context, stage, model, {
      maxTablesPerUnit: args.maxTablesPerUnit as number | undefined,
      maxEntitiesPerUnit: args.maxEntitiesPerUnit as number | undefined,
      maxRelationTablesPerUnit: args.maxRelationTablesPerUnit as number | undefined,
    })
    setPlan(ctx.sessionId, stage, units)
    if (explicit) updateOntoSession(ctx.sessionId, { model: explicit })
    const note =
      units.length === 0
        ? stage === "entities"
          ? "上下文中没有表。"
          : stage === "attributes"
            ? "当前模型没有实体；请先完成实体类阶段。"
            : "上下文中没有外键链路，关系阶段将不产出关系。"
        : undefined
    return {
      stage,
      stageLabel: STAGE_LABELS[stage],
      stages: MODELING_STAGES.map((item) => ({ stage: item, label: STAGE_LABELS[item] })),
      units,
      counts: {
        units: units.length,
        tables: (context.tables ?? []).length,
        entities: model.entities.length,
      },
      modelRef: MODEL_REF,
      modelHash: modelHashOf(model),
      stageComplete: units.length === 0,
      ...(units.length === 0 ? { nextStage: nextStageAfter(stage) } : {}),
      ...(note ? { note } : {}),
    }
  },
}

const stageContextToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-stage-context",
  description:
    "取某一阶段某一 unit 的最小上下文。entities 只返回表级信息；attributes 只返回实体承载表字段；relations 只返回实体索引、外键约束与表目录。必须按 onto-stage-plan 的 unitIndex 顺序调用。",
  inputSchema: z.object({
    ...ddlSource,
    stage: stageSchema,
    unitIndex: z.number().int().positive(),
    units: z
      .array(
        z.object({
          index: z.number().int().positive(),
          stage: stageSchema,
          title: z.string(),
          tableAssetIds: z.array(z.string()),
          entityCodes: z.array(z.string()).optional(),
        }),
      )
      .optional(),
    currentModel: z.any().optional(),
    instruction: z.string().optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  // 属性上下文包含本 unit 全部字段及注释，不能按默认 8KB 收窄成只剩摘要。
  maxResultBytes: 512 * 1024,
  async execute(args, ctx) {
    const noop = submitGate("onto-stage-context", ctx)
    if (noop) return noop
    const context = await resolveDdlContext(ddlSourceOf(args, ctx))
    const stage = args.stage as ModelingStage
    const unitIndex = Number(args.unitIndex)
    const publishVersion = activePublishVersionPin()?.version ?? ctx.publishVersion
    const vocabulary = await loadModelingVocabulary(publishVersion)
    const contract = stageModelingContract(stage, vocabulary)
    const semanticRules = semanticSignalRules(vocabulary.semanticSignals)
    const plan = getPlan(ctx.sessionId, stage)
    if (plan && plan.units.length === 0) {
      return {
        ok: false,
        code: "E_PLAN_EMPTY",
        message: `${stage} 阶段没有 unit，应直接进入下一阶段`,
        modelRef: MODEL_REF,
      }
    }
    if (plan && unitIndex !== plan.unitIndex) {
      return {
        ok: false,
        code: "E_UNIT_ORDER",
        message: `${stage} 阶段应按顺序处理 unit：期望 ${plan.unitIndex}，收到 ${unitIndex}`,
        expectedUnitIndex: plan.unitIndex,
        unitsTotal: plan.units.length,
        modelRef: MODEL_REF,
      }
    }
    const model = asModel(args.currentModel) ?? loadOntoSession(ctx.sessionId).model
    const units = plan?.units ?? (args.units as never)
    const bundle = buildStageContext({
      context,
      stage,
      unitIndex,
      units,
      currentModel: model,
      instruction: typeof args.instruction === "string" ? args.instruction : undefined,
      contract,
      semanticSignalRules: semanticRules,
    }) as unknown as Record<string, unknown>
    return {
      ...bundle,
      modelRef: MODEL_REF,
      modelHash: modelHashOf(model),
      ...(plan ? { expectedUnitIndex: plan.unitIndex, unitsTotal: plan.units.length } : {}),
    }
  },
}

const mergeModelToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-merge-model",
  description:
    "把当前 unit 的 ModelSpec 片段并入会话态模型（确定性合并，不调模型）。必须按 onto-stage-plan 的 unitIndex 顺序调用；同一 unit 重复上报幂等。返回 modelHash/counts/stageComplete，不返回完整模型。",
  inputSchema: z.object({
    currentModel: z.any().optional().describe("离线/单测用；正常建模从会话态读取"),
    fragment: modelSpecFragmentSchema.describe("当前 unit 的 ModelSpec 增量片段；字段结构见 JSON Schema，枚举值见 stage-context 的 contract"),
    stage: stageSchema.optional().describe("当前阶段；缺省用会话态的当前计划阶段"),
    unitIndex: z.number().int().positive().optional().describe("当前 unit 序号；缺省用会话态计划"),
  }),
  outputSchema: successObjectSchema({
    modelHash: z.string().min(1),
    stageComplete: z.boolean(),
    stage: z.string().nullable().optional(),
    unitIndex: z.number().optional(),
  }),
  async execute(args, ctx) {
    const noop = submitGate("onto-merge-model", ctx)
    if (noop) {
      if (noop.noop !== true) return noop
    }
    const isModelObject = (value: unknown): boolean => !!value && typeof value === "object" && !Array.isArray(value)
    if (!isModelObject(args.fragment)) {
      return {
        ok: false,
        code: "E_MODEL_INVALID",
        message: "fragment 必须是 ModelSpec JSON 对象",
      }
    }
    const submittedFragment = normalizeModelSpec(args.fragment)
    if (noop?.noop === true) {
      const postCheck = appendPostCheckQuestions(ctx, submittedFragment, loadOntoSession(ctx.sessionId))
      if (postCheck) return postCheck
      return noop
    }
    const state = loadOntoSession(ctx.sessionId)
    const stage = (args.stage as ModelingStage | undefined) ?? state.plan?.stage
    if (state.plan && stage && state.plan.stage !== stage) {
      return {
        ok: false,
        code: "E_PLAN_STAGE",
        message: `当前计划阶段是 ${state.plan.stage}，不能合并 ${stage} 片段；请先调用 onto-stage-plan 切换阶段`,
        expectedStage: state.plan.stage,
      }
    }
    const base = asModel(args.currentModel) ?? state.model
    const fragment = normalizeModelSpec(args.fragment)
    let model = mergeModelSpec(base, fragment, { stage })
    // 实体/属性阶段的机械完整性由代码补齐，避免模型漏表、漏列或写错来源键。
    if (stage === "entities" || stage === "attributes") {
      try {
        const context = await resolveDdlContext(ddlSourceOf(args, ctx))
        const publishVersion = activePublishVersionPin()?.version ?? ctx.publishVersion
        const vocabulary = await loadModelingVocabulary(publishVersion)
        const semanticRules = semanticSignalRules(vocabulary.semanticSignals)
        model = stage === "entities"
          ? ensureSemanticSeeds(ensureTableEntities(model, context), context, semanticRules)
          : ensureAttributeCoverage(model, context)
      } catch (error) {
        // 没有 DDL 上下文时不阻断模型片段合并；check 阶段会明确报告上下文缺失。
        console.warn?.(`[onto-merge-model] DDL 确定性补全跳过: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const unitIndex = (args.unitIndex as number | undefined) ?? state.plan?.unitIndex ?? 0
    let progress: ReturnType<typeof markUnitMerged> = { ok: true }
    if (stage && state.plan) {
      progress = markUnitMerged(ctx.sessionId, stage, unitIndex)
      if (!progress.ok) {
        return {
          ok: false,
          code: progress.code,
          message: progress.message,
          expectedUnitIndex: progress.expectedUnitIndex,
          unitsTotal: progress.unitsTotal,
          modelHash: state.modelHash,
        }
      }
    }
    const saved = updateOntoSession(ctx.sessionId, { model })
    return {
      modelRef: MODEL_REF,
      modelHash: saved.modelHash,
      counts: modelCounts(saved.model),
      stage: stage ?? null,
      unitIndex: progress.unitIndex ?? unitIndex,
      unitsTotal: progress.unitsTotal ?? null,
      stageComplete: progress.stageComplete === true,
      ...(progress.nextStage ? { nextStage: progress.nextStage } : {}),
      duplicate: progress.duplicate === true,
    }
  },
}

const checkModelToolRaw: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-check-model",
  description:
    "检查 ModelSpec 是否可提交：优先调用服务端权威校验（/modeling/revisions/validate），同时跑本地确定性检查（资产 id 来源、关系断头、语义重复、覆盖诊断）。ok 表示检查已执行，passed 表示业务结论；返回 passed/issues/summary，issues 带 ownerStage，用于回到对应建模阶段修复。",
  inputSchema: z.object({
    ...ddlSource,
    model: z.any().optional().describe("待检查模型；缺省用会话态模型"),
    tableAssetIds: z.array(z.string()).optional(),
    projectKey: z.string().optional(),
  }),
  outputSchema: successObjectSchema({
    ok: z.literal(true),
    passed: z.boolean(),
    issues: z.array(ToolIssueSchema),
    modelHash: z.string().min(1),
  }),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const noop = submitGate("onto-check-model", ctx)
    if (noop) return { ...noop, issues: [], summary: { errors: 0, warnings: 0 } }
    const state = loadOntoSession(ctx.sessionId)
    const explicit = asModel(args.model)
    let model = explicit ?? state.model
    if (!explicit && model.entities.length === 0 && model.relations.length === 0) {
      return {
        ok: false,
        code: "E_MODEL_EMPTY",
        message: "会话态没有可校验的 ModelSpec；请先完成实体/属性/关系建模",
        issues: [],
      }
    }
    const warnings: string[] = []
    let local: ReturnType<typeof checkModelSpec> | undefined
    let vocabulary: ModelingVocabulary | undefined
    try {
      const context = await resolveDdlContext(ddlSourceOf(args, ctx))
      const publishVersion = activePublishVersionPin()?.version ?? ctx.publishVersion
      vocabulary = await loadModelingVocabulary(publishVersion)
      const semanticRules = semanticSignalRules(vocabulary.semanticSignals)
      // 校验和 finalize 使用同一份确定性补全后的模型，避免“校验通过但交付缺列”。
      model = completeModelFromDdl(model, context, semanticRules)
      if (!explicit) updateOntoSession(ctx.sessionId, { model })
      warnings.push(...vocabulary.warnings)
      local = checkModelSpec(context, model, {
        tableAssetIds: Array.isArray(args.tableAssetIds) ? (args.tableAssetIds as string[]) : undefined,
        vocabulary,
        semanticSignalRules: semanticRules,
      })
    } catch (error) {
      warnings.push(`本地确定性检查跳过：${error instanceof Error ? error.message : String(error)}`)
    }

    const server = await validateModelOnServer(model, projectKeyOf(args, ctx))
    const serverIssues: Array<ModelIssue & { ownerStage: OwnerStage }> = server.issues.map((issue) => {
      const mapped: ModelIssue = {
        code: typeof issue.code === "string" && issue.code ? issue.code : "E_SERVER_VALIDATION",
        severity: issue.severity === "warning" ? "warning" : "error",
        path: typeof issue.path === "string" ? issue.path : "",
        message: typeof issue.message === "string" ? issue.message : "服务端校验未通过",
        ...(issue.entityCode ? { entityCode: issue.entityCode } : {}),
      }
      return { ...mapped, ownerStage: ownerStageOf({ path: mapped.path, stage: issue.stage }) }
    })
    const localIssues = (local?.issues ?? []).map(withOwnerStage)
    const seen = new Set<string>()
    const issues = [...localIssues, ...serverIssues].filter((issue) => {
      const key = `${issue.code}\u0000${issue.path}\u0000${issue.message}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    const errors = issues.filter((issue) => issue.severity === "error").length
    const localAvailable = Boolean(local)
    const ok = localAvailable
      ? Boolean(local?.ok) && (server.available ? server.ok : true)
      : server.available
        ? server.ok
        : false
    if (!localAvailable && !server.available) {
      warnings.push("本地检查缺少 DDL 上下文，且服务端校验不可用：本次结论视为未通过，不能 finalize")
    }
    if (!server.available) {
      warnings.push(`服务端校验不可用：${server.reason ?? "未提供原因"}`)
    }
    const saved = updateOntoSession(ctx.sessionId, { model, lastIssues: issues.slice(0, 100) })
    // ok 表示“检查已执行”，passed 才是业务结论。这样状态闸可以进入回退分支，
    // 而不是把校验失败当成工具执行失败直接丢弃。
    return {
      ok: true,
      passed: ok,
      issues,
      summary: { errors, warnings: issues.length - errors },
      modelRef: MODEL_REF,
      modelHash: saved.modelHash,
      counts: modelCounts(saved.model),
      localValidation: { available: local !== undefined, warnings },
      vocabularySource: vocabulary?.source ?? "unavailable",
      serverValidation: {
        available: server.available,
        ok: server.available ? server.ok : null,
        ...(server.reason ? { reason: server.reason } : {}),
      },
      warnings,
    }
  },
}

export const loadExistingTool = directTool(loadExistingToolRaw)
export const searchResourcesTool = directTool(searchResourcesToolRaw)
export const inferTool = directTool(inferToolRaw)
export const stagePlanTool = directTool(stagePlanToolRaw)
export const stageContextTool = directTool(stageContextToolRaw)
export const mergeModelTool = directTool(mergeModelToolRaw)
export const checkModelTool = directTool(checkModelToolRaw)
