/**
 * docs-discover-context：读取发布版的业务域、表、指标、术语摘要。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { listAssets, listBusinessDomains, listBusinessTerms } from "../../shared/lib/backend"
import { publishVersionOf } from "../../shared/lib/context"

export const discoverContextTool: ToolDefinition<{ domain?: string }, Record<string, unknown>> = {
  name: "docs-discover-context",
  description:
    "读取当前发布版的业务域、表、指标与术语摘要，用于需求文档的数据现状与主题划分。只返回摘要，不返回发布版本号。",
  inputSchema: z.object({ domain: z.string().optional() }),
  outputSchema: z.any(),
  timeoutMs: 60_000,
  retry: 1,
  async execute(args, ctx) {
    const publishVersion = publishVersionOf(ctx)
    const warnings: string[] = []
    const [domains, terms, tables, metrics] = await Promise.all([
      safeList<{ code: string; name: string }>(
        async () => {
          const result = await listBusinessDomains({ publishVersion, size: 200 })
          return result.status === "ok" ? result.data.records.map((item) => ({ code: item.domainCode ?? "", name: item.name ?? "" })) : []
        },
        warnings,
        "业务域读取失败",
      ),
      safeList<{ code?: string; name?: string }>(
        async () => {
          const result = await listBusinessTerms({ publishVersion, size: 200 })
          return result.status === "ok" ? result.data.records.map((item) => ({ code: item.termCode, name: item.canonicalName })) : []
        },
        warnings,
        "术语读取失败",
      ),
      safeList<{ name: string; comment?: string; domain?: string }>(
        async () => {
          const result = await listAssets({
            entityType: "SourceEntity",
            scope: "published",
            publishVersion,
            size: 300,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            return {
              name: String(payload.table ?? payload.name ?? row.assetId),
              comment: typeof payload.comment === "string" ? payload.comment : undefined,
              domain: typeof payload.domainCode === "string" ? payload.domainCode : undefined,
            }
          })
        },
        warnings,
        "表清单读取失败",
      ),
      safeList<{ name: string; code?: string }>(
        async () => {
          const result = await listAssets({
            entityType: "Metric",
            scope: "published",
            publishVersion,
            size: 300,
            includePayload: true,
          })
          if (result.status !== "ok") return []
          return result.data.records.map((row) => {
            const payload = (row.payload?.payload ?? row.payload ?? {}) as Record<string, unknown>
            return {
              name: String(payload.name ?? payload.metricCode ?? row.assetId),
              code: typeof payload.metricCode === "string" ? payload.metricCode : undefined,
            }
          })
        },
        warnings,
        "指标读取失败",
      ),
    ])
    const selected = args.domain?.trim() || domains[0]?.code || "default"
    return {
      domain: selected,
      domains,
      tables: tables.filter((table) => !args.domain || !table.domain || table.domain === args.domain),
      metrics,
      terms,
      warnings,
    }
  },
}

async function safeList<T>(load: () => Promise<T[]>, warnings: string[], label: string): Promise<T[]> {
  try {
    return await load()
  } catch (error) {
    warnings.push(`${label}：${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}
