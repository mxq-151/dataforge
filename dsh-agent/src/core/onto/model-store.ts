/**
 * onto 会话态：当前 ModelSpec、unit 计划、自检计数与已有本体快照。
 *
 * dsh 的 ACP session 按阶段创建，所以状态不再按 agent 会话 id 存放，而是按
 * 「工作区 + 建模记录 modelKey」隔离在 `.vds/onto/` 下；同一模型的多阶段运行
 * 共享同一份确定性状态，跨阶段靠前端传入的 currentModel 校准。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { emptyModelSpec, normalizeModelSpec, type ModelSpec } from "./model-spec"
import type { ModelingStage, StageUnit } from "./stages"
import type { ModelIssue } from "./validate"

export interface OntoPlan {
  stage: ModelingStage
  units: StageUnit[]
  /** 下一个待处理的 unit 序号，从 1 开始；全部完成后为 units.length + 1。 */
  unitIndex: number
  mergedUnitIndexes: number[]
}

export interface OntoExistingSnapshot {
  available: boolean
  publishVersion?: number
  domains: Array<{ code: string; name: string; description?: string }>
  concepts: Array<{ code: string; name: string }>
  /** 已发布业务实体摘要，供 Agent 复用已有概念而不是重复造实体。 */
  entities?: Array<{ code: string; name: string; representedBy: string[] }>
  draft: {
    available: boolean
    modelHash?: string
    counts?: Record<string, number>
    reason?: string
  }
  warnings: string[]
}

export interface OntoSessionState {
  model: ModelSpec
  modelHash: string
  /** 当前会话对应的 run.json.runId；变化时以新运行基线重新初始化。 */
  runId?: string
  plan?: OntoPlan
  checkAttempts: number
  lastIssues: ModelIssue[]
  passed?: boolean
  existing?: OntoExistingSnapshot
  updatedAt: string
}

export interface MergeProgress {
  ok: boolean
  code?: string
  message?: string
  duplicate?: boolean
  expectedUnitIndex?: number
  unitIndex?: number
  unitsTotal?: number
  stageComplete?: boolean
  nextStage?: ModelingStage | "check"
}

export const CHECK_RETRY_LIMIT = 2

function safeSegment(value: string): string {
  return (value || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 180)
}

export function ontoDir(workspace: string): string {
  return path.join(workspace, ".vds", "onto")
}

export function ontoStateFile(workspace: string, modelKey: string): string {
  return path.join(ontoDir(workspace), `${safeSegment(modelKey)}.state.json`)
}

export function ontoResultFile(workspace: string, modelKey: string): string {
  return path.join(ontoDir(workspace), `${safeSegment(modelKey)}.model.json`)
}

export function modelHashOf(model: ModelSpec): string {
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(model)).digest("hex")}`
}

export function modelCounts(model: ModelSpec): Record<string, number> {
  return {
    domains: model.domains.length,
    entities: model.entities.length,
    attributes: model.entities.reduce((total, entity) => total + entity.attributes.length, 0),
    relations: model.relations.length,
    concepts: model.concepts.length,
    openQuestions: model.openQuestions.length,
  }
}

function emptyState(): OntoSessionState {
  const model = emptyModelSpec()
  return {
    model,
    modelHash: modelHashOf(model),
    checkAttempts: 0,
    lastIssues: [],
    updatedAt: new Date().toISOString(),
  }
}

function isStage(value: unknown): value is ModelingStage {
  return value === "entities" || value === "attributes" || value === "relations"
}

function isPlan(value: unknown): value is OntoPlan {
  if (!value || typeof value !== "object") return false
  const plan = value as OntoPlan
  return (
    isStage(plan.stage) &&
    Array.isArray(plan.units) &&
    Number.isInteger(plan.unitIndex) &&
    Array.isArray(plan.mergedUnitIndexes)
  )
}

/** 读取会话态；文件损坏或不存在时返回空模型，不阻断建模。 */
export function loadOntoSession(workspace: string, modelKey: string): OntoSessionState {
  try {
    const raw = JSON.parse(fs.readFileSync(ontoStateFile(workspace, modelKey), "utf8")) as Partial<OntoSessionState>
    const model = normalizeModelSpec(raw.model ?? emptyModelSpec())
    return {
      model,
      modelHash: typeof raw.modelHash === "string" && raw.modelHash ? raw.modelHash : modelHashOf(model),
      ...(typeof raw.runId === "string" && raw.runId ? { runId: raw.runId } : {}),
      ...(isPlan(raw.plan) ? { plan: raw.plan } : {}),
      checkAttempts: Number.isFinite(raw.checkAttempts) ? Number(raw.checkAttempts) : 0,
      lastIssues: Array.isArray(raw.lastIssues) ? (raw.lastIssues.slice(0, 100) as ModelIssue[]) : [],
      ...(raw.passed === true ? { passed: true } : {}),
      ...(raw.existing && typeof raw.existing === "object" ? { existing: raw.existing } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    }
  } catch {
    return emptyState()
  }
}

/** 原子写会话态；写失败只影响跨轮恢复，不阻断当前工具调用。 */
export function saveOntoSession(workspace: string, modelKey: string, state: OntoSessionState): OntoSessionState {
  const model = normalizeModelSpec(state.model ?? emptyModelSpec())
  const next: OntoSessionState = {
    ...state,
    model,
    modelHash: modelHashOf(model),
    ...(state.runId ? { runId: state.runId } : {}),
    lastIssues: Array.isArray(state.lastIssues) ? state.lastIssues.slice(0, 100) : [],
    updatedAt: new Date().toISOString(),
  }
  try {
    const file = ontoStateFile(workspace, modelKey)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`)
    fs.renameSync(tmp, file)
  } catch {
    // 降级：本次 run 仍可在内存外继续使用返回值。
  }
  return next
}

export function updateOntoSession(
  workspace: string,
  modelKey: string,
  patch: Partial<OntoSessionState> & { model?: ModelSpec },
): OntoSessionState {
  const current = loadOntoSession(workspace, modelKey)
  return saveOntoSession(workspace, modelKey, {
    ...current,
    ...patch,
    model: patch.model ? normalizeModelSpec(patch.model) : current.model,
    lastIssues: patch.lastIssues ?? current.lastIssues,
  })
}

/** 测试隔离：删除指定模型的建模态。 */
export function resetOntoSession(workspace: string, modelKey: string): void {
  try {
    fs.rmSync(ontoStateFile(workspace, modelKey), { force: true })
  } catch {
    // ignore
  }
}

/** 开始一个阶段的 unit 计划；单位为空时 unitIndex=0，调用方应直接进入下一阶段。 */
export function setPlan(
  workspace: string,
  modelKey: string,
  stage: ModelingStage,
  units: StageUnit[],
  options: { preserveProgress?: boolean } = {},
): OntoPlan {
  const current = loadOntoSession(workspace, modelKey).plan
  const sameUnits = current?.stage === stage
    && current.units.length === units.length
    && current.units.every((unit, index) => {
      const next = units[index]
      return Boolean(next)
        && unit.tableAssetIds.length === next.tableAssetIds.length
        && unit.tableAssetIds.every((id, idIndex) => id === next.tableAssetIds[idIndex])
        && unit.entityCodes.length === next.entityCodes.length
        && unit.entityCodes.every((code, codeIndex) => code === next.entityCodes[codeIndex])
    })
  const preserve = options.preserveProgress === true && sameUnits
  const plan: OntoPlan = preserve
    ? { ...current, units }
    : {
        stage,
        units,
        unitIndex: units.length > 0 ? 1 : 0,
        mergedUnitIndexes: [],
      }
  updateOntoSession(workspace, modelKey, { plan, passed: false })
  return plan
}

/** 当前阶段计划；不存在或阶段不符时返回 undefined。 */
export function getPlan(workspace: string, modelKey: string, stage?: ModelingStage): OntoPlan | undefined {
  const plan = loadOntoSession(workspace, modelKey).plan
  if (!plan) return undefined
  if (stage && plan.stage !== stage) return undefined
  return plan
}

export function nextStageAfter(stage: ModelingStage): ModelingStage | "check" {
  if (stage === "entities") return "attributes"
  if (stage === "attributes") return "relations"
  return "check"
}

/**
 * 记录一个 unit 已合并。
 *
 * - 必须按 unitIndex 顺序；
 * - 重复上报同一 unit 视为幂等（例如网络重试），不重复推进；
 * - 全部合并后返回 stageComplete=true 与下一阶段。
 */
export function markUnitMerged(
  workspace: string,
  modelKey: string,
  stage: ModelingStage,
  unitIndex: number,
): MergeProgress {
  const state = loadOntoSession(workspace, modelKey)
  const plan = state.plan
  if (!plan || plan.stage !== stage) {
    return {
      ok: false,
      code: "E_PLAN_MISSING",
      message: `没有 ${stage} 阶段的 unit 计划：请先调用 onto_stagePlan`,
    }
  }
  if (plan.units.length === 0) {
    return {
      ok: false,
      code: "E_PLAN_EMPTY",
      message: `${stage} 阶段没有 unit，不能合并片段`,
      unitIndex: 0,
      unitsTotal: 0,
      stageComplete: true,
      nextStage: nextStageAfter(stage),
    }
  }
  if (plan.mergedUnitIndexes.includes(unitIndex)) {
    return {
      ok: true,
      duplicate: true,
      unitIndex: plan.unitIndex,
      unitsTotal: plan.units.length,
      stageComplete: plan.unitIndex > plan.units.length,
      nextStage: plan.unitIndex > plan.units.length ? nextStageAfter(stage) : undefined,
    }
  }
  if (unitIndex !== plan.unitIndex) {
    return {
      ok: false,
      code: "E_UNIT_ORDER",
      message: `${stage} 阶段应按顺序处理 unit：期望 ${plan.unitIndex}，收到 ${unitIndex}`,
      expectedUnitIndex: plan.unitIndex,
      unitIndex: plan.unitIndex,
      unitsTotal: plan.units.length,
    }
  }
  plan.mergedUnitIndexes.push(unitIndex)
  plan.unitIndex = unitIndex + 1
  const stageComplete = plan.unitIndex > plan.units.length
  updateOntoSession(workspace, modelKey, { plan, passed: false })
  return {
    ok: true,
    unitIndex: plan.unitIndex,
    unitsTotal: plan.units.length,
    stageComplete,
    ...(stageComplete ? { nextStage: nextStageAfter(stage) } : {}),
  }
}

/** 自检失败是否还有自动修复额度（最多 CHECK_RETRY_LIMIT 次重试）。 */
export function canRetryCheck(attempts: number): boolean {
  return attempts <= CHECK_RETRY_LIMIT
}
