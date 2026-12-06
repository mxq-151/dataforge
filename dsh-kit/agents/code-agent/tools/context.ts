/**
 * code-context：按业务域读取发布版的表与字段摘要。
 *
 * 同时把表名并入 run 级表白名单（code-plan / code-check 共享）——
 * 白名单 = 发布版资产 ∪ 文档设计表（ctx.input.expectedTables 已交接时标记严格）。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets } from "../../../shared/lib/backend"
import { publishVersionOf } from "../../../shared/lib/context"
import { mergeWhitelist, stringArrayFrom } from "../lib/whitelist"

export const contextTool: ToolDefinition<{ domain: string }, Record<string, unknown>> = {
  name: "code-context",
  description: "按业务域读取发布版的表与字段摘要，作为编码上下文；表名并入白名单供 code-plan/code-check 校验。不返回发布版本号。",
  inputSchema: z.object({ domain: z.string().min(1) }),
  outputSchema: z.any(),
  // 全量表白名单/字段摘要可能超过 8KB，避免被通用收窄裁掉。
  maxResultBytes: 256 * 1024,
  maxResultChars: 96_000,
  timeoutMs: 60_000,
  async execute(args, ctx) {
    const publishVersion = publishVersionOf(ctx)
    const result = await listAssets({
      entityType: "SourceEntity",
      scope: "published",
      publishVersion,
      all: true,
      includePayload: true,
    })
    if (result.status !== "ok") {
      return { tables: [], warnings: [`表清单读取失败：${result.message}`] }
    }
    const expectedTables = stringArrayFrom(ctx.input, "expectedTables")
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
    // 白名单：资产表 ∪ 文档设计表；expectedTables 已交接时标记严格（越界判 error）。
    mergeWhitelist(ctx.sessionId, tables.map((table) => table.name), expectedTables.length > 0)
    mergeWhitelist(ctx.sessionId, expectedTables, expectedTables.length > 0)
    return { tables, warnings: [] }
  },
}
