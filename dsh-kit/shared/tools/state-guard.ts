/**
 * opencode 工具状态闸（编码式状态流转）——通用机制，所有 agent 共用。
 *
 * 每个 agent 有一条显式状态机（GuardConfig，定义在各 agent 目录的 state.ts）；
 * 工具调用前校验「当前阶段是否允许」，调用成功后按 advance 规则决定下一阶段，
 * 并把状态与事实（facts）落到 `~/.dataforge/code-agents/state/<sessionID>.<agentId>.json`。
 *
 * 支持三种复杂流程表达：
 * 1. 分支：advance 可以是函数，读取工具结果（result）与累积事实（facts）决定目标阶段
 *    （如 task-agent 的 FAILED→preflight / SLOW→diagnose / diagnosable=none→report）；
 * 2. 停留：advance 返回当前阶段即原地不动（辅助工具如 tele-logs 在 preflight 只取证不推进）；
 * 3. 回退：advance 返回更早的阶段（如 review 复核不通过回 diagnose，带次数上限）。
 *
 * 这不是提示词约束，而是工具执行层的硬校验：越阶段调用直接返回 E_STATE_TOOL。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import type { LegacyToolDefinition, ToolContext } from "../legacy-tool"
import { toolFail } from "../lib/http"
import type { StateDefinition } from "../../agents/types"
import { deleteAgentState, loadAgentState, saveAgentState } from "../lib/agentkit-store"
import { classifyToolResult, type ClassifyOptions } from "./tool-result"
import { validateStatefulToolOutput } from "../lib/tool-output-schema"
import { isWriteToolName, recognizeIntent, requestsValidationOnly } from "../lib/intent"

/** 工具结果解析后的形态；字符串结果会先 JSON.parse。 */
export type ParsedToolResult = Record<string, unknown>

export interface GuardConfig {
  agentId: string
  initial: string
  finalStage: string
  finalizeTool: string
  /** 阶段的人类可读说明，用于提示词（等价 DSH 的 STEP_LABEL）。 */
  labels?: Record<string, string>
  /** 阶段的分支说明：当前处于该阶段时注入提示词，告诉模型为什么在这里、下一步分支条件。 */
  notes?: Record<string, string>
  /** 每个阶段允许的工具；缺省表示不限制。 */
  allowed: Record<string, string[]>
  /**
   * 工具成功后的阶段推进：
   * - 字符串：固定目标（线性）；
   * - 函数：(input, current, result, facts) => 下一阶段；返回当前阶段表示停留，
   *   返回更早阶段表示回退。result 是工具返回解析后的对象，facts 是累积事实。
   */
  advance: Record<
    string,
    string | ((input: unknown, current: string, result: ParsedToolResult, facts: Record<string, unknown>) => string)
  >
  /**
   * 工具成功后从结果中提取事实（mode/diagnosable/reviewAttempts…），合并进 facts，
   * 供后续 advance 守卫读取。函数签名 (result, input, facts) => patch。
   */
  observe?: Record<
    string,
    (
      result: ParsedToolResult,
      input: unknown,
      facts: Record<string, unknown>,
      context: ObserveContext,
    ) => Record<string, unknown> | undefined
  >
  /** 允许调用 finalize 的阶段（通常只有 finalStage）。 */
  finalizeStages?: string[]
  /** 阻断态：DSH turn 控制检测到后以 blocked 收口，不再继续请求 LLM。 */
  blockedStages?: string[]
  /**
   * 各阶段允许派发的子 agent 白名单；未配置时不限制目标（仍要求父 agent 声明 subAgents）。
   * 用于把「某阶段只能调用某类子 agent」也变成硬约束。
   */
  dispatchTargets?: Record<string, string[]>
  /**
   * 进入阶段/调用 finalize 前必须存在的 facts 键；值为断言函数时还要满足条件。
   * 缺失时返回 E_STATE_FACTS，不执行工具。
   */
  requireFacts?: Record<
    string,
    | string[]
    | ((facts: Record<string, unknown>, context: StageReadyContext) => boolean | string[])
  >
  /**
   * 工具成功后使哪些 facts 失效（通常是旧审查回执/通过结论）。
   * 支持按当前阶段或目标阶段声明；返回需要删除/置空的键。
   */
  invalidates?: Record<string, string[] | ((result: ParsedToolResult, input: unknown) => string[])>
  /** finalize 前必须匹配的产物 hash facts 键（如 docHash/planHash/scopeHash）。 */
  finalizeHashFacts?: string[]
  /**
   * finalize 证据失效后的业务回退策略；由各 agent 自己声明，finalize 层统一执行。
   * 返回 null 表示仅拒绝 finalize、不改变阶段。
   */
  recoverFinalize?: (
    facts: Record<string, unknown>,
    missing: string[],
    context: StageReadyContext,
  ) => { stage: string; clear?: string[]; patch?: Record<string, unknown> } | null
  /** 无法确认历史审查预算时的保守处理；缺省对已阻断任务要求显式重试。 */
  budgetPolicy?: { failClosedWhenUnknown?: boolean }
  /** 该 agent 需要持久化的审查预算及稳定周期键；未配置时不自动创建。 */
  reviewBudget?: {
    gates: string[]
    cycleKey: (gate: string, facts: Record<string, unknown>, objectiveKey?: string) => string
    verdictScopeHash?: (facts: Record<string, unknown>) => string
  }
  /** 产物失效后最早可安全重定基的阶段；返回 null 表示无法确定。 */
  recoveryStage?: (
    facts: Record<string, unknown>,
    knownStages: Set<string>,
    context: StageReadyContext,
  ) => string | null
  /** 检查类工具：业务 ok=false 仍作为 verdict=failed 交给 observe/advance。 */
  checkTools?: string[]
  /** 进入 brief/预算快照的审查闸门；与 requireFacts 的阶段键分开。 */
  reviewGates?: string[]
  /** finalize 前的业务守卫：返回缺失项即拒绝提交（不执行工具）。 */
  finalizeGuard?: (
    input: unknown,
    facts: Record<string, unknown>,
    context: StageReadyContext,
  ) => string[]
  /**
   * 进展收敛策略：用“产物游标”判断一步是否真的改变了工作区，
   * 连续无进展时强制进入只允许 finalize 的收口阶段，防止空转。
   */
  progressPolicy?: ProgressPolicy
}

export interface ProgressPolicy {
  /** 连续无进展阈值；默认 3。 */
  maxNoProgress?: number
  /** 相同只读动作允许次数；达到后第 N+1 次直接拦截。默认 2。 */
  maxRepeatReads?: number
  /** 收口阶段名；必须已出现在 allowed 中且只允许 finalize。 */
  submitStage?: string
}

interface StateRecord {
  agent: string
  state: string
  updatedAt: string
  facts?: Record<string, unknown>
}

function stateRoot(): string {
  const home = process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
  return path.join(home, "code-agents", "state")
}

function stateFile(sessionId: string, agentId: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "_")
  return path.join(stateRoot(), `${safe(sessionId)}.${safe(agentId)}.json`)
}

function readRecord(sessionId: string, config: GuardConfig): StateRecord | null {
  const dbRow = loadAgentState(sessionId, config.agentId)
  if (dbRow !== undefined) {
    return dbRow ? { agent: config.agentId, state: dbRow.state, facts: dbRow.facts, updatedAt: dbRow.updatedAt } : null
  }
  let raw: string
  try {
    raw = fs.readFileSync(stateFile(sessionId, config.agentId), "utf8")
  } catch {
    // DB 不可用且没有降级文件：只能按首次运行处理。
    return null
  }
  try {
    const parsed = JSON.parse(raw) as StateRecord
    if (parsed?.agent === config.agentId && typeof parsed.state === "string" && parsed.state) {
      return parsed
    }
  } catch {
    // 文件存在但损坏：不能把它当成“无状态”而重置回 initial。
    throw new Error(`E_STATE_CORRUPT: 状态文件无法解析：${stateFile(sessionId, config.agentId)}`)
  }
  throw new Error(`E_STATE_CORRUPT: 状态文件 agent/state 不合法：${stateFile(sessionId, config.agentId)}`)
}

/** 当前 GuardConfig 认识的阶段；done 是所有 agent 的终态，单独处理。 */
export function isKnownStage(config: GuardConfig, stage: string): boolean {
  return stage === "done" || stage === config.initial || stage === config.finalStage ||
    (config.blockedStages ?? []).includes(stage) || Object.prototype.hasOwnProperty.call(config.allowed, stage)
}

/** done/blocked 之外的未知阶段一律视为损坏，禁止继续执行。 */
export function assertKnownStage(config: GuardConfig, stage: string): string[] {
  return isKnownStage(config, stage) ? [] : [`state:unknown:${stage}`]
}

export interface RunStateRecord {
  state: string
  facts: Record<string, unknown>
}

/** 读取完整 run 状态（阶段 + 事实）。 */
export function loadStateRecord(sessionId: string, config: GuardConfig): RunStateRecord {
  const record = readRecord(sessionId, config)
  return record ? { state: record.state, facts: { ...(record.facts ?? {}) } } : { state: config.initial, facts: {} }
}

/** 兼容入口：只读阶段名。 */
export function loadState(sessionId: string, config: GuardConfig): string {
  return loadStateRecord(sessionId, config).state
}

function writeRecord(sessionId: string, config: GuardConfig, state: string, facts: Record<string, unknown>): void {
  if (saveAgentState(sessionId, config.agentId, state, facts)) return
  const file = stateFile(sessionId, config.agentId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(
    tmp,
    `${JSON.stringify(
      { agent: config.agentId, state, facts, updatedAt: new Date().toISOString() } satisfies StateRecord,
      null,
      2,
    )}\n`,
  )
  fs.renameSync(tmp, file)
}

/** 兼容入口：只写阶段名（保留已有事实）。 */
export function saveState(sessionId: string, config: GuardConfig, state: string): void {
  writeRecord(sessionId, config, state, loadStateRecord(sessionId, config).facts)
}

/** 恢复/意图控制面使用：整体替换阶段与 facts（调用方负责合并旧值）。 */
export function replaceStageState(
  sessionId: string,
  config: GuardConfig,
  state: string,
  facts: Record<string, unknown>,
): void {
  writeRecord(sessionId, config, state, facts)
}

/** finalize 通过 DSH 层的业务输出契约校验后，才把状态置为 done。 */
export function markFinalized(sessionId: string, config: GuardConfig): void {
  const { facts } = loadStateRecord(sessionId, config)
  writeRecord(sessionId, config, "done", facts)
}

/** 从工具结果提取产物指纹（路径 → hash），用于判断本步是否真的改变了工作区。 */
function artifactEntries(parsed: ParsedToolResult): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const push = (target: unknown, hash: unknown): void => {
    if (typeof target === "string" && target && typeof hash === "string" && hash) {
      out.push([target, hash])
    }
  }
  push(parsed.artifactPath ?? parsed.path, parsed.docHash ?? parsed.hash)
  for (const key of ["files", "ddls", "artifacts"] as const) {
    const list = parsed[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!item || typeof item !== "object") continue
      const record = item as Record<string, unknown>
      push(record.path, record.hash)
    }
  }
  return out
}

function artifactsFingerprint(artifacts: Record<string, string>): string {
  return Object.keys(artifacts)
    .sort()
    .map((key) => `${key}=${artifacts[key]}`)
    .join("\n")
}

function actionFingerprint(toolName: string, input: unknown): string {
  let body: string
  try {
    body = JSON.stringify(input ?? {})
  } catch {
    body = String(input)
  }
  return `${toolName}\u0000${body}`
}

function parseToolResult(result: unknown): ParsedToolResult | undefined {
  if (typeof result === "string") {
    const trimmed = result.trim()
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as ParsedToolResult
        }
      } catch {
        // 非 JSON 字符串按无结构结果处理。
      }
    }
    return undefined
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return result as ParsedToolResult
  }
  return undefined
}

function classificationFor(config: GuardConfig, toolName: string, result: unknown) {
  const options: ClassifyOptions = {
    check: config.checkTools?.includes(toolName),
    producesVerdict: config.checkTools?.includes(toolName),
  }
  return classifyToolResult(result, options)
}

function missingFacts(
  config: GuardConfig,
  stage: string,
  facts: Record<string, unknown>,
  context: StageReadyContext,
): string[] {
  const requirement = config.requireFacts?.[stage]
  if (!requirement) return []
  if (typeof requirement === "function") {
    const result = requirement(facts, context)
    if (result === true) return []
    if (Array.isArray(result)) return result
    return result ? [] : [`${stage}:required`]
  }
  return requirement.filter((key) => {
    const value = facts[key]
    return value === undefined || value === null || value === false || value === "" ||
      (Array.isArray(value) && value.length === 0)
  })
}

function applyInvalidations(
  config: GuardConfig,
  toolName: string,
  result: ParsedToolResult,
  input: unknown,
  facts: Record<string, unknown>,
): void {
  const rule = config.invalidates?.[toolName]
  if (!rule) return
  const keys = typeof rule === "function" ? rule(result, input) : rule
  for (const key of keys) delete facts[key]
}

/** finalize 前的产物指纹校验：facts 里记录的 hash 必须与工作区当前文件一致。 */
export interface StageReadyContext {
  sessionId?: string
  workspace?: string
  directory?: string
}

export type ObserveContext = StageReadyContext

function staleHashFacts(facts: Record<string, unknown>, keys: string[], workspace?: string): string[] {
  if (!workspace) return []
  const stale: string[] = []
  const normalize = (hash: string): string => (hash.startsWith("sha256:") ? hash.slice(7) : hash)
  const fileFor = (key: string): string | undefined => {
    if (key === "docHash") {
      return typeof facts.docPath === "string" ? facts.docPath : typeof facts.artifactPath === "string" ? facts.artifactPath : undefined
    }
    if (key === "planHash") {
      return typeof facts.planPath === "string" ? facts.planPath : undefined
    }
    return undefined
  }
  for (const key of keys) {
    const expected = facts[key]
    const file = fileFor(key)
    if (typeof expected !== "string" || !expected || !file) continue
    try {
      const absolute = path.resolve(workspace, file)
      const actual = crypto.createHash("sha256").update(fs.readFileSync(absolute)).digest("hex")
      if (normalize(expected) !== actual) stale.push(`${key}:stale`)
    } catch {
      stale.push(`${key}:unreadable`)
    }
  }
  return stale
}

/** 供 guard/finalize 调用的统一前置校验。 */
export function assertStageReady(
  config: GuardConfig,
  stage: string,
  facts: Record<string, unknown>,
  finalize = false,
  workspace?: string,
  context: StageReadyContext = {},
): string[] {
  const readyContext: StageReadyContext = { workspace, directory: workspace, ...context }
  const missing = missingFacts(config, stage, facts, readyContext)
  if (finalize) {
    for (const key of config.finalizeHashFacts ?? []) {
      if (facts[key] === undefined || facts[key] === null || facts[key] === "") missing.push(key)
    }
    missing.push(...staleHashFacts(facts, config.finalizeHashFacts ?? [], workspace))
  }
  return [...new Set(missing)]
}

export function guardTool(config: GuardConfig, toolName: string, def: LegacyToolDefinition): LegacyToolDefinition {
  return {
    ...def,
    async execute(input: unknown, context: ToolContext) {
      const sessionId = context.sessionID || "unknown"
      let current: string
      let facts: Record<string, unknown>
      try {
        const record = loadStateRecord(sessionId, config)
        current = record.state
        facts = record.facts
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return toolFail("E_STATE_CORRUPT", `状态无法读取，已拒绝执行：${message}`, { current: "unknown" })
      }
      const allowed = config.allowed[current]
      const isFinalize = toolName === config.finalizeTool
      const finalizeStages = config.finalizeStages ?? [config.finalStage]

      if (current === "done" && !(config.allowed.done ?? []).includes(toolName)) {
        return toolFail("E_STATE_TOOL", "当前会话已完成；如需修改请新建任务并说明调整范围", { current })
      }
      if (!isKnownStage(config, current)) {
        return toolFail("E_STATE_CORRUPT", `未知阶段 ${current}，已拒绝继续执行；请恢复有效状态或新建会话`, {
          current,
        })
      }

      // validate_only / explain 是独立运行模式：写工具（含 dispatch/finalize）
      // 一律拒绝，且拒绝发生在状态推进之前，不产生任何业务 facts 变化。
      const recognizedIntent = recognizeIntent(config.agentId, context.input, facts).intent
      if ((requestsValidationOnly(context.input) || recognizedIntent === "explain") && isWriteToolName(toolName)) {
        return toolFail("E_READONLY_INTENT", `当前意图只允许只读加载/检查，不能调用 ${toolName}`, {
          current,
          intent: recognizedIntent,
        })
      }

      if (isFinalize && !finalizeStages.includes(current)) {
        return toolFail("E_STATE_TOOL", `阶段 ${current} 不允许调用 ${toolName}`, {
          expected: finalizeStages,
          current,
        })
      }
      if (!isFinalize) {
        // 未在 allowed 中声明的阶段默认拒绝，不能“缺省不限制”。
        if (!allowed || !allowed.includes(toolName)) {
          return toolFail("E_STATE_TOOL", `阶段 ${current} 不允许调用 ${toolName}`, {
            expected: allowed ?? [],
            current,
          })
        }
      }
      const missing = assertStageReady(config, current, facts, isFinalize, context.directory ?? context.worktree, { sessionId })
      if (missing.length > 0) {
        return toolFail("E_STATE_FACTS", `阶段 ${current} 缺少必需的产物/审查证据`, {
          missing,
          current,
        })
      }

      if (isFinalize && config.finalizeGuard) {
        const problems = config.finalizeGuard(input, facts, {
          sessionId,
          workspace: context.directory ?? context.worktree,
          directory: context.directory ?? context.worktree,
        })
        if (problems.length > 0) {
          return toolFail("E_STATE_FACTS", "finalize 缺少有效设计校验证据，已拒绝提交", {
            missing: problems,
            current,
          })
        }
      }

      // 相同只读动作在产物未变化期间重复到达上限：直接拒绝，不再消耗 LLM 轮次。
      const progressPolicy = config.progressPolicy
      if (progressPolicy && !isFinalize && !isWriteToolName(toolName)) {
        const previous = facts.repeatAction as { key?: string; count?: number } | undefined
        const key = actionFingerprint(toolName, input)
        const limit = progressPolicy.maxRepeatReads ?? 1
        if (previous?.key === key && Number(previous.count ?? 0) >= limit) {
          // 被拦截的重复动作同样计入“无进展”，否则模型可以靠反复撞墙绕到步数上限。
          const noProgress = Number(facts.noProgress ?? 0) + 1
          const repeated = { ...facts, noProgress, repeatAction: { key, count: Number(previous.count ?? 0) + 1 } }
          // 只读 agent 不写产物，wroteSinceStart 永远为 false；重复撞墙本身已是空转信号，
          // 达到阈值后同样强制收口，避免审查子 agent 在相同读取上耗尽步数。
          const forceSubmit =
            Boolean(progressPolicy.submitStage) &&
            noProgress >= (progressPolicy.maxNoProgress ?? 3)
          const target = forceSubmit && progressPolicy.submitStage ? progressPolicy.submitStage : current
          writeRecord(sessionId, config, target, repeated)
          return toolFail(
            "E_REPEAT_ACTION",
            `动作 ${toolName} 与最近一次相同且期间产物未变化，已拒绝重复执行；不要用相同参数重试，请换参数补充证据或调用 ${config.finalizeTool} 提交结论`,
            { tool: toolName, repeated: Number(previous.count ?? 0), limit, current, stage: target },
          )
        }
      }

      const result = await def.execute(input, { ...context, guardFacts: facts })
      const classification = classificationFor(config, toolName, result)
      if (classification.execution === "failed") {
        return result
      }

      const parsed = parseToolResult(result) ?? {
        ...classification.raw,
        ...(classification.verdict ? { verdict: classification.verdict } : {}),
      }
      const outputProblem = validateStatefulToolOutput(def.outputSchema, parsed, toolName)
      if (outputProblem) {
        return toolFail("E_TOOL_OUTPUT_INVALID", outputProblem, { tool: toolName })
      }
      const nextFacts = { ...facts }
      applyInvalidations(config, toolName, parsed, input, nextFacts)
      const observe = config.observe?.[toolName]
      if (observe) {
        const patch = observe(parsed, input, nextFacts, {
          sessionId,
          workspace: context.directory ?? context.worktree,
          directory: context.directory ?? context.worktree,
        })
        if (patch) Object.assign(nextFacts, patch)
      }

      // 进展游标：产物 hash 集合是否变化。无变化计入 noProgress，写入工具标记“已写过”。
      let forceSubmit = false
      if (progressPolicy && !isFinalize) {
        const artifacts = { ...(nextFacts.progressArtifacts as Record<string, string> | undefined) }
        const before = artifactsFingerprint(artifacts)
        for (const [target, hash] of artifactEntries(parsed)) artifacts[target] = hash
        const progressed = artifactsFingerprint(artifacts) !== before
        nextFacts.progressArtifacts = artifacts
        if (isWriteToolName(toolName)) nextFacts.wroteSinceStart = true
        if (progressed) {
          nextFacts.noProgress = 0
          nextFacts.repeatAction = undefined
        } else {
          nextFacts.noProgress = Number(nextFacts.noProgress ?? 0) + 1
          if (!isWriteToolName(toolName)) {
            const key = actionFingerprint(toolName, input)
            const previous = nextFacts.repeatAction as { key?: string; count?: number } | undefined
            nextFacts.repeatAction = {
              key,
              count: previous?.key === key ? Number(previous.count ?? 0) + 1 : 1,
            }
          }
        }
        if (
          progressPolicy.submitStage &&
          nextFacts.wroteSinceStart === true &&
          Number(nextFacts.noProgress ?? 0) >= (progressPolicy.maxNoProgress ?? 3) &&
          current !== progressPolicy.submitStage
        ) {
          forceSubmit = true
        }
      }

      if (isFinalize) {
        // 不在此处直接落 done：DSH finalize 还要做服务端输出契约校验，
        // 校验通过后调用 markFinalized；否则保留原阶段允许模型修正后重试。
        if (Object.keys(nextFacts).length > Object.keys(facts).length) {
          writeRecord(sessionId, config, current, nextFacts)
        }
        return result
      }

      const next = config.advance[toolName]
      const target = next
        ? typeof next === "function"
          ? next(input, current, parsed, nextFacts)
          : next
        : current
      // 连续无进展后强制收口：阶段切换到只允许 finalize 的 submit，物理阻断继续空转。
      const finalStage = forceSubmit && progressPolicy?.submitStage ? progressPolicy.submitStage : target || current
      writeRecord(sessionId, config, finalStage, nextFacts)
      return result
    },
  }
}

/**
 * 从 GuardConfig 推导 AgentDefinition.states（展示用，单一事实源仍是 GuardConfig）。
 * transitions 取该阶段允许工具的字符串 advance 目标；函数 advance 视为停留。
 */
export function statesOfGuard(guard: GuardConfig): Record<string, StateDefinition> {
  const stages = new Set<string>([
    guard.initial,
    guard.finalStage,
    ...(guard.blockedStages ?? []),
    ...Object.keys(guard.allowed),
  ])
  const finalizeStages = guard.finalizeStages ?? [guard.finalStage]
  const out: Record<string, StateDefinition> = {}
  for (const stage of stages) {
    const allowed = [...(guard.allowed[stage] ?? [])]
    if (finalizeStages.includes(stage) && !allowed.includes(guard.finalizeTool)) {
      allowed.push(guard.finalizeTool)
    }
    const transitions = new Set<string>()
    for (const tool of allowed) {
      const next = guard.advance[tool]
      if (typeof next === "string" && next && next !== stage) transitions.add(next)
    }
    const terminal = finalizeStages.includes(stage) && stage !== guard.initial
    out[stage] = {
      name: stage,
      allowedTools: allowed,
      transitions: [...transitions],
      terminal,
    }
  }
  return out
}

export function resetStateForTest(sessionId: string, config: GuardConfig): void {
  try {
    deleteAgentState(sessionId, config.agentId)
    fs.rmSync(stateFile(sessionId, config.agentId), { force: true })
  } catch {
    // ignore
  }
}

/** 删除会话时清理 JSON 降级状态（含子 agent 的下划线转义文件名）。 */
export function deleteSessionStateFiles(sessionId: string): void {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "_")
  const escaped = safe(sessionId)
  const exactPrefix = `${escaped}.`
  const childPrefix = `${escaped}_`
  const root = stateRoot()
  try {
    for (const file of fs.readdirSync(root)) {
      if ((file.startsWith(exactPrefix) || file.startsWith(childPrefix)) && file.endsWith(".json")) {
        fs.rmSync(path.join(root, file), { force: true })
      }
    }
  } catch {
    // 目录不存在/不可读时无需阻断会话删除。
  }
}

/**
 * 子 agent 派发后的状态推进。
 *
 * `*-dispatch` 不是普通工具（由 DSH dispatch 启动并等待子 agent），因此单独提供这个入口：
 * 把派发目标与子 agent 结论写入 facts，再走同一个 advance/observe 规则。
 * 返回新的阶段；未配置 advance 时停留 当前阶段。
 */
export function applyDispatch(
  sessionId: string,
  config: GuardConfig,
  input: { agentId: string; instruction?: unknown; dispatchId?: string },
  outcome: Record<string, unknown>,
  context: StageReadyContext = {},
): string {
  const { state: current, facts } = loadStateRecord(sessionId, config)
  if (current === "done" || !isKnownStage(config, current)) return current
  const nextFacts = {
    ...facts,
    lastDispatch: input.agentId,
    // DSH 派发对账使用；旧调用不传时 facts 形状与行为保持不变。
    ...(input.dispatchId ? { lastDispatchId: input.dispatchId } : {}),
  }
  const dispatchTool = dispatchToolName(config.agentId)
  const invalidation = config.invalidates?.[dispatchTool]
  if (invalidation) {
    const keys = typeof invalidation === "function" ? invalidation(outcome, input) : invalidation
    for (const key of keys) delete nextFacts[key]
  }
  const observe = config.observe?.[dispatchTool]
  if (observe) {
    const patch = observe(outcome, input, nextFacts, {
      sessionId,
      workspace: context.workspace,
      directory: context.workspace ?? context.directory,
    })
    if (patch) Object.assign(nextFacts, patch)
  }
  const next = config.advance[dispatchTool]
  const target = typeof next === "function" ? next(input, current, outcome, nextFacts) : current
  writeRecord(sessionId, config, target || current, nextFacts)
  return target || current
}

/** 顶层编排器的虚拟派发工具名：docs-agent → docs-dispatch。 */
export function dispatchToolName(agentId: string): string {
  return `${agentId.replace(/-agent$/, "")}-dispatch`
}

/** 当前阶段允许派发的子 agent 目标；未配置阶段白名单时返回 null（不额外限制）。 */
export function allowedDispatchTargets(config: GuardConfig, state: string): string[] | null {
  return config.dispatchTargets?.[state] ?? null
}

/**
 * 当前阶段对模型可见的业务工具。
 *
 * 与 DSH 工具可见性保持同一口径：普通工具读 allowed[state]，
 * finalize 在 finalizeStages 中自动补入。未知阶段不暴露工具；done 默认无工具，
 * 配置 allowed.done 时可开放显式交付动作。
 */
export function allowedToolNames(config: GuardConfig, state: string): string[] {
  if (state === "done") return [...(config.allowed.done ?? [])]
  if (!isKnownStage(config, state)) return []
  const names = [...(config.allowed[state] ?? [])]
  const finalizeStages = config.finalizeStages ?? [config.finalStage]
  if (finalizeStages.includes(state) && !names.includes(config.finalizeTool)) {
    names.push(config.finalizeTool)
  }
  return [...new Set(names)]
}
