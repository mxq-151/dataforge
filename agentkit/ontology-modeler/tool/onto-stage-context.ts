/**
 * onto-stage-context：取某一阶段某一 unit 的最小上下文。
 *
 * - entities：表名/表注释/表类型/业务域，没有字段与约束；
 * - attributes：本 unit 实体的承载表字段（字段资产 id/类型/注释/主键/可空），没有约束；
 * - relations：实体索引 + 本 unit 表的外键约束 + 表目录，没有字段明细。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { resolveDdlContext } from "../lib/context-source"
import { buildStageContext } from "../lib/stage-context"

const unitSchema = z.object({
  index: z.number().int().positive(),
  stage: z.enum(["entities", "attributes", "relations"]),
  title: z.string(),
  tableAssetIds: z.array(z.string()),
  entityCodes: z.array(z.string()).optional(),
})

const def = tool({
  description:
    "取某一阶段某一 unit 的建模上下文。stage=entities 只返回表级信息（表名/注释/类型/业务域），不含字段；stage=attributes 只返回本 unit 实体的承载表字段，不含约束；stage=relations 只返回实体索引、本 unit 表的外键约束与表目录，不含字段明细。生成该 unit 的 ModelSpec 片段前必须先调用；用 onto-stage-plan 返回的 units 作为 units 参数。unitIndex 从 1 开始。",
  args: {
    ddlDigest: z.string().optional().describe("建模会话的 DDL 指纹"),
    context: z.any().optional().describe("显式 DdlContext（离线/单测用）"),
    stage: z.enum(["entities", "attributes", "relations"]).describe("建模阶段"),
    unitIndex: z.number().int().positive().describe("阶段内 unit 序号，从 1 开始，对应 onto-stage-plan 返回的 units[].index"),
    units: z.array(unitSchema).optional().describe("onto-stage-plan 返回的 unit 列表；缺省时按默认规则现算"),
    currentModel: z.any().optional().describe("截至上一阶段的完整 ModelSpec"),
    instruction: z.string().optional().describe("用户在对话框补充的建模目标/约束"),
  },
  async execute(args) {
    try {
      const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
      const bundle = buildStageContext({
        context,
        stage: args.stage,
        unitIndex: args.unitIndex,
        units: args.units as never,
        currentModel: (args.currentModel ?? null) as never,
        instruction: args.instruction,
      })
      return toolOk(bundle as unknown as Record<string, unknown>, { maxBytes: 512 * 1024 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes("unitIndex 越界")) {
        return toolFail("E_UNIT_INDEX", message)
      }
      return toolError(error)
    }
  },
})

export default def
