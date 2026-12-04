/**
 * onto-agent 的四个建模工具（直接调用 ontology-modeler 的确定性 lib）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { resolveDdlContext } from "../../../ontology-modeler/lib/context-source"
import { MODELING_STAGES, STAGE_LABELS, planStage, type ModelingStage } from "../../../ontology-modeler/lib/stages"
import { buildStageContext } from "../../../ontology-modeler/lib/stage-context"
import { mergeModelSpec } from "../../../ontology-modeler/lib/merge"
import { checkModelSpec } from "../../../ontology-modeler/lib/validate"
import { emptyModelSpec, normalizeModelSpec, type ModelSpec } from "../../../ontology-modeler/lib/model-spec"

const stageSchema = z.enum(["entities", "attributes", "relations"])

const ddlSource = {
  ddlDigest: z.string().optional().describe("建模会话的 DDL 指纹；工具按需从后端加载 DdlContext"),
  context: z.any().optional().describe("显式 DdlContext（离线/单测用）；正常建模只传 ddlDigest"),
}

export const stagePlanTool: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-stage-plan",
  description:
    "规划某一建模阶段的 unit。entities 按表级清单分组；attributes 按实体分组；relations 按外键连通分量分组。返回有序 units（index 从 1 开始），不要自行划分。",
  inputSchema: z.object({
    ...ddlSource,
    stage: stageSchema,
    currentModel: z.any().optional(),
    maxTablesPerUnit: z.number().int().positive().max(500).optional(),
    maxEntitiesPerUnit: z.number().int().positive().max(50).optional(),
    maxRelationTablesPerUnit: z.number().int().positive().max(50).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args) {
    const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
    const stage = args.stage as ModelingStage
    const units = planStage(context, stage, (args.currentModel ?? null) as ModelSpec | null, {
      maxTablesPerUnit: args.maxTablesPerUnit,
      maxEntitiesPerUnit: args.maxEntitiesPerUnit,
      maxRelationTablesPerUnit: args.maxRelationTablesPerUnit,
    })
    const note =
      units.length === 0
        ? stage === "entities"
          ? "上下文中没有表。"
          : stage === "attributes"
            ? "当前模型没有实体；请先完成实体类阶段。"
            : "上下文中没有外键链路，关系阶段将不产出关系。"
        : undefined
    return {
      stage,
      stageLabel: STAGE_LABELS[stage],
      stages: MODELING_STAGES.map((item) => ({ stage: item, label: STAGE_LABELS[item] })),
      units,
      counts: {
        units: units.length,
        tables: (context.tables ?? []).length,
        entities: ((args.currentModel as { entities?: unknown[] } | null | undefined)?.entities ?? []).length,
      },
      ...(note ? { note } : {}),
    }
  },
}

export const stageContextTool: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-stage-context",
  description:
    "取某一阶段某一 unit 的最小上下文。entities 只返回表级信息；attributes 只返回实体承载表字段；relations 只返回实体索引、外键约束与表目录。生成片段前必须先调用。",
  inputSchema: z.object({
    ...ddlSource,
    stage: stageSchema,
    unitIndex: z.number().int().positive(),
    units: z
      .array(
        z.object({
          index: z.number().int().positive(),
          stage: stageSchema,
          title: z.string(),
          tableAssetIds: z.array(z.string()),
          entityCodes: z.array(z.string()).optional(),
        }),
      )
      .optional(),
    currentModel: z.any().optional(),
    instruction: z.string().optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args) {
    const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
    return buildStageContext({
      context,
      stage: args.stage,
      unitIndex: args.unitIndex,
      units: args.units as never,
      currentModel: (args.currentModel ?? null) as never,
      instruction: args.instruction,
    }) as unknown as Record<string, unknown>
  },
}

export const mergeModelTool: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-merge-model",
  description:
    "把当前阶段片段并入累积模型（确定性合并，不调模型）。entities 更新实体类并保留属性；attributes 回填属性/自然键/枚举；relations 追加/覆盖关系。返回完整 ModelSpec。",
  inputSchema: z.object({
    currentModel: z.any(),
    fragment: z.any(),
    stage: stageSchema.optional(),
  }),
  outputSchema: z.any(),
  execute(args) {
    const base = normalizeModelSpec(args.currentModel ?? emptyModelSpec())
    const fragment = normalizeModelSpec(args.fragment)
    const model = mergeModelSpec(base, fragment, { stage: args.stage })
    return {
      model,
      counts: {
        domains: model.domains.length,
        entities: model.entities.length,
        relations: model.relations.length,
        terms: model.terms.length,
        openQuestions: model.openQuestions.length,
      },
    }
  },
}

export const checkModelTool: ToolDefinition<Record<string, unknown>, Record<string, unknown>> = {
  name: "onto-check-model",
  description:
    "检查 ModelSpec 是否可提交：资产 id 是否来自 DdlContext、关系两端是否存在、语义是否重复、覆盖是否齐全。必须在 finalize 前调用。",
  inputSchema: z.object({
    ...ddlSource,
    model: z.any(),
    tableAssetIds: z.array(z.string()).optional(),
  }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args) {
    const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
    const result = checkModelSpec(context, args.model as ModelSpec, { tableAssetIds: args.tableAssetIds })
    return { ok: result.ok, issues: result.issues, summary: result.summary }
  },
}
