/**
 * onto-stage-plan：规划某一建模阶段的 unit（实体类 → 属性 → 关系）。
 *
 * 不再按业务域分批：实体阶段只按表级清单分组，属性阶段按实体分组，
 * 关系阶段按外键连通分量分组；工具只返回 unit 元数据，不返回表字段。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { toolError, toolOk } from "../../shared/lib/http"
import { resolveDdlContext } from "../lib/context-source"
import { MODELING_STAGES, STAGE_LABELS, planStage, type ModelingStage } from "../lib/stages"

const stageSchema = z.enum(["entities", "attributes", "relations"])

const def = tool({
  description:
    "规划某一建模阶段的 unit。stage=entities：按表级清单分组（不需要字段）；stage=attributes：按实体分组，每个 unit 只关联这些实体的承载表（需要 currentModel）；stage=relations：按外键连通分量分组，每个 unit 只包含该链路的表（需要 currentModel）。输入 ddlDigest（或显式 context）与 currentModel，返回有序 units（index 从 1 开始，含 tableAssetIds/entityCodes）。不要自行划分 unit，一律以本工具返回为准。",
  args: {
    ddlDigest: z.string().optional().describe("建模会话的 DDL 指纹；工具按需从后端加载 DdlContext"),
    context: z.any().optional().describe("显式 DdlContext（离线/单测用）；正常建模只传 ddlDigest"),
    stage: stageSchema.describe("建模阶段：entities=实体类；attributes=属性；relations=关系"),
    currentModel: z.any().optional().describe("截至上一阶段的完整 ModelSpec；属性/关系阶段必填"),
    maxTablesPerUnit: z.number().int().positive().max(500).optional().describe("实体阶段单 unit 表数上限，默认 200"),
    maxEntitiesPerUnit: z.number().int().positive().max(50).optional().describe("属性阶段单 unit 实体数上限，默认 8"),
    maxRelationTablesPerUnit: z.number().int().positive().max(50).optional().describe("关系阶段单 unit 表数上限，默认 10"),
  },
  async execute(args) {
    try {
      const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
      const stage = args.stage as ModelingStage
      const units = planStage(context, stage, (args.currentModel ?? null) as never, {
        maxTablesPerUnit: args.maxTablesPerUnit,
        maxEntitiesPerUnit: args.maxEntitiesPerUnit,
        maxRelationTablesPerUnit: args.maxRelationTablesPerUnit,
      })
      const emptyNote =
        units.length === 0
          ? stage === "entities"
            ? "上下文中没有表。"
            : stage === "attributes"
              ? "当前模型没有实体；请先完成实体类阶段。"
              : "上下文中没有外键链路，关系阶段将不产出关系。"
          : undefined
      return toolOk(
        {
          stage,
          stageLabel: STAGE_LABELS[stage],
          stages: MODELING_STAGES.map((item) => ({ stage: item, label: STAGE_LABELS[item] })),
          units,
          counts: {
            units: units.length,
            tables: (context.tables ?? []).length,
            entities: ((args.currentModel as { entities?: unknown[] } | null | undefined)?.entities ?? []).length,
          },
          ...(emptyNote ? { note: emptyNote } : {}),
        },
        { maxBytes: 128 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default def
