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
import type { LegacyToolDefinition, ToolContext } from "../../shared/lib/opencode"
import { toolFail } from "../../shared/lib/http"
import type { StateDefinition } from "../types"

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
    (result: ParsedToolResult, input: unknown, facts: Record<string, unknown>) => Record<string, unknown> | undefined
  >
  /** 允许调用 finalize 的阶段（通常只有 finalStage）。 */
  finalizeStages?: string[]
  /** 阻断态：runner 进入后立即以 blocked 结束，不再请求 LLM。 */
  blockedStages?: string[]
  /**
   * 各阶段允许派发的子 agent 白名单；未配置时不限制目标（仍要求父 agent 声明 subAgents）。
   * 用于把「某阶段只能调用某类子 agent」也变成硬约束。
   */
  dispatchTargets?: Record<string, string[]>
}

interface StateRecord {
  agent: string
  state: string
  updatedAt: string
  facts?: Record<string, unknown>
}

const STATE_ROOT = path.join(os.homedir(), ".dataforge", "code-agents", "state")

function stateFile(sessionId: string, agentId: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_.-]/g, "_")
  return path.join(STATE_ROOT, `${safe(sessionId)}.${safe(agentId)}.json`)
}

function readRecord(sessionId: string, config: GuardConfig): StateRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(sessionId, config.agentId), "utf8")) as StateRecord
    if (parsed?.agent === config.agentId && typeof parsed.state === "string" && parsed.state) {
      return parsed
    }
  } catch {
    // 首次调用没有状态文件。
  }
  return null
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

/** finalize 通过 runner 的输出契约校验后，才把状态置为 done。 */
export function markFinalized(sessionId: string, config: GuardConfig): void {
  const { facts } = loadStateRecord(sessionId, config)
  writeRecord(sessionId, config, "done", facts)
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

function succeeded(result: unknown): boolean {
  const parsed = parseToolResult(result)
  if (parsed) return parsed.ok !== false
  return true
}

export function guardTool(config: GuardConfig, toolName: string, def: LegacyToolDefinition): LegacyToolDefinition {
  return {
    ...def,
    async execute(input: unknown, context: ToolContext) {
      const sessionId = context.sessionID || "unknown"
      const { state: current, facts } = loadStateRecord(sessionId, config)
      const allowed = config.allowed[current]
      const isFinalize = toolName === config.finalizeTool
      const finalizeStages = config.finalizeStages ?? [config.finalStage]

      if (isFinalize && !finalizeStages.includes(current)) {
        return toolFail("E_STATE_TOOL", `阶段 ${current} 不允许调用 ${toolName}`, {
          expected: finalizeStages,
          current,
        })
      }
      if (!isFinalize && allowed && !allowed.includes(toolName)) {
        return toolFail("E_STATE_TOOL", `阶段 ${current} 不允许调用 ${toolName}`, {
          expected: allowed,
          current,
        })
      }

      const result = await def.execute(input, context)
      if (!succeeded(result)) {
        return result
      }

      const parsed = parseToolResult(result) ?? {}
      const nextFacts = { ...facts }
      const observe = config.observe?.[toolName]
      if (observe) {
        const patch = observe(parsed, input, nextFacts)
        if (patch) Object.assign(nextFacts, patch)
      }

      if (isFinalize) {
        // 不在此处直接落 done：runner 还要做服务端输出契约校验，
        // 校验通过后调用 markFinalized；否则保留原阶段允许模型修正后重试。
        if (Object.keys(nextFacts).length > Object.keys(facts).length) {
          writeRecord(sessionId, config, current, nextFacts)
        }
        return result
      }

      const next = config.advance[toolName]
      if (next) {
        const target = typeof next === "function" ? next(input, current, parsed, nextFacts) : next
        // target 可以是当前阶段（停留，仅刷新事实）、更早阶段（回退）或新阶段（前进）。
        writeRecord(sessionId, config, target || current, nextFacts)
      } else if (Object.keys(nextFacts).length > 0) {
        // 没有 advance 的工具只刷新事实，不改变阶段。
        writeRecord(sessionId, config, current, nextFacts)
      }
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
    fs.rmSync(stateFile(sessionId, config.agentId), { force: true })
  } catch {
    // ignore
  }
}

/**
 * 子 agent 派发后的状态推进。
 *
 * `*-dispatch` 不是普通工具（由 runner 递归执行子 agent），因此单独提供这个入口：
 * 把派发目标与子 agent 结论写入 facts，再走同一个 advance/observe 规则。
 * 返回新的阶段；未配置 advance 时停留 当前阶段。
 */
export function applyDispatch(
  sessionId: string,
  config: GuardConfig,
  input: { agentId: string; instruction?: unknown },
  outcome: Record<string, unknown>,
): string {
  const { state: current, facts } = loadStateRecord(sessionId, config)
  const nextFacts = { ...facts, lastDispatch: input.agentId }
  const dispatchTool = dispatchToolName(config.agentId)
  const observe = config.observe?.[dispatchTool]
  if (observe) {
    const patch = observe(outcome, input, nextFacts)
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
