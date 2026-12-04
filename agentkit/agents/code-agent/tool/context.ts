/**
 * code-context：按业务域读取发布版的表与字段摘要。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets } from "../../shared/lib/backend"
import { publishVersionOf } from "../../shared/lib/context"

export const contextTool: ToolDefinition<{ domain: string }, Record<string, unknown>> = {
  name: "code-context",
  description: "按业务域读取发布版的表与字段摘要，作为编码上下文；不返回发布版本号。",
  inputSchema: z.object({ domain: z.string().min(1) }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const publishVersion = publishVersionOf(ctx)
    const result = await listAssets({
      entityType: "SourceEntity",
      scope: "published",
      publishVersion,
      size: 300,
      includePayload: true,
    })
    if (result.status !== "ok") {
      return { tables: [], warnings: [`表清单读取失败：${result.message}`] }
    }
    const tables = result.data.records
      .map((row) => {
        const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
        return {
          name: String(payload.table ?? payload.name ?? row.assetId),
          comment: typeof payload.comment === "string" ? payload.comment : undefined,
          domain: typeof payload.domainCode === "string" ? payload.domainCode : undefined,
          columns: Array.isArray(payload.columns)
            ? (payload.columns as Array<Record<string, unknown>>).map((column) => String(column.name ?? column.column ?? ""))
            : [],
        }
      })
      .filter((table) => !table.domain || table.domain === args.domain)
      .map(({ domain: _domain, ...rest }) => rest)
    return { tables, warnings: [] }
  },
}
