/** S1：在本体发布版内做关键词检索（离线，不访问后端）。 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { loadFromRun } from "../lib/access"
import { search } from "../lib/index"
import { getRun } from "../lib/state"

const def = tool({
  description:
    "S1：按关键词/类型/域检索本体实体（指标、维度、来源表、交付对象、分析场景、目标等）。离线检索发布版实体，不访问后端。",
  args: {
    runId: z.string().min(1).describe("ana-dataset 返回的 runId"),
    query: z.string().optional().describe("关键词（空格分词）；不传则列出核心实体"),
    types: z.array(z.string()).optional().describe("限定实体类型，如 Metric / Dimension / SourceEntity"),
    domainCode: z.string().optional().describe("限定主题域"),
    limit: z.number().int().min(1).max(100).optional().describe("返回条数，默认 20"),
  },
  async execute(args, context) {
    try {
      const run = getRun(context.directory, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      const loaded = await loadFromRun(run)
      if (!loaded.ok) return loaded.failure
      const result = search(loaded.dataset, {
        query: args.query,
        types: args.types,
        domainCode: args.domainCode,
        limit: args.limit,
      })
      return toolOk({
        runId: run.runId,
        total: result.total,
        truncated: result.truncated,
        entries: result.entries,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("data-analysis", "ana-search", def)
