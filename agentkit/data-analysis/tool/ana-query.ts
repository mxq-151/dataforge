/** 只读图查询：用 SPARQL SELECT/ASK 在本体图上做关系核对（不是数据查询）。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryGraph } from "../../shared/lib/ontology"
import { getRun } from "../lib/state"

const def = tool({
  description:
    "只读 SPARQL（仅 SELECT/ASK）查询本体图，用于核对指标/维度/来源表之间的关系。不是数据查询，也不写本体。",
  args: {
    query: z.string().min(1).describe("SPARQL SELECT 或 ASK"),
    projectKey: z.string().optional().describe("项目 key；给了 runId 时可省略"),
    runId: z.string().optional().describe("沿用 run 的 projectKey"),
    limit: z.number().int().min(1).max(1000).optional().describe("结果行数上限"),
  },
  async execute(args, context) {
    try {
      const projectKey = args.projectKey ?? (args.runId ? getRun(context.directory, args.runId)?.projectKey : undefined)
      if (!projectKey) return toolFail("E_INVALID_REQUEST", "缺少 projectKey（或 runId）")
      const result = await queryGraph({ projectKey, query: args.query, limit: args.limit })
      if (result.status !== "ok") {
        return toolFail(result.code, result.message, { retryable: result.retryable })
      }
      return toolOk({ projectKey, data: result.data })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-query", def)
