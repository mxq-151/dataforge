/**
 * 子 agent 的通用定义。
 *
 * 子 agent 与顶层 agent 共用 runner / state-guard / 工具注册表，
 * 区别只在于：只能由父 agent 的 `<parent>-dispatch` 调用，不出现在任务下拉里。
 */
import type { z } from "zod"
import type { GuardConfig } from "./state-guard"

export interface SubAgentSpec {
  id: string
  label: string
  /** 所属顶层 agent，决定从哪个 AgentDefinition 取工具实现。 */
  parentId: "task-agent" | "docs-agent" | "code-agent"
  prompt: string
  toolNames: string[]
  finalizeTool: string
  finalizeDescription: string
  finalizeArgs: z.ZodRawShape
  guard: GuardConfig
}

export function defineSubAgent(input: {
  id: string
  label: string
  parentId: SubAgentSpec["parentId"]
  prompt: string
  toolNames: string[]
  finalizeDescription: string
  finalizeArgs: z.ZodRawShape
  /** 初始/唯一工作阶段；默认 "work"。 */
  stage?: string
  /** 额外允许 finalize 的阶段；默认 [stage]。 */
  finalizeStages?: string[]
  advance?: GuardConfig["advance"]
  allowed?: Record<string, string[]>
}): SubAgentSpec {
  const stage = input.stage ?? "work"
  const finalizeTool = `${input.id}-finalize`
  return {
    id: input.id,
    label: input.label,
    parentId: input.parentId,
    prompt: input.prompt,
    toolNames: input.toolNames,
    finalizeTool,
    finalizeDescription: input.finalizeDescription,
    finalizeArgs: input.finalizeArgs,
    guard: {
      agentId: input.id,
      initial: stage,
      finalStage: stage,
      finalizeTool,
      labels: { [stage]: input.label },
      allowed: input.allowed ?? { [stage]: [...input.toolNames] },
      advance: input.advance ?? {},
      finalizeStages: input.finalizeStages ?? [stage],
    },
  }
}
