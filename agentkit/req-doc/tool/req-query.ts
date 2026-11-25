/**
 * 只读图查询（SELECT / ASK）：用于跨实体一致性自查。
 * 该接口不可用时如实返回 not_implemented/unavailable，不做本地伪查询。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryGraph } from "../../shared/lib/ontology"
import { readRun } from "../lib/run"

const def = tool({
  description:
    "只读 SPARQL 查询（仅 SELECT / ASK），用于核对指标-字段-维度-交付对象的引用闭合。不可用时如实报错，不做本地伪查询。",
  args: {
    query: z.string().min(1).describe("SPARQL SELECT 或 ASK 语句"),
    runId: z.string().optional().describe("给定时使用该 run 的 projectKey"),
    projectKey: z.string().optional().describe("未给 runId 时必填"),
    limit: z.number().int().positive().max(2000).optional().describe("行数上限（后端同样有限制）"),
  },
  async execute(args, context) {
    try {
      let projectKey = args.projectKey?.trim()
      if (!projectKey && args.runId) {
        projectKey = readRun(context.directory, args.runId)?.projectKey
      }
      if (!projectKey) return toolFail("E_INVALID_REQUEST", "需要 projectKey 或可解析的 runId")
      const result = await queryGraph({ projectKey, query: args.query, limit: args.limit })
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

export default instrumentTool("req-doc", "req-query", def)
