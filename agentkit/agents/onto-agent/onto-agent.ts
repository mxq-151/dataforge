/**
 * onto-agent：本体建模智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/lib/opencode"
import { toolOk } from "../../shared/lib/http"
import { statesOfGuard } from "../shared/state-guard"
import { ontoGuard } from "./state"
import { checkModelTool, mergeModelTool, stageContextTool, stagePlanTool } from "./tool/index"

const tools: ToolDefinition[] = [stagePlanTool, stageContextTool, mergeModelTool, checkModelTool]

/** onto-agent 的结构化输出契约。 */
export const ontoFinalize: LegacyToolDefinition = {
  description:
    "提交本体建模的结构化结果。必须在 onto-check-model 自检后调用；这是 onto-agent 的唯一最终输出。",
  args: {
    stage: z.enum(["entities", "attributes", "relations", "all"]),
    model: z.record(z.string(), z.unknown()),
    counts: z.object({
      domains: z.number(),
      entities: z.number(),
      relations: z.number(),
      terms: z.number(),
      openQuestions: z.number(),
    }),
    ok: z.boolean(),
    issues: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string() })),
  },
  execute: async (input) => toolOk(input as Record<string, unknown>),
}

export const agentPrompt = [
  "# 角色",
  "你是 DataForge 的 onto-agent，按实体类 → 属性 → 关系三阶段生成 ModelSpec 草稿。",
  "每个阶段先用 onto-stage-plan 规划 unit，再逐个 unit 调 onto-stage-context + onto-merge-model，阶段结束调 onto-check-model。",
  "最终必须调用 onto-finalize；枚举/实体类/关系以服务端契约和工具返回为准。",
].join("\n")

const inputSchema = z.object({
  ddlDigest: z.string().optional(),
  context: z.any().optional(),
  stage: z.enum(["entities", "attributes", "relations"]).optional(),
  currentModel: z.any().optional(),
  instruction: z.string().optional(),
})

const outputSchema = z.object({
  stage: z.enum(["entities", "attributes", "relations", "all"]),
  model: z.record(z.string(), z.unknown()),
  counts: z.object({
    domains: z.number(),
    entities: z.number(),
    relations: z.number(),
    terms: z.number(),
    openQuestions: z.number(),
  }),
  ok: z.boolean(),
  issues: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string(), path: z.string().optional() })),
})

export const ontoAgent: AgentDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  id: "onto-agent",
  name: "本体建模",
  description: "按实体类 → 属性 → 关系三阶段生成 ModelSpec 草稿；工具调用与合并确定性执行。",
  inputSchema,
  outputSchema,
  initialState: ontoGuard.initial,
  states: statesOfGuard(ontoGuard),
  tools,
  systemPrompt: () => agentPrompt,
}
