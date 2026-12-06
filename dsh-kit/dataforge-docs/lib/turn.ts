// @ts-nocheck
/** pre-step 状态快照、步数上限与 turn-stopping 收口。 */
import { randomUUID } from "node:crypto"
import { allowedToolNames, loadStateRecord } from "../../../agentkit/agents/shared/state-guard"
import { getDshDocsAgentSpec } from "../../../agentkit/agents/shared/dsh-docs-spec"
import { updateDshBindingCounters } from "../../../agentkit/agents/shared/dsh-run-store"
import { saveDshRunOutcome } from "../../../agentkit/agents/shared/dsh-run-store"
import { putRunOutcome } from "./bridge-client"

const MAX_STEPS = 30
const MAX_STEERS = 3

function stateText(binding, spec, options) {
  const record = loadStateRecord(binding.dataforgeSessionId, spec.guard)
  const allowed = allowedToolNames(spec.guard, record.state)
  const facts = record.facts
  const issues = Array.isArray(facts.lastReviewIssues) ? facts.lastReviewIssues.slice(0, 12) : []
  return [
    "<dataforge-coded-state>",
    `agent: ${binding.agentId}`,
    `stage: ${record.state}`,
    `allowed_tools: ${allowed.join(", ") || "(none)"}`,
    facts.artifactPath ? `artifactPath: ${facts.artifactPath}` : "",
    facts.docHash ? `docHash: ${facts.docHash}` : "",
    facts.designModelHash ? `designModelHash: ${facts.designModelHash}` : "",
    facts.recoveredFromSession ? `recoveredFromSession: ${facts.recoveredFromSession}` : "",
    facts.reviewBudgets ? `reviewBudgets: ${JSON.stringify(facts.reviewBudgets)}` : "",
    options.recoveryNoteFor?.(binding) ?? "",
    issues.length > 0 ? `unresolved_issues: ${JSON.stringify(issues)}` : "",
    `steps: ${binding.stepCount}/${MAX_STEPS}`,
    "</dataforge-coded-state>",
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
    const spec = getDshDocsAgentSpec(binding.agentId)
    if (!spec) return next()
    if (binding.role === "root" && options.initializeRootTurn) {
      const action = await options.initializeRootTurn(binding)
      if (action && action.kind !== "ready") return { kind: "reject" }
    }
    binding.stepCount += 1
    updateDshBindingCounters(binding.dshAgentSessionId, { stepCount: binding.stepCount })
    if (binding.stepCount > MAX_STEPS) {
      await options.finishBlocked(binding, "E_MAX_STEPS", `超过最大步数 ${MAX_STEPS}`)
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
        userMessage(stateText(binding, spec, options)),
      ],
    }
  })

  ctx.on("agent/turn-stopping", async ({ agent }) => {
    const binding = options.bindingOf(agent)
    if (!binding) return
    const spec = getDshDocsAgentSpec(binding.agentId)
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
  const full = { ...outcome, dataforgeSessionId: binding.parentDataforgeSessionId ?? binding.dataforgeSessionId, turnId: binding.turnId, updatedAt }
  saveDshRunOutcome(full)
  if (bridgeUrl) await putRunOutcome(bridgeUrl, full)
  return full
}
