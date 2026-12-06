/**
 * onto-agent：本体建模智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/lib/opencode"
import { toolFail, toolOk } from "../../shared/lib/http"
import { statesOfGuard } from "../../shared/tools/state-guard"
import { ontoGuard } from "./state"
import {
  checkModelTool,
  inferTool,
  loadExistingTool,
  mergeModelTool,
  searchResourcesTool,
  stageContextTool,
  stagePlanTool,
} from "./tools/index"
import { modelCounts, modelHashOf, loadOntoSession } from "./lib/model-store"

const tools: ToolDefinition[] = [
  loadExistingTool,
  searchResourcesTool,
  inferTool,
  stagePlanTool,
  stageContextTool,
  mergeModelTool,
  checkModelTool,
]

const countsSchema = z.object({
  domains: z.number(),
  entities: z.number(),
  relations: z.number(),
  terms: z.number(),
  openQuestions: z.number(),
})

/** onto-agent 的结构化输出契约。 */
export const ontoFinalize: LegacyToolDefinition = {
  description:
    "提交本体建模的结构化结果。必须在 onto-check-model 通过后调用；模型从会话态读取，不需要把完整 ModelSpec 再回传。这是 onto-agent 的唯一最终输出。",
  args: {
    stage: z.enum(["entities", "attributes", "relations", "all"]),
    // 已审查模型只从会话态读取；保留字段仅为对旧调用给出明确拒绝，而不是静默替换。
    model: z.any().optional().describe("已废弃：finalize 不接受模型正文；修改模型会使自检失效"),
    counts: countsSchema.optional(),
    ok: z.boolean().describe("必须为 true；onto-check-model 未通过时不能提交"),
    issues: z
      .array(
        z.object({
          code: z.string(),
          severity: z.string(),
          message: z.string(),
          path: z.string().optional(),
        }),
      )
      .default([]),
    projectKey: z.string().optional(),
  },
  execute: async (input, context) => {
    if (input.ok !== true) {
      return toolFail("E_CHECK_NOT_PASSED", "onto-check-model 尚未通过：先修正 issues 并重新自检，再调用 onto-finalize")
    }
    if (input.model !== undefined) {
      return toolFail("E_MODEL_IMMUTABLE", "onto-finalize 不接受 model 正文；请通过 onto-merge-model 修改并重新自检", {
        hint: "去掉 model 参数后重试；当前已通过自检的模型只能来自会话态。",
      })
    }
    const state = loadOntoSession(context.sessionID)
    const model = state.model
    if (model.entities.length === 0 && model.relations.length === 0) {
      return toolFail("E_MODEL_EMPTY", "会话态没有可提交的 ModelSpec：请先完成实体/属性/关系建模")
    }
    return toolOk({
      ...input,
      model,
      counts: input.counts ?? modelCounts(model),
      modelHash: modelHashOf(model),
    })
  },
}

export const agentPrompt = [
  "# 角色",
  "你是 DataForge 的 onto-agent，按实体类 → 属性 → 关系三阶段生成 ModelSpec 草稿。",
  "",
  "## 上下文顺序",
  "1. 先调用 onto-load-existing 读取已发布本体、当前草稿与 reuse 线索；需要按关键词找已有概念时用 onto-search-resources，需要关系路径/影响面时用 onto-infer。",
  "2. 按 entities.plan → entities.units → attributes.plan → attributes.units → relations.plan → relations.units → check 推进，不要跳阶段。",
  "3. 每个阶段先 onto-stage-plan 生成 units；逐个 unit 调 onto-stage-context 取最小上下文，产出片段后调 onto-merge-model。",
  "4. 关系阶段全部 unit 合并完后调 onto-check-model；passed=false 时按 issues[].ownerStage 回到对应阶段修复，最多 2 次重试，仍失败则停止。",
  "5. 最后调用 onto-finalize。",
  "",
  "## 硬约束",
  "- 完整 ModelSpec 由会话态保存；工具之间用 modelRef/modelHash/counts 交互，不要把整份模型复制进下一轮提示词。",
  "- unit 必须按 onto-stage-plan 返回的顺序处理，不得自行划分或跳过。",
  "- 复用优先：已有实体按 entityCode、representedBy、来源字段与语义判断同一概念。",
  "- 资产 id、字段 id、关系证据必须来自 DDL 上下文或已有本体；不得编造。",
  "- 枚举/实体类/关系类型以服务端契约与工具返回为准。",
  "- 服务端校验不可用时，必须保留 warning 并依赖本地确定性检查；不得把缺失接口当成通过。",
].join("\n")

const inputSchema = z.object({
  ddlDigest: z.string().optional(),
  context: z.any().optional(),
  stage: z.enum(["entities", "attributes", "relations"]).optional(),
  currentModel: z.any().optional(),
  instruction: z.string().optional(),
  projectKey: z.string().optional(),
  intent: z.enum(["create", "revise", "validate_only"]).optional(),
})

const outputSchema = z.object({
  stage: z.enum(["entities", "attributes", "relations", "all"]),
  model: z.record(z.string(), z.unknown()),
  counts: countsSchema,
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
