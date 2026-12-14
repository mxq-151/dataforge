import { arrayOf, defineTool, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { compileGraphTemplate, GRAPH_TEMPLATE_NAMES } from "./graph-templates"
import { ok, staleNotice, withMeta } from "./presenters"
import { rememberDiscoveredVersion, requestedVersion } from "./state"
import { dataToolContext } from "./tool-deps"

export function createGraphTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_query_graph",
      description: "受控只读 SPARQL 图查询（仅审核模板，不接受任意 query）：join-edges-between 精确核查两实体间已发布业务关系；source-existence-check 按关键词和实体类型核查当前发布版是否存在某类来源；reverse-dependency-count 按来源类型统计指向 seeds 的反向依赖。用于 reasoning 空结果、unknownSeeds、组合过滤或存在性核查；结果只是图证据，不是 Hive 业务数据，也不能替代资产 payload 和 SQL 执行。",
      parameters: objSchema(
        {
          template: { type: "string", enum: [...GRAPH_TEMPLATE_NAMES] },
          seeds: { ...arrayOf(str), description: "join-edges-between 必须恰好 [起点, 终点]；reverse-dependency-count 为被引用的目标 assetId 列表" },
          keywords: { ...arrayOf(str), description: "source-existence-check 的名称/编码/ID 关键词，最多 10 个；优先中文词或完整英文语义词，rma 等短缩写易误命中" },
          entityTypes: { ...arrayOf(str), description: "source-existence-check 可选类型过滤，如 SourceEntity/SourceField/Metric/CleaningRule/QualityRule" },
          relations: { ...arrayOf(str), description: "reverse-dependency-count 可选关系名，如 fromField/usesCleaning/on" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
        },
        ["template"],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，再执行图查询")
        }
        const template = String(args.template ?? "")
        if (!GRAPH_TEMPLATE_NAMES.includes(template as typeof GRAPH_TEMPLATE_NAMES[number])) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: 不支持的图查询模板 ${template}`)
        }
        let compiled: ReturnType<typeof compileGraphTemplate>
        try {
          compiled = compileGraphTemplate({
            template: template as Parameters<typeof compileGraphTemplate>[0]["template"],
            seeds: Array.isArray(args.seeds) ? args.seeds.filter((s): s is string => typeof s === "string") : [],
            keywords: Array.isArray(args.keywords) ? args.keywords.filter((s): s is string => typeof s === "string") : [],
            entityTypes: Array.isArray(args.entityTypes) ? args.entityTypes.filter((s): s is string => typeof s === "string") : [],
            relations: Array.isArray(args.relations) ? args.relations.filter((s): s is string => typeof s === "string") : [],
            limit: typeof args.limit === "number" ? args.limit : 50,
          })
        } catch (error) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${error instanceof Error ? error.message : String(error)}`)
        }
        const requestedTimeout = Number(args.timeoutMs ?? 15000)
        const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(1000, Math.min(60000, Math.trunc(requestedTimeout))) : 15000
        const envelope = await gateway.client.sparqlSafeEnvelope({
          query: compiled.query,
          publishVersion: pinned,
          limit: Math.max(1, Math.min(200, Math.trunc(Number(args.limit ?? 50) || 50))),
          timeoutMs,
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? pinned)
        return ok(withMeta({
          ok: true,
          template,
          description: compiled.description,
          kind: data.kind,
          columns: data.columns ?? [],
          rows: data.rows ?? [],
          booleanValue: data.booleanValue ?? null,
          truncated: data.truncated ?? false,
          rowCount: data.rows?.length ?? 0,
          queryHash: `df-template:${template}`,
          evidenceNotice: "这是发布图的只读查询结果，不是 Hive 数值；空结果只表示当前发布版未匹配，不能单独证明业务世界绝对不存在。物理 join 列、指标口径与清洗规则仍需读取资产 payload。",
          ...(data.rows?.length === 0 ? { emptyNotice: "未匹配到图事实；请检查 assetId/类型/关键词，必要时回到 data_search_ontology，不要把空结果直接解释为业务上不存在" } : {}),
          ...(meta?.stale ? { versionNotice: staleNotice(meta, version), stale: true } : {}),
        }, meta, version))
      },
    }),
  ]
}
