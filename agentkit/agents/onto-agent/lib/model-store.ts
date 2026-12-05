/**
 * onto-agent 会话态：当前 ModelSpec、unit 计划、自检计数与已有本体快照。
 *
 * 设计约束（agent-context-and-state-design.md §7.3 / §8.4）：
 * - 完整 ModelSpec 不进入 facts 与提示词，只在本模块保存；
 * - 工具之间用 modelRef / modelHash / counts 交互，finalize 时才取出完整模型；
 * - unit 由代码按 onto-stage-plan 的顺序推进，防止跳 unit 或重复合并；
 * - 开发阶段不做历史迁移：文件不存在即初始化空模型。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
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
  terms: Array<{ code: string; name: string }>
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
  plan?: OntoPlan
  checkAttempts: number
  lastIssues: ModelIssue[]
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

const CHECK_RETRY_LIMIT = 2

function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

function safeSessionId(sessionId: string): string {
  return (sessionId || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 180)
}

export function ontoSessionFile(sessionId: string): string {
  return path.join(dataforgeHome(), "code-agents", "onto-sessions", `${safeSessionId(sessionId)}.json`)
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
    terms: model.terms.length,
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
export function loadOntoSession(sessionId: string): OntoSessionState {
  try {
    const raw = JSON.parse(fs.readFileSync(ontoSessionFile(sessionId), "utf8")) as Partial<OntoSessionState>
    const model = normalizeModelSpec(raw.model ?? emptyModelSpec())
    return {
      model,
      modelHash: typeof raw.modelHash === "string" && raw.modelHash ? raw.modelHash : modelHashOf(model),
      ...(isPlan(raw.plan) ? { plan: raw.plan } : {}),
      checkAttempts: Number.isFinite(raw.checkAttempts) ? Number(raw.checkAttempts) : 0,
      lastIssues: Array.isArray(raw.lastIssues) ? (raw.lastIssues.slice(0, 100) as ModelIssue[]) : [],
      ...(raw.existing && typeof raw.existing === "object" ? { existing: raw.existing } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    }
  } catch {
    return emptyState()
  }
}

/** 原子写会话态；写失败只影响跨轮恢复，不阻断当前工具调用。 */
export function saveOntoSession(sessionId: string, state: OntoSessionState): OntoSessionState {
  const model = normalizeModelSpec(state.model ?? emptyModelSpec())
  const next: OntoSessionState = {
    ...state,
    model,
    modelHash: modelHashOf(model),
    lastIssues: Array.isArray(state.lastIssues) ? state.lastIssues.slice(0, 100) : [],
    updatedAt: new Date().toISOString(),
  }
  try {
    const file = ontoSessionFile(sessionId)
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
  sessionId: string,
  patch: Partial<OntoSessionState> & { model?: ModelSpec },
): OntoSessionState {
  const current = loadOntoSession(sessionId)
  return saveOntoSession(sessionId, {
    ...current,
    ...patch,
    model: patch.model ? normalizeModelSpec(patch.model) : current.model,
    lastIssues: patch.lastIssues ?? current.lastIssues,
  })
}

/** 测试隔离：删除指定会话的建模态。 */
export function resetOntoSession(sessionId: string): void {
  try {
    fs.rmSync(ontoSessionFile(sessionId), { force: true })
  } catch {
    // ignore
  }
}

/** 开始一个阶段的 unit 计划；单位为空时 unitIndex=0，调用方应直接进入下一阶段。 */
export function setPlan(sessionId: string, stage: ModelingStage, units: StageUnit[]): OntoPlan {
  const plan: OntoPlan = {
    stage,
    units,
    unitIndex: units.length > 0 ? 1 : 0,
    mergedUnitIndexes: [],
  }
  updateOntoSession(sessionId, { plan })
  return plan
}

/** 当前阶段计划；不存在或阶段不符时返回 undefined。 */
export function getPlan(sessionId: string, stage?: ModelingStage): OntoPlan | undefined {
  const plan = loadOntoSession(sessionId).plan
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
  sessionId: string,
  stage: ModelingStage,
  unitIndex: number,
): MergeProgress {
  const state = loadOntoSession(sessionId)
  const plan = state.plan
  if (!plan || plan.stage !== stage) {
    return {
      ok: false,
      code: "E_PLAN_MISSING",
      message: `没有 ${stage} 阶段的 unit 计划：请先调用 onto-stage-plan`,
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
  updateOntoSession(sessionId, { plan })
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

export { CHECK_RETRY_LIMIT }
