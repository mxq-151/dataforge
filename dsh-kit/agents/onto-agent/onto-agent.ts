/**
 * onto-agent：本体建模智能体。
 */
import { z } from "zod"
import type { AgentDefinition, ToolDefinition } from "../types"
import type { LegacyToolDefinition } from "../../shared/legacy-tool"
import { toolFail, toolOk } from "../../shared/lib/http"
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
  maxResultBytes: Number.MAX_SAFE_INTEGER,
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
    }, {
      // 完整 ModelSpec 是宿主落库的权威产物，不能按普通工具 8KB 预算裁剪。
      maxResultBytes: Number.MAX_SAFE_INTEGER,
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
  "## 建模方法（字段结构以工具 schema 为准）",
  "- 不在提示词里复述 ModelSpec 字段：调用 onto-merge-model 时按工具输入 JSON Schema 构造 fragment；每个 unit 只提交增量，属性嵌套在对应实体内。",
  "- entityKind/entityNature/derivationKind/role/cardinality 的允许值，以每次 onto-stage-context 返回的 contract 为准；服务端缺组时会明确标注本地兜底，不要使用契约外枚举。",
  "- 实体分类看业务粒度与事实性质，而不是表名：独立存在、被过程反复引用的事物可归为 master；过程、事件及其明细可归为 event；取值集合/码表归为 reference；仅用于连接两个实体的中介事实归为 relationship。没有把握时保留更中性的判断并写入 openQuestions。",
  "- 物理实体用 representedBy 绑定真实表；枚举、身份归并、地理/时间/汇总等派生概念用 derivationSources 指向来源，不复制承载表或来源实体的全部属性。角色/父类用 entityNature 与 subClassOf 表达，不改写已有物理实体的性质。",
  "- 业务域优先复用 existingDomains、table.businessDomains 与已合并模型；按真实共享语义归并，不按单表拆域，也不凭空创建近义域。",
  "- 关系阶段按 contract.relationExtraction 与 contract.relationTypes 逐项判断引用、组成、参与、分类、层级、过程和派生关系：外键约束提供引用证据；其余关系依据表/字段注释、业务主键与已有本体，写清 derivationNote，不编造 evidence；subClassOf 表达概念层级，inverseOf 表达互反关系。",
  "- COVERAGE_* warning 表示存在未抽象的候选证据，不是必须照单全收的结论：认可就回对应阶段补齐；确认只是普通描述列、重复语义或证据不足时，在 openQuestions 记录原因后再 finalize。自检通过后仍可只提交 fragment.openQuestions，其他模型字段已锁定。",
  "",
  "## 硬约束",
  "- 完整 ModelSpec 由会话态保存；工具之间用 modelRef/modelHash/counts 交互，不要把整份模型复制进下一轮提示词。",
  "- unit 必须按 onto-stage-plan 返回的顺序处理，不得自行划分或跳过。",
  "- 复用优先：已有实体按 entityCode、representedBy、来源字段与语义判断同一概念。",
  "- 资产 id、字段 id、关系证据必须来自 DDL 上下文或已有本体；不得编造。",
  "- 受控枚举与关系类型以服务端 schema release 和工具返回的 contract 为准；本地 schema 仅在服务端缺组时兜底。",
  "- 服务端校验不可用时，必须保留 warning 并依赖本地确定性检查；不得把缺失接口当成通过。",
].join("\n")

export const ontoAgent: AgentDefinition = {
  id: "onto-agent",
  name: "本体建模",
  description: "按实体类 → 属性 → 关系三阶段生成 ModelSpec 草稿；工具调用与合并确定性执行。",
  tools,
  systemPrompt: () => agentPrompt,
}
