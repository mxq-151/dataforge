/**
 * 只读图查询（SELECT / ASK）：用于跨实体一致性自查。
 * 该接口不可用时如实返回 not_implemented/unavailable，不做本地伪查询。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryGraph } from "../../shared/lib/ontology"

const def = tool({
  description:
    "只读 SPARQL 查询（仅 SELECT / ASK），用于核对指标-字段-表等引用闭合。不可用时如实报错，不做本地伪查询。",
  args: {
    query: z.string().min(1).describe("SPARQL SELECT 或 ASK 语句"),
    limit: z.number().int().positive().max(2000).optional().describe("行数上限（后端同样有限制）"),
  },
  async execute(args) {
    try {
      const result = await queryGraph({ query: args.query, limit: args.limit })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { status: result.status, retryable: result.retryable })
      }
      return toolOk({
        kind: result.data.kind,
        columns: result.data.columns,
        rows: result.data.rows,
        booleanValue: result.data.booleanValue ?? null,
        truncated: result.data.truncated,
        meta: result.meta ?? null,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "onto-graph-check", def)
