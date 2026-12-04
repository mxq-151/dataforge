/**
 * 只读图查询（SELECT / ASK）：用于跨实体一致性自查。
 * 该接口不可用时如实返回 not_implemented/unavailable，不做本地伪查询。
 */
import { tool } from "../../shared/lib/opencode"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { queryGraph } from "../../shared/lib/ontology"
import { readRun } from "../lib/run"
import { sanitizeVersionText } from "../lib/version"

const def = tool({
  description:
    "只读 SPARQL 查询（仅 SELECT / ASK），用于核对指标-字段-表等引用闭合。传 runId 时在图投影上按该 run 固定的发布版查询；不可用时如实报错，不做本地伪查询。",
  args: {
    query: z.string().min(1).describe("SPARQL SELECT 或 ASK 语句"),
    runId: z.string().min(1).optional().describe("本 run 的 runId（强烈建议传：图查询按该 run 固定的发布版执行）"),
    limit: z.number().int().positive().max(2000).optional().describe("行数上限（后端同样有限制）"),
  },
  async execute(args, context) {
    try {
      let publishVersion: number | undefined
      if (args.runId) {
        const state = readRun(context.directory, args.runId)
        if (!state) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
        publishVersion = typeof state.model.publishVersion === "number" ? state.model.publishVersion : undefined
        if (publishVersion === undefined) {
          return toolFail(
            "E_PINNED_VERSION_EXPIRED",
            "该 run 没有记录固定的发布版，无法按同一批数据资源做图校验。请新建一次运行重新装载。",
          )
        }
      }
      const result = await queryGraph({ query: args.query, limit: args.limit, publishVersion })
      if (result.status !== "ok") {
        // 410：该版本的图投影已被保留策略淘汰（资产清单仍可读，仅图能力不可用）。
        const message =
          result.code === "E_PUBLISH_VERSION_GRAPH_EVICTED"
            ? "本次运行固定的发布版图投影已被服务端保留策略淘汰，图校验不可用；文档数据仍按固定发布版的资产清单读取。"
            : sanitizeVersionText(result.message)
        return toolFail(result.code, message, { status: result.status, retryable: result.retryable })
      }
      return toolOk({
        kind: result.data.kind,
        columns: result.data.columns,
        rows: result.data.rows,
        booleanValue: result.data.booleanValue ?? null,
        truncated: result.data.truncated,
        // meta 里带 publishVersion/currentPublishVersion，不能原样上行。
        meta: result.meta
          ? { elapsedMs: result.meta.elapsedMs ?? null, degraded: result.meta.degraded ?? null }
          : null,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("req-doc", "onto-graph-check", def)
