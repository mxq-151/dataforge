// @ts-nocheck
/** pre-step 状态快照、步数上限与 turn-stopping 收口。 */
import { randomUUID } from "node:crypto"
import { allowedToolNames, loadStateRecord } from "../tools/state-guard"
import { contextManagerFor, getDshAgentSpec } from "../dsh-agent-spec"
import { renderContextBundle } from "../context-bundle"
import { updateDshBindingCounters } from "../lib/dsh-run-store"
import { saveDshRunOutcome } from "../lib/dsh-run-store"
import { putRunOutcome } from "./bridge-client"
import { sanitizeForLlm } from "../lib/backend"

const MAX_STEPS = 30
const MAX_STEERS = 3
const maxStepsFor = (spec) => spec?.agentId === "onto-agent" ? 50 : MAX_STEPS

const CONTEXT_FACT_KEYS = [
  "artifactPath", "docPath", "docHash", "designModelHash", "designValidated",
  "recoveredFromSession", "reviewBudgets", "objectiveKey", "scopeHash",
  "reviewGeneration", "processingMode", "metricCodes", "lastReadDocHash",
]

export function buildStateText(binding, spec, options) {
  const record = loadStateRecord(binding.dataforgeSessionId, spec.guard)
  const allowed = allowedToolNames(spec.guard, record.state)
  const facts = record.facts
  const manager = contextManagerFor(binding.agentId)
  const strategy = manager.main
  const runInput = options.runInputFor?.(binding)
  let stageContext = ""
  let contextError = ""
  if (strategy) {
    try {
      const input = {
        state: record.state,
        facts,
        input: runInput,
        workspace: binding.workspace,
      }
      const bundle = binding.stepCount <= 1 && strategy.buildInitialContext
        ? strategy.buildInitialContext(input)
        : strategy.buildStageContext(input)
      stageContext = renderContextBundle(bundle)
    } catch (error) {
      // 上下文投影是只读增强，不能因某个快照读取异常阻断工具循环；
      // 保留关键定位 facts，模型仍可通过读取工具获取正文。
      contextError = `context_projection_warning: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const projectedFacts = Object.fromEntries(
    CONTEXT_FACT_KEYS
      .filter(key => facts[key] !== undefined && !strategy?.omitFactKeys?.includes(key))
      .map(key => [key, facts[key]]),
  )
  return [
    "<dataforge-coded-state>",
    `agent: ${binding.agentId}`,
    `stage: ${record.state}`,
    `allowed_tools: ${allowed.join(", ") || "(none)"}`,
    Object.keys(projectedFacts).length > 0 ? `facts: ${JSON.stringify(projectedFacts)}` : "",
    options.recoveryNoteFor?.(binding) ?? "",
    `steps: ${binding.stepCount}/${maxStepsFor(spec)}`,
    contextError,
    "</dataforge-coded-state>",
    stageContext,
  ].filter(Boolean).join("\n")
}

function userMessage(text) {
  return {
    role: "user",
    id: `df-state-${randomUUID()}`,
    content: [{ type: "text", text }],
    source: { kind: "user" },
  }
}

function steer(agent, text) {
  agent.steer(userMessage(text))
}

export function registerTurnControl(ctx, options) {
  ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
    const binding = options.bindingOf(agent)
    if (!binding) return next()
    const spec = getDshAgentSpec(binding.agentId)
    if (!spec) return next()
    if (binding.role === "root" && options.initializeRootTurn) {
      const action = await options.initializeRootTurn(binding)
      if (action && action.kind !== "ready") return { kind: "reject" }
    }
    binding.stepCount += 1
    updateDshBindingCounters(binding.dshAgentSessionId, { stepCount: binding.stepCount })
    const maxSteps = maxStepsFor(spec)
    if (binding.stepCount > maxSteps) {
      await options.finishBlocked(binding, "E_MAX_STEPS", `超过最大步数 ${maxSteps}`)
      return { kind: "reject" }
    }
    // 直接加入本步 decision.messages，避免 agent.inject 留下下一步待处理消息。
    // 每步从 SQLite 重建，不依赖 compaction 摘要，也不占用 runtime-context 专用 source。
    const decision = await next()
    if (decision.kind === "reject" || signal.aborted) return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        userMessage(buildStateText(binding, spec, options)),
      ],
    }
  })

  ctx.on("agent/turn-stopping", async ({ agent }) => {
    const binding = options.bindingOf(agent)
    if (!binding) return
    const spec = getDshAgentSpec(binding.agentId)
    if (!spec) return
    const { state } = loadStateRecord(binding.dataforgeSessionId, spec.guard)
    const allowed = allowedToolNames(spec.guard, state)
    if (binding.role === "child") {
      if (state === "done") return
    } else {
      // needs_input/answered 等恢复控制结果已经持久化 outcome，不能再 steer
      // 模型继续调用工具；只有尚无 outcome 的 done/blocked 需要收口。
      if (options.hasTerminalOutcome?.(binding)) return
      if (state === "done" || state === "blocked") {
        await options.finishTerminal(binding, state)
        return
      }
    }
    if (binding.steerCount >= MAX_STEERS) {
      await options.finishBlocked(binding, "E_TURN_NOT_ADVANCING", `连续 ${MAX_STEERS} 次要求继续后仍未推进`)
      return
    }
    binding.steerCount += 1
    updateDshBindingCounters(binding.dshAgentSessionId, { steerCount: binding.steerCount })
    steer(agent, `DATAFORGE-TURN-GATE: 当前阶段 ${state} 尚未完成。只允许：${allowed.join(", ")}。请完成必要工具调用后 finalize；不要提前结束。`)
  })
}

export async function persistOutcome(binding, outcome, bridgeUrl) {
  const updatedAt = new Date().toISOString()
  // 终态输出同时进入本地运行台账与宿主 HTTP；不能只在模型事件出口脱敏。
  const full = sanitizeForLlm({
    ...outcome,
    dataforgeSessionId: binding.parentDataforgeSessionId ?? binding.dataforgeSessionId,
    turnId: binding.turnId,
    updatedAt,
  })
  saveDshRunOutcome(full)
  if (bridgeUrl) await putRunOutcome(bridgeUrl, full)
  return full
}
