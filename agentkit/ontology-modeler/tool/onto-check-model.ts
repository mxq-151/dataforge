/**
 * onto-check-model：Agent 输出前的确定性自检（编造资产 id、关系断头、语义重复等）。
 * 只做建模侧检查，不替代后端 V1–V9 校验。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { toolError, toolFail, toolResult } from "../../shared/lib/http"
import { resolveDdlContext } from "../lib/context-source"
import { checkModelSpec } from "../lib/validate"

const def = tool({
  description:
    "检查 ModelSpec 是否可提交：承载表/字段/证据表资产 id 是否来自 DdlContext、关系两端是否存在、是否有语义重复关系、承载表是否重复。同时给出 COVERAGE_* 覆盖警告（枚举列、时间列、地理列、身份归并、角色层级、派生关系、反向属性），提示有证据但未产出的推导点。传 ddlDigest（推荐，工具按需加载上下文）或显式 context。返回 ok、issues（severity=error|warning，path 可定位）与计数。输出最终结果前必须调用，修正 error 并逐条处理 COVERAGE_* 警告。",
  args: {
    ddlDigest: z.string().optional().describe("建模会话的 DDL 指纹；工具按需加载 DdlContext"),
    context: z.any().optional().describe("显式 DdlContext（离线/单测用）"),
    model: z.any().describe("待检查的完整 ModelSpec"),
    tableAssetIds: z
      .array(z.string())
      .optional()
      .describe("只对这些表做覆盖诊断（通常是最近阶段的表）；缺省检查上下文全部表"),
  },
  async execute(args) {
    try {
      if (!args.model || typeof args.model !== "object" || Array.isArray(args.model)) {
        return toolFail("E_MODEL_INVALID", "model 必须是 ModelSpec JSON 对象")
      }
      const context = await resolveDdlContext({ context: args.context, ddlDigest: args.ddlDigest })
      const result = checkModelSpec(context, args.model as never, {
        tableAssetIds: args.tableAssetIds,
      })
      return toolResult(
        {
          ok: result.ok,
          issues: result.issues,
          summary: result.summary,
        },
        { maxBytes: 256 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default def
