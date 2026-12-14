import { defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { sessionContextForAgent } from "../../sdk/session-context"
import { assetSummary, messageOf, ok, semanticCoverageOf, semanticHintOf, staleNotice, withMeta } from "./presenters"
import { rememberDiscoveredVersion, requestedVersion } from "./state"
import { dataToolContext } from "./tool-deps"

export function createSearchTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_search_ontology",
      description: "检索已发布本体（表/字段/指标/关系）。首次返回的 publishVersion 会被钉定为会话版本；详情按 assetId 走 /assets/published 展开。返回命中摘要 + publishVersion + stale。",
      parameters: objSchema(
        {
          query: str,
          entityType: str,
          limit: num,
          publishVersion: num,
        },
        ["query"],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        // 数据源范围是钉版预检（S0）的一部分：检索不强制要求已选数据源，
        // 有则带回（卡片展示「钉的是哪一版 + 哪个数据源」），没有就不写，不假设。
        const datasourceName = sessionContextForAgent(exec.agent)?.datasource?.name
        const pinned = requestedVersion(exec.agent, state, runtime, typeof args.publishVersion === "number" ? args.publishVersion : undefined)
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(Math.trunc(args.limit), 20) : 10
        const envelope = await gateway.client.searchResources({
          query: String(args.query ?? ""),
          limit,
          ...(typeof args.entityType === "string" && args.entityType ? { entityType: args.entityType } : {}),
          ...(pinned !== undefined ? { publishVersion: pinned } : {}),
        })
        const meta = envelope.meta
        const version = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? envelope.data?.publishVersion, pinned)
        const hits = envelope.data?.hits ?? []
        const warnings: Array<{ code: string; message: string }> = [...(meta?.warnings ?? [])]
        let assets: ReturnType<typeof assetSummary>[] = []
        const assetIds = hits.slice(0, 20).map((hit) => hit.assetId).filter(Boolean)
        if (assetIds.length > 0) {
          try {
            const published = await gateway.client.publishedByIds(assetIds, typeof version === "number" ? version : pinned)
            assets = published.list.map((entity) => assetSummary(entity as unknown as Record<string, unknown>))
          } catch (error) {
            warnings.push({ code: "W_ASSET_EXPAND_FAILED", message: `展开命中资产失败：${messageOf(error)}` })
          }
        }
        const notice = staleNotice(meta, version)
        const semanticCoverage = semanticCoverageOf(hits, assets as Array<{ entityType?: unknown }>)
        const semanticHint = semanticHintOf(semanticCoverage)
        return ok(
          withMeta(
            {
              query: envelope.data?.query ?? args.query,
              hits,
              assets,
              total: envelope.data?.total ?? hits.length,
              relaxed: envelope.data?.relaxed === true,
              semanticCoverage,
              ...(datasourceName ? { datasource: datasourceName } : {}),
              warnings,
              ...(semanticHint ? { semanticHint } : {}),
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            meta,
            version,
          ),
        )
      },
    }),
  ]
}
