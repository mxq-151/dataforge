/** df-onto-mode 插件壳：三阶段业务本体建模（实体类 → 属性 → 关系）。
 *
 * 设计要点：
 * - agent 只做业务抽象与语义判断，机械完整性由确定性代码保证（表覆盖、字段绑定、外键证据）；
 * - 完整 ModelSpec 只保存在工作区会话态，工具之间用 modelHash/counts 交互；
 * - 前端按阶段启动一次 dsh 会话，stage/modelKey/ddlDigest/currentModel 通过工作区
 *   `.vds/onto/run.json` 传入；工具实参优先，缺省时读该文件；
 * - agent 不写后端：结果由前端拿回后按现有保存/上线流程落库。
 */
import { buildStageContext } from "../../core/onto/stage-context"
import { resolveDdlContext } from "../../core/onto/context-source"
import { loadExistingOntology } from "../../core/onto/existing"
import { loadModelingVocabulary, stageModelingContract } from "../../core/onto/modeling-contract"
import {
  ensureAttributeCoverage,
  ensureTableEntities,
  completeModelForStage,
  completeModelFromDdl,
} from "../../core/onto/context-completion"
import { semanticSignalRules } from "../../core/onto/semantic-signals"
import { mergeModelSpec } from "../../core/onto/merge"
import { checkModelSpec, type ModelIssue } from "../../core/onto/validate"
import { emptyModelSpec, normalizeModelSpec, type DdlContext, type ModelSpec } from "../../core/onto/model-spec"
import { MODELING_STAGES, STAGE_LABELS, foreignKeys, planStage, type ModelingStage } from "../../core/onto/stages"
import {
  getPlan,
  loadOntoSession,
  markUnitMerged,
  modelCounts,
  modelHashOf,
  ontoResultFile,
  setPlan,
  updateOntoSession,
} from "../../core/onto/model-store"
import { readOntoRunInput, type OntoRunInput } from "../../core/onto/run-context"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { arrayOf, bool, defineTool, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { isOntoAgent } from "../../sdk/mode"
import { sessionGateway, workspaceForCurrentCall } from "../../sdk/runtime"
import fs from "node:fs"
import path from "node:path"

const ONTO_SYSTEM_PROMPT = `# 角色
你是 DataForge 的 onto-agent，按「实体类 → 属性 → 关系」三阶段生成精简、可追溯的业务本体草稿。
本轮只负责 run.json 指定的一个阶段；阶段推进、unit 规划、合并与校验由确定性工具完成。
目标不是实体/关系越多越好：一个物理表实体和字段能表达清楚的内容，不再复制成派生概念。

# 三阶段方法
1. 实体类（entities）：确定物理表对应的业务实体、类别、粒度和业务域。
   - 每张表优先一个物理实体，representedBy 使用真实表资产 id；优先复用 existingEntities 的同表实体和稳定 entityCode。
   - entityKind：独立存在并被过程反复引用的事物 → master；过程、事件及明细 → event；码表/翻译/取值集合 → reference；连接两个实体的中介明细 → relationship。
   - 不要仅因 unique_id、状态、城市或时间列就新增 identity/value_enum/geo/time 概念。只有独立码表、跨表复用、明确层级或独立过程价值时才创建派生概念，并填写 derivationKind/derivationNote/derivationSources。
2. 属性（attributes）：给出简洁中文名与准确角色，绑定 sourceFieldId。
   - naturalKey 必须与 primaryKeyColumns 的有效行主键一致，主键属性 role=natural_key；不要用其他唯一标识替换已声明主键。
   - 数值度量用 measure；标识、状态、时间、名称和描述通常用 descriptor；外键列仍是描述/引用，不要仅因是 ID 就设为主键。
   - 注释明确列出至少两个取值时，写该属性的 valueDomain.allowedValues（code/label），source=ddl_declared；不要默认新建枚举实体，也不要编造未列出的取值。
3. 关系（relations）：先处理声明外键，再判断共享键与业务语义。
   - declared_fk 的 evidence 必须写真实表、constraintName 和列对；不同外键列对是不同关系。
   - cardinality 优先采用 foreignKeyHints；optional 由外键列可空性决定。业务推断使用 business_inference 并写 derivationNote，不能伪造 constraintName 或外键证据。
   - 反向关系由代码为 declared_fk 成对补全，不要手工复制反向边；业务推断关系没有明确互反语义时不需要 inverseOf。
   - 没有可信关系的孤立表可以返回空 relations，并把重要疑问写入 openQuestions。

# 工具链（严格按顺序）
1. onto_loadExisting：读取复用线索与当前运行基线。
2. onto_stagePlan：按 stage 规划 unit；重复调用不会重置本运行进度，不要自行划分 unit。
3. 逐个 unit：onto_stageContext → 只产出本 unit 的增量片段 → onto_mergeModel；按 expectedUnitIndex 顺序处理。
4. onto_checkModel：以 passed 为准；有 error 时按 ownerStage 修复并重新 merge/check。
5. 通过后调用 onto_finalize；finalize 不接受模型正文。

# 硬约束
- 不要在工具参数中回传你记忆里的完整 currentModel；会话态会保留最新合并结果，旧快照会被忽略。
- 资产 id、字段 id、关系证据必须来自阶段上下文或已有本体，不得编造。
- 完整 ModelSpec 由会话态保存；不要把整份模型复制到回复，也不要在 finalize 里改模型。
- 受控词表以 stageContext.contract 为准；证据不足时写入 openQuestions，而不是编造概念、基数或关系。`

export const name = "df-onto-mode"
export const inject = ["tools"]

function ok(data: unknown) {
  return { ok: true as const, data }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asModel(value: unknown): ModelSpec | undefined {
  const record = asRecord(value)
  return record ? normalizeModelSpec(record) : undefined
}

interface RunState {
  root: string
  run?: OntoRunInput
  modelKey?: string
}

function runStateOf(config?: Record<string, unknown>): RunState {
  const root = workspaceForCurrentCall(config)
  const run = readOntoRunInput(root)
  return { root, run, modelKey: run?.modelKey }
}

function resolveModelKey(args: Record<string, unknown>, state: RunState): string {
  // 有 run.json 时以宿主写入的 modelKey 为准，避免 Agent 误读/串读其他建模记录。
  const explicit = typeof args.modelKey === "string" ? args.modelKey.trim() : ""
  const modelKey = state.modelKey || explicit
  if (!modelKey) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_MODEL_KEY: 缺少 modelKey；请由建模工作台启动本轮运行")
  }
  return modelKey
}

function resolveStage(args: Record<string, unknown>, state: RunState): ModelingStage {
  const explicit = typeof args.stage === "string" ? args.stage.trim() : ""
  const stage = (explicit || state.run?.stage) as ModelingStage | undefined
  if (stage !== "entities" && stage !== "attributes" && stage !== "relations") {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_STAGE: 缺少合法 stage（entities/attributes/relations）")
  }
  // 三阶段各自由独立 run 驱动：本轮只允许 run.json 指定的阶段，避免一次会话越阶段改模型。
  if (state.run?.stage && explicit && explicit !== state.run.stage) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      `E_STAGE_SCOPE: 本轮只允许 ${state.run.stage} 阶段，收到 ${explicit}；请由建模工作台启动下一阶段`,
    )
  }
  return stage
}

function ddlSourceOf(args: Record<string, unknown>, state: RunState, modelKey: string) {
  // run.json 是宿主写入的权威输入；Agent 传入的 context/ddlDigest 可能只是它自己截取的
  // 片段，若优先采用会把真实表上下文缩小，导致 E_TABLE_UNKNOWN / E_FIELD_UNKNOWN 循环。
  if (state.run?.ddlDigest) {
    return { ddlDigest: state.run.ddlDigest, modelKey }
  }
  const context = args.context
  const ddlDigest = typeof args.ddlDigest === "string" && args.ddlDigest.trim()
    ? args.ddlDigest.trim()
    : undefined
  return {
    ...(context !== undefined ? { context } : {}),
    ...(ddlDigest ? { ddlDigest } : {}),
    modelKey,
  }
}

async function loadDdl(
  config: Record<string, unknown> | undefined,
  args: Record<string, unknown>,
  state: RunState,
  modelKey: string,
): Promise<DdlContext> {
  const gateway = sessionGateway(config)
  return resolveDdlContext(gateway.client, ddlSourceOf(args, state, modelKey))
}

/**
 * 当前基线模型。
 *
 * run.json 是宿主在“新一次阶段执行/重新生成”开始时写入的权威基线；会话态
 * 保存本轮已合并的最新结果。Agent 回传的 currentModel 可能是阶段开始时的旧
 * 快照，绝不能在多 unit 合并时覆盖会话态。
 */
function ensureRunBaseline(state: RunState, modelKey: string): ModelSpec {
  const persisted = loadOntoSession(state.root, modelKey)
  const runId = state.run?.runId
  const isNewRun = Boolean(runId && persisted.runId !== runId)
  if (isNewRun) {
    const baseline = state.run?.currentModel ?? emptyModelSpec()
    updateOntoSession(state.root, modelKey, {
      model: baseline,
      runId,
      plan: undefined,
      passed: false,
      checkAttempts: 0,
      lastIssues: [],
    })
    return baseline
  }
  return persisted.model
}

function baselineModel(args: Record<string, unknown>, state: RunState, modelKey: string): ModelSpec {
  ensureRunBaseline(state, modelKey)
  const persisted = loadOntoSession(state.root, modelKey)
  // 无 runId 的旧调用只在会话为空时接受显式基线；非空会话仍以最新合并结果为准。
  if (!state.run?.runId && persisted.model.entities.length === 0
    && persisted.model.relations.length === 0 && persisted.model.domains.length === 0) {
    const explicit = asModel(args.currentModel)
    if (explicit) return updateOntoSession(state.root, modelKey, { model: explicit }).model
  }
  return persisted.model
}

type OwnerStage = "entities.units" | "attributes.units" | "relations.units"

function ownerStageOf(issue: { path?: string | null; stage?: string | null }): OwnerStage {
  const issuePath = issue.path ?? ""
  if (issuePath === "/relations" || issuePath.startsWith("/relations/")) return "relations.units"
  if (issuePath.includes("/attributes")) return "attributes.units"
  if (/^\/entities\/\d+(\/|$)/.test(issuePath)) {
    return issuePath.includes("/attributes") ? "attributes.units" : "entities.units"
  }
  if (issue.stage === "relations") return "relations.units"
  if (issue.stage === "attributes") return "attributes.units"
  return "entities.units"
}

function withOwnerStage(issue: ModelIssue): ModelIssue & { ownerStage: OwnerStage } {
  return { ...issue, ownerStage: ownerStageOf(issue) }
}

/**
 * 阶段交付门禁：确定性补全后仍缺少本阶段应有产物时阻断 finalize。
 * 防止上游上下文异常/模型空转时把“0 关系”的关系阶段误标为完成。
 */
function stageIssuesOf(stage: ModelingStage, model: ModelSpec, context: DdlContext): ModelIssue[] {
  const issues: ModelIssue[] = []
  if (stage === "entities") {
    const covered = new Set(model.entities.flatMap(entity => entity.representedBy))
    for (const table of context.tables ?? []) {
      if (!covered.has(table.tableAssetId)) {
        issues.push({
          code: "E_ENTITY_MISSING",
          severity: "error",
          path: "/entities",
          message: `表 ${table.tableName} 没有对应实体，实体类阶段未完成`,
        })
      }
    }
    return issues
  }
  if (stage === "attributes") {
    for (const entity of model.entities) {
      if (entity.representedBy.length > 0 && entity.attributes.length === 0) {
        issues.push({
          code: "E_ATTRIBUTE_MISSING",
          severity: "error",
          path: "/entities",
          message: `实体 ${entity.entityCode} 没有任何属性，属性阶段未完成`,
          entityCode: entity.entityCode,
        })
      }
    }
    return issues
  }
  const tableNames = new Set((context.tables ?? []).map(table => table.tableName.toLowerCase()))
  const fkCount = (context.tables ?? []).reduce(
    (total, table) => total + foreignKeys(table).filter(key => tableNames.has(key.refTable.toLowerCase())).length,
    0,
  )
  if (fkCount > 0 && model.relations.length === 0) {
    issues.push({
      code: "E_RELATION_MISSING",
      severity: "error",
      path: "/relations",
      message: `上下文存在 ${fkCount} 条外键约束，但模型没有任何关系，关系阶段未完成`,
    })
  }
  return issues
}

function unitContextOf(context: DdlContext, tableAssetIds: string[]): DdlContext {
  const keep = new Set(tableAssetIds)
  return { ...context, tables: (context.tables ?? []).filter(table => keep.has(table.tableAssetId)) }
}

/** 阶段性确定性候选：保证即使模型漏写，也有可用的表名/字段/外键结论。 */
function suggestionsFor(
  stage: ModelingStage,
  context: DdlContext,
  tableAssetIds: string[],
  model: ModelSpec,
  entityCodes: string[],
): Record<string, unknown> {
  const scoped = unitContextOf(context, tableAssetIds)
  if (stage === "entities") {
    const seeded = ensureTableEntities(emptyModelSpec(), scoped)
    return {
      suggestedEntities: seeded.entities.map(entity => ({
        entityCode: entity.entityCode,
        name: entity.name,
        entityKind: entity.entityKind,
        domainCodes: entity.domainCodes,
        representedBy: entity.representedBy,
        naturalKey: entity.naturalKey,
        ...(entity.description ? { description: entity.description } : {}),
      })),
    }
  }
  if (stage === "attributes") {
    const codes = new Set(entityCodes)
    const unitEntities = model.entities.filter(entity => codes.has(entity.entityCode))
    const withAttrs = ensureAttributeCoverage(
      { ...emptyModelSpec(), entities: unitEntities.length > 0 ? unitEntities : model.entities },
      scoped,
    )
    return {
      suggestedAttributes: withAttrs.entities.map(entity => ({
        entityCode: entity.entityCode,
        naturalKey: entity.naturalKey,
        attributes: entity.attributes.map(attribute => ({
          attributeCode: attribute.attributeCode,
          name: attribute.name,
          role: attribute.role,
          required: attribute.required,
          sourceFieldId: attribute.sourceFieldId,
        })),
      })),
    }
  }
  const seeded = ensureTableEntities(emptyModelSpec(), scoped)
  const withRelations = completeModelFromDdl(seeded, scoped)
  return {
    suggestedRelations: withRelations.relations.map(relation => ({
      relationCode: relation.relationCode,
      name: relation.name,
      fromEntity: relation.fromEntity,
      toEntity: relation.toEntity,
      cardinality: relation.cardinality,
      optional: relation.optional,
      derivation: relation.derivation,
      evidence: relation.evidence,
      ...(relation.derivationNote ? { derivationNote: relation.derivationNote } : {}),
    })),
  }
}

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void }
    | undefined
  systemPrompt?.section({
    name: "df-onto-mode",
    order: 70,
    text: (context) => isOntoAgent(context as { agent?: never }) ? ONTO_SYSTEM_PROMPT : "",
  })

  const tools = [
    defineTool<Record<string, unknown>>({
      name: "onto_loadExisting",
      description: "建模第一步：读取当前建模记录、已发布实体复用线索与草稿模型，初始化本轮三阶段会话态。返回 targetStage/modelHash/counts。",
      parameters: objSchema({
        modelKey: str,
        intent: { type: "string", enum: ["create", "revise", "validate_only"] },
        currentModel: { type: "object" },
      }, []),
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        const gateway = sessionGateway(config)
        const loaded = await loadExistingOntology(gateway.client, { modelKey }).catch(error => ({
          snapshot: {
            available: false,
            domains: [],
            terms: [],
            draft: { available: false, reason: error instanceof Error ? error.message : String(error) },
            warnings: [`读取已有本体失败：${error instanceof Error ? error.message : String(error)}`],
          },
          draftModel: undefined,
        }))
        const previous = loadOntoSession(state.root, modelKey)
        const sameRun = Boolean(state.run?.runId && previous.runId === state.run.runId)
        const current = ensureRunBaseline(state, modelKey)
        // 同一运行内重复 loadExisting 不得把已合并的 unit 重置回 run.json 基线。
        // 新运行基线优先使用 run.json；没有 runId 的兼容调用才参考显式模型/后端草稿。
        const explicit = sameRun
          ? current
          : state.run?.runId
            ? state.run.currentModel
            : asModel(args.currentModel) ?? state.run?.currentModel ?? loaded.draftModel
        // Agent 可能把 currentModel 重新序列化后传给工具，导致 provenance.stages 丢失；
        // 这里用 run.json / 会话态已知的已完成阶段兜底，保证阶段进度不回退。
        const priorStages = [
          ...(Array.isArray((state.run?.currentModel?.provenance as { stages?: unknown } | undefined)?.stages)
            ? ((state.run?.currentModel?.provenance as { stages: unknown[] }).stages.map(String))
            : []),
          ...(Array.isArray((current.provenance as { stages?: unknown } | undefined)?.stages)
            ? ((current.provenance as { stages: unknown[] }).stages.map(String))
            : []),
        ]
        const base = explicit ?? (state.run?.runId ? current : loaded.draftModel ?? current)
        const baseStages = Array.isArray((base.provenance as { stages?: unknown } | undefined)?.stages)
          ? ((base.provenance as { stages: unknown[] }).stages.map(String))
          : []
        const done = new Set([...priorStages, ...baseStages])
        const model = done.size > 0
          ? {
              ...base,
              provenance: {
                ...(base.provenance ?? {}),
                stages: MODELING_STAGES.filter(item => done.has(item)),
              },
            }
          : base
        const saved = updateOntoSession(state.root, modelKey, {
          model,
          existing: loaded.snapshot,
          passed: false,
        })
        return ok({
          ...loaded.snapshot,
          targetStage: state.run?.stage ?? "entities",
          modelRef: "session",
          modelHash: saved.modelHash,
          counts: modelCounts(saved.model),
          skipToCheck: args.intent === "validate_only" && Boolean(loaded.draftModel),
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_stagePlan",
      description: "规划某一建模阶段的 unit：entities 按表分组，attributes 按实体分组，relations 按外键连通分量分组。返回有序 units（index 从 1 开始），不要自行划分。",
      parameters: objSchema({
        stage: { type: "string", enum: [...MODELING_STAGES] },
        modelKey: str,
        ddlDigest: str,
        context: { type: "object" },
        currentModel: { type: "object" },
        maxTablesPerUnit: num,
        maxEntitiesPerUnit: num,
        maxRelationTablesPerUnit: num,
      }, []),
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        const stage = resolveStage(args, state)
        const context = await loadDdl(config, args, state, modelKey)
        const model = baselineModel(args, state, modelKey)
        const units = planStage(context, stage, model, {
          maxTablesPerUnit: typeof args.maxTablesPerUnit === "number" ? args.maxTablesPerUnit : undefined,
          maxEntitiesPerUnit: typeof args.maxEntitiesPerUnit === "number" ? args.maxEntitiesPerUnit : undefined,
          maxRelationTablesPerUnit: typeof args.maxRelationTablesPerUnit === "number" ? args.maxRelationTablesPerUnit : undefined,
        })
        // 同一运行重复调用 stagePlan 是恢复/重试，不能把已推进的 unitIndex 重置为 1。
        setPlan(state.root, modelKey, stage, units, { preserveProgress: true })
        const note = units.length === 0
          ? stage === "entities"
            ? "上下文中没有表。"
            : stage === "attributes"
              ? "当前模型没有实体；请先完成实体类阶段。"
              : "上下文中没有外键链路，关系阶段将不产出关系。"
          : undefined
        return ok({
          stage,
          stageLabel: STAGE_LABELS[stage],
          stages: MODELING_STAGES.map(item => ({ stage: item, label: STAGE_LABELS[item] })),
          units,
          counts: { units: units.length, tables: (context.tables ?? []).length, entities: model.entities.length },
          modelRef: "session",
          modelHash: modelHashOf(model),
          stageComplete: units.length === 0,
          ...(note ? { note } : {}),
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_stageContext",
      description: "取某一阶段某一 unit 的最小上下文与确定性候选：entities 只看表级信息；attributes 只看实体承载表字段；relations 只看实体索引、外键约束与表目录。必须按 stagePlan 的 unitIndex 顺序调用。",
      parameters: objSchema({
        stage: { type: "string", enum: [...MODELING_STAGES] },
        unitIndex: num,
        modelKey: str,
        ddlDigest: str,
        context: { type: "object" },
        units: arrayOf({ type: "object" }),
        currentModel: { type: "object" },
        instruction: str,
      }, ["unitIndex"]),
      concurrencySafe: true,
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        const stage = resolveStage(args, state)
        const context = await loadDdl(config, args, state, modelKey)
        const vocabulary = await loadModelingVocabulary()
        const contract = stageModelingContract(stage, vocabulary)
        const rules = semanticSignalRules(vocabulary.semanticSignals)
        // 先识别新 run 并切换基线，再读取计划，避免沿用上一轮 run 的 unitIndex。
        const model = baselineModel(args, state, modelKey)
        let plan = getPlan(state.root, modelKey, stage)
        if (!plan) {
          // 模型可能跳过 stagePlan；这里确定性补一次，保证 unit 序号与上下文一致。
          const units = planStage(context, stage, baselineModel(args, state, modelKey))
          plan = setPlan(state.root, modelKey, stage, units)
        }
        const unitIndex = Math.trunc(Number(args.unitIndex))
        if (plan.units.length === 0) {
          return ok({
            ok: false,
            code: "E_PLAN_EMPTY",
            message: `${stage} 阶段没有 unit，应直接进入下一阶段`,
            modelRef: "session",
          })
        }
        if (unitIndex !== plan.unitIndex) {
          return ok({
            ok: false,
            code: "E_UNIT_ORDER",
            message: `${stage} 阶段应按顺序处理 unit：期望 ${plan.unitIndex}，收到 ${unitIndex}`,
            expectedUnitIndex: plan.unitIndex,
            unitsTotal: plan.units.length,
            modelRef: "session",
          })
        }
        const unit = plan.units[unitIndex - 1]
        const bundle = buildStageContext({
          context,
          stage,
          unitIndex,
          units: plan.units,
          currentModel: model,
          instruction: typeof args.instruction === "string" ? args.instruction : state.run?.instruction,
          contract,
          semanticSignalRules: rules,
        }) as unknown as Record<string, unknown>
        const suggestions = suggestionsFor(stage, context, unit.tableAssetIds, model, unit.entityCodes)
        return ok({
          ...bundle,
          ...suggestions,
          modelRef: "session",
          modelHash: modelHashOf(model),
          expectedUnitIndex: plan.unitIndex,
          unitsTotal: plan.units.length,
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_mergeModel",
      description: "把当前 unit 的 ModelSpec 片段并入会话态模型（确定性合并，不调模型）。必须按 stagePlan 的 unitIndex 顺序；同一 unit 重复上报幂等。返回 modelHash/counts/stageComplete，不返回完整模型。",
      parameters: objSchema({
        fragment: { type: "object" },
        stage: { type: "string", enum: [...MODELING_STAGES] },
        unitIndex: num,
        modelKey: str,
        ddlDigest: str,
        context: { type: "object" },
        currentModel: { type: "object" },
      }, ["fragment"]),
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        const fragment = asRecord(args.fragment)
        if (!fragment) return ok({ ok: false, code: "E_MODEL_INVALID", message: "fragment 必须是 ModelSpec JSON 对象" })
        const before = loadOntoSession(state.root, modelKey)
        const runChanged = Boolean(state.run?.runId && before.runId !== state.run.runId)
        const baseline = baselineModel(args, state, modelKey)
        let plan = getPlan(state.root, modelKey)
        if (!plan || runChanged || plan.stage !== resolveStage(args, state)) {
          const stage = resolveStage(args, state)
          const context = await loadDdl(config, args, state, modelKey)
          plan = setPlan(state.root, modelKey, stage, planStage(context, stage, baseline))
        }
        const stage = (typeof args.stage === "string" ? args.stage : plan.stage) as ModelingStage
        if (state.run?.stage && stage !== state.run.stage) {
          return ok({
            ok: false,
            code: "E_STAGE_SCOPE",
            message: `本轮只允许 ${state.run.stage} 阶段，收到 ${stage}；请由建模工作台启动下一阶段`,
          })
        }
        if (plan.stage !== stage) {
          return ok({
            ok: false,
            code: "E_PLAN_STAGE",
            message: `当前计划阶段是 ${plan.stage}，不能合并 ${stage} 片段；请先调用 onto_stagePlan 切换阶段`,
            expectedStage: plan.stage,
          })
        }
        const requestedUnit = typeof args.unitIndex === "number" ? Math.trunc(args.unitIndex) : plan.unitIndex
        const currentSession = loadOntoSession(state.root, modelKey)
        const currentHash = currentSession.modelHash
        if (plan.mergedUnitIndexes.includes(requestedUnit) || plan.unitIndex > plan.units.length) {
          // 已确认 unit 或整阶段完成后的重试必须完全忽略片段，连内存合并也不执行。
          return ok({
            ok: true,
            duplicate: true,
            modelRef: "session",
            modelHash: currentHash,
            counts: modelCounts(currentSession.model),
            stage,
            unitIndex: plan.unitIndex,
            unitsTotal: plan.units.length,
            stageComplete: plan.unitIndex > plan.units.length,
            ...(plan.unitIndex > plan.units.length ? { nextStage: stage === "entities" ? "attributes" : stage === "attributes" ? "relations" : "check" } : {}),
          })
        }
        if (requestedUnit !== plan.unitIndex) {
          return ok({
            ok: false,
            code: "E_UNIT_ORDER",
            message: `${stage} 阶段应按顺序处理 unit：期望 ${plan.unitIndex}，收到 ${requestedUnit}`,
            expectedUnitIndex: plan.unitIndex,
            modelHash: currentHash,
          })
        }
        const base = currentSession.model
        let model = mergeModelSpec(base, normalizeModelSpec(fragment), { stage })
        if (stage === "entities" || stage === "attributes") {
          try {
            const context = await loadDdl(config, args, state, modelKey)
            const vocabulary = await loadModelingVocabulary()
            const rules = semanticSignalRules(vocabulary.semanticSignals)
            model = stage === "entities"
              ? ensureTableEntities(model, context)
              : ensureAttributeCoverage(model, context, rules)
          } catch (error) {
            // 没有 DDL 上下文时不阻断模型片段合并；check 阶段会明确报告上下文缺失。
            ctx.logger?.warn?.(`[onto_mergeModel] DDL 确定性补全跳过: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const progress = markUnitMerged(state.root, modelKey, stage, requestedUnit)
        if (!progress.ok) {
          return ok({ ...progress, ok: false, modelHash: loadOntoSession(state.root, modelKey).modelHash })
        }
        const saved = updateOntoSession(state.root, modelKey, { model, passed: false })
        return ok({
          modelRef: "session",
          modelHash: saved.modelHash,
          counts: modelCounts(saved.model),
          stage,
          unitIndex: progress.unitIndex ?? requestedUnit,
          unitsTotal: progress.unitsTotal ?? plan.units.length,
          stageComplete: progress.stageComplete === true,
          ...(progress.nextStage ? { nextStage: progress.nextStage } : {}),
          duplicate: progress.duplicate === true,
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_checkModel",
      description: "检查会话态 ModelSpec 是否可提交：DDL 确定性补全后跑本地检查（资产 id 来源、关系断头、语义重复、覆盖诊断）。ok 表示检查已执行，passed 表示业务结论；issues 带 ownerStage 用于回对应阶段修复。",
      parameters: objSchema({
        modelKey: str,
        ddlDigest: str,
        context: { type: "object" },
        model: { type: "object" },
        stage: { type: "string", enum: [...MODELING_STAGES] },
        tableAssetIds: arrayOf(str),
      }, []),
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        baselineModel(args, state, modelKey)
        const current = loadOntoSession(state.root, modelKey)
        // check 只检查会话态；Agent 回传的整份 model 可能是旧快照，不能覆盖已合并结果。
        let model = current.model
        if (model.entities.length === 0 && model.relations.length === 0) {
          return ok({
            ok: false,
            code: "E_MODEL_EMPTY",
            message: "会话态没有可校验的 ModelSpec；请先完成实体/属性/关系建模",
            issues: [],
          })
        }
        const warnings: string[] = []
        let local: ReturnType<typeof checkModelSpec> | undefined
        let checkedContext: DdlContext | undefined
        // 只补全本轮阶段及之前的内容，避免实体阶段提前产出属性/关系。
        const requestedStage = typeof args.stage === "string" ? args.stage : undefined
        if (state.run?.stage && requestedStage && requestedStage !== state.run.stage) {
          return ok({
            ok: false,
            code: "E_STAGE_SCOPE",
            message: `本轮只允许 ${state.run.stage} 阶段，收到 ${requestedStage}`,
          })
        }
        const stage = (state.run?.stage
          ?? requestedStage
          ?? current.plan?.stage
          ?? "relations") as ModelingStage
        try {
          const context = await loadDdl(config, args, state, modelKey)
          checkedContext = context
          const vocabulary = await loadModelingVocabulary()
          const rules = semanticSignalRules(vocabulary.semanticSignals)
          model = completeModelForStage(model, context, stage, rules)
          warnings.push(...vocabulary.warnings)
          // 有 run.json 时表范围由宿主决定，忽略 Agent 自选的 tableAssetIds。
          local = checkModelSpec(context, model, {
            tableAssetIds: !state.run && Array.isArray(args.tableAssetIds) ? args.tableAssetIds.map(String) : undefined,
            vocabulary,
            semanticSignalRules: rules,
          })
        } catch (error) {
          warnings.push(`本地确定性检查跳过：${error instanceof Error ? error.message : String(error)}`)
        }
        const stageIssues = checkedContext ? stageIssuesOf(stage, model, checkedContext) : []
        const issues = [...(local?.issues ?? []), ...stageIssues].map(withOwnerStage)
        const errors = issues.filter(issue => issue.severity === "error").length
        const passed = Boolean(local?.ok) && stageIssues.length === 0
        if (!local) warnings.push("缺少 DDL 上下文：本次检查未执行，不能 finalize")
        const saved = updateOntoSession(state.root, modelKey, {
          model,
          passed,
          checkAttempts: current.checkAttempts + 1,
          lastIssues: issues.slice(0, 100) as never,
        })
        return ok({
          ok: true,
          passed,
          issues,
          summary: { errors, warnings: issues.length - errors },
          modelRef: "session",
          modelHash: saved.modelHash,
          counts: modelCounts(saved.model),
          localValidation: { available: local !== undefined, warnings },
          vocabularySource: "local",
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_finalize",
      description: "提交建模结果。必须在该阶段 onto_checkModel 通过后调用；模型从会话态读取，不接受模型正文。返回完整 ModelSpec，并落盘到工作区 .vds/onto/<modelKey>.model.json 供宿主读取。",
      parameters: objSchema({
        ok: bool,
        stage: { type: "string", enum: ["entities", "attributes", "relations", "all"] },
        modelKey: str,
        model: { type: "object" },
        counts: { type: "object" },
        issues: arrayOf({ type: "object" }),
        projectKey: str,
      }, ["ok"]),
      execute: async (args) => {
        const state = runStateOf(config)
        const modelKey = resolveModelKey(args, state)
        if (args.ok !== true) {
          return ok({ ok: false, code: "E_CHECK_NOT_PASSED", message: "onto_checkModel 尚未通过：先修正 issues 并重新自检，再调用 onto_finalize" })
        }
        if (args.model !== undefined) {
          return ok({
            ok: false,
            code: "E_MODEL_IMMUTABLE",
            message: "onto_finalize 不接受 model 正文；请通过 onto_mergeModel 修改并重新自检",
          })
        }
        const session = loadOntoSession(state.root, modelKey)
        if (session.passed !== true) {
          return ok({ ok: false, code: "E_CHECK_NOT_PASSED", message: "会话态自检未通过：请先调用 onto_checkModel 并修正 error" })
        }
        let model = session.model
        if (model.entities.length === 0 && model.relations.length === 0) {
          return ok({ ok: false, code: "E_MODEL_EMPTY", message: "会话态没有可提交的 ModelSpec：请先完成实体/属性/关系建模" })
        }
        const stage = typeof args.stage === "string" && args.stage !== "all" ? args.stage : state.run?.stage
        if (state.run?.runId && session.runId && session.runId !== state.run.runId) {
          return ok({ ok: false, code: "E_RUN_STALE", message: "会话模型不属于当前运行，请重新执行 onto_checkModel" })
        }
        if (stage === "entities" || stage === "attributes" || stage === "relations") {
          // 阶段进度以「本轮输入模型 + 会话态模型 + 当前阶段」的并集为准，避免 Agent
          // 重写 currentModel 时丢掉之前已完成的阶段。
          const declared = [
            ...(Array.isArray((state.run?.currentModel?.provenance as { stages?: unknown } | undefined)?.stages)
              ? ((state.run?.currentModel?.provenance as { stages: unknown[] }).stages.map(String))
              : []),
            ...(Array.isArray((model.provenance as { stages?: unknown } | undefined)?.stages)
              ? ((model.provenance as { stages: unknown[] }).stages.map(String))
              : []),
          ]
          const done = new Set(declared)
          done.add(stage)
          model = {
            ...model,
            provenance: {
              ...(model.provenance ?? {}),
              stages: MODELING_STAGES.filter(item => done.has(item)),
              generator: "df-onto-mode",
              modelKey,
            },
          }
        }
        const result = {
          model,
          stage: stage ?? "all",
          modelKey,
          ...(state.run?.runId ? { runId: state.run.runId } : {}),
          modelHash: modelHashOf(model),
          counts: modelCounts(model),
          updatedAt: new Date().toISOString(),
        }
        const file = ontoResultFile(state.root, modelKey)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.tmp`
        fs.writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`)
        fs.renameSync(tmp, file)
        updateOntoSession(state.root, modelKey, { model, passed: true })
        return ok({ ...result, artifact: file })
      },
    }),
  ]

  registerTools(ctx, tools, { when: isOntoAgent, requiresMode: "onto" })
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
