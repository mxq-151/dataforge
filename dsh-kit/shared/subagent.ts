/**
 * 子 agent 的通用定义。
 *
 * 子 agent 与顶层 agent 共用 runner / state-guard / 工具注册表，
 * 区别只在于：只能由父 agent 的 `<parent>-dispatch` 调用，不出现在任务下拉里。
 */
import type { z } from "zod"
import type { GuardConfig, ParsedToolResult } from "./tools/state-guard"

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

export interface SubAgentProgressOptions {
  /** 连续无进展阈值；默认 3。 */
  maxNoProgress?: number
  /** 相同只读动作允许次数；默认 1（首次后可再确认一次）。 */
  maxRepeatReads?: number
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
  /** 检查类工具：业务 ok=false 作为 verdict 交给 advance，而不是执行失败。 */
  checkTools?: string[]
  advance?: GuardConfig["advance"]
  allowed?: Record<string, string[]>
  observe?: GuardConfig["observe"]
  invalidates?: GuardConfig["invalidates"]
  /** 阶段说明，追加到默认 labels/notes 之后（同名键覆盖）。 */
  notes?: GuardConfig["notes"]
  /** finalize 前的业务守卫（如设计模型校验未通过则拒绝提交）。 */
  finalizeGuard?: GuardConfig["finalizeGuard"]
  /** 进展收敛策略；默认启用；传 false 关闭强制 submit 与重复动作拦截。 */
  progress?: SubAgentProgressOptions | false
}): SubAgentSpec {
  const stage = input.stage ?? "work"
  const finalizeTool = `${input.id}-finalize`
  // 连续无进展时强制进入收口阶段：只允许 finalize，物理阻断继续读取/写入空转。
  const submitStage = "submit"
  const progress: GuardConfig["progressPolicy"] | undefined =
    input.progress === false
      ? undefined
      : {
          maxNoProgress: input.progress?.maxNoProgress ?? 3,
          maxRepeatReads: input.progress?.maxRepeatReads ?? 1,
          submitStage,
        }
  const allowed: Record<string, string[]> = { ...(input.allowed ?? { [stage]: [...input.toolNames] }) }
  if (progress) allowed[submitStage] = [finalizeTool]
  // 读取工具回传 docHash 时记录最后一次读取指纹，供“内容未变化”短路。
  const observe: GuardConfig["observe"] = {
    ...Object.fromEntries(
      input.toolNames
        .filter((name) => /(^|-)read$/.test(name) || name === "code-load-doc")
        .map((name) => [
          name,
          (result: ParsedToolResult) =>
            typeof result.docHash === "string" ? { lastReadDocHash: result.docHash } : undefined,
        ]),
    ),
    ...input.observe,
  }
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
      labels: {
        [stage]: input.label,
        ...(progress ? { [submitStage]: `${input.label} · 提交结论` } : {}),
      },
      ...(progress || input.notes
        ? {
            notes: {
              ...(progress
                ? {
                    [submitStage]:
                      "连续多步没有产生新的产物或证据；只能调用 finalize 提交结论。若证据不足，请在结论中明确列出缺失项，不要重复相同参数的读取或整篇重写。",
                  }
                : {}),
              ...input.notes,
            },
          }
        : {}),
      allowed,
      advance: input.advance ?? {},
      finalizeStages: [...(input.finalizeStages ?? [stage]), ...(progress ? [submitStage] : [])],
      ...(input.checkTools ? { checkTools: input.checkTools } : {}),
      ...(Object.keys(observe).length > 0 ? { observe } : {}),
      ...(input.invalidates ? { invalidates: input.invalidates } : {}),
      ...(input.finalizeGuard ? { finalizeGuard: input.finalizeGuard } : {}),
      progressPolicy: progress,
    },
  }
}
