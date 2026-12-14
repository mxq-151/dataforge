import type { ReasoningCapabilitiesVO } from "../../core/gateway/client"
import { arrayOf, defineTool, num, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { ok, staleNotice, withMeta } from "./presenters"
import { rememberDiscoveredVersion, requestedVersion } from "./state"
import { dataToolContext } from "./tool-deps"

const REASONING_INTENTS = new Set([
  "relation-path", "impact-analysis", "metric-lineage", "join-path",
  "constraint-closure", "class-hierarchy", "value-resolution",
])

export function createReasonTools(config?: Record<string, unknown>) {
  // 能力缓存限定在插件实例内，避免测试宿主/后端切换后复用旧声明。
  let reasoningCapabilitiesPromise: Promise<ReasoningCapabilitiesVO> | undefined

  return [
    defineTool<Record<string, unknown>>({
      name: "data_reason_ontology",
      description: "在会话钉定的发布版上执行只读本体推理（Jena/GraphDB）：relation-path 关系路径（多表链路）、impact-analysis 影响面（返回指向种子的入边，即谁引用/依赖种子）、metric-lineage 指标血缘（出边）、join-path 仅用于两表直连（只走已确认主外键，explanation 含物理连接条件；seeds[0] 起点 + 1 个终点，depth=1）、constraint-closure 约束闭合、class-hierarchy 类层级、value-resolution 枚举消歧。返回 subject/predicate/object、confidence、rule、basis 和 explanation；不接受 SPARQL，不修改本体。推理边不是可直接执行的 join 或数值结论，SQL 仍须校验。",
      parameters: objSchema(
        {
          intent: { type: "string", enum: [...REASONING_INTENTS] },
          seeds: { ...arrayOf(str), description: "已发布 assetId；constraint-closure 可省略，其它意图必填；join-path 仅取 seeds[0] 起点 + 1 个终点，多表链路请改用 relation-path，数量受后端上限约束" },
          relations: { ...arrayOf(str), description: "可选关系本地名白名单，如 fromField、usesCleaning、on；空数组表示使用意图默认关系" },
          depth: { type: "integer", minimum: 1, maximum: 2, description: "1 或 2；实际上限以 capabilities.maxDepth 为准" },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          minConfidence: { type: "number", minimum: 0, maximum: 1 },
          publishVersion: { ...num, description: "兼容保留；会话钉版优先，传入其它版本不会换版" },
        },
        ["intent"],
      ),
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const pinned = requestedVersion(exec.agent, state, runtime)
        if (typeof pinned !== "number") {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_ARGS: 尚未确定本体发布版；请先调用 data_search_ontology 完成钉版，再执行推理",
          )
        }

        const intent = String(args.intent ?? "")
        if (!REASONING_INTENTS.has(intent)) {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: 不支持的推理意图 ${intent}`)
        }
        const seeds = Array.isArray(args.seeds)
          ? [...new Set(args.seeds.filter((s): s is string => typeof s === "string" && !!s.trim()).map(s => s.trim()))]
          : []
        if (intent !== "constraint-closure" && seeds.length === 0) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: seeds 不能为空（constraint-closure 除外）")
        }
        const relations = Array.isArray(args.relations)
          ? args.relations.filter((s): s is string => typeof s === "string" && !!s.trim()).map(s => s.trim())
          : []

        if (!reasoningCapabilitiesPromise) {
          reasoningCapabilitiesPromise = gateway.client.reasoningCapabilities().catch(error => {
            // 后端暂时不支持/不可达时允许后续调用重新探测，不永久缓存失败。
            reasoningCapabilitiesPromise = undefined
            throw error
          })
        }
        let capabilities = await reasoningCapabilitiesPromise
        if (!capabilities.intents.includes(intent)) {
          // 后端可能已升级并新增意图：缓存不含所请求意图时重新探测一次，避免用陈旧声明误判为不支持。
          reasoningCapabilitiesPromise = gateway.client.reasoningCapabilities().catch(error => {
            reasoningCapabilitiesPromise = undefined
            throw error
          })
          capabilities = await reasoningCapabilitiesPromise
        }
        if (!capabilities.intents.includes(intent)) {
          return ok({
            supported: false,
            capabilities,
            intent,
            publishVersion: pinned,
            message: `当前推理引擎不支持意图 ${intent}；请使用 data_search_ontology 返回的资产证据，不要声称已完成本体推理`,
          })
        }

        const requestedDepth = Number(args.depth ?? 1)
        const maxDepth = Math.max(1, Math.min(2, capabilities.maxDepth || 1))
        const depth = Math.max(1, Math.min(Number.isFinite(requestedDepth) ? Math.trunc(requestedDepth) : 1, maxDepth))
        const requestedLimit = Number(args.limit ?? 50)
        const maxLimit = Math.max(1, capabilities.maxLimit || 200)
        const limit = Math.max(1, Math.min(Number.isFinite(requestedLimit) ? Math.trunc(requestedLimit) : 50, maxLimit))
        const parsedConfidence = Number(args.minConfidence)
        const minConfidence = args.minConfidence === undefined || !Number.isFinite(parsedConfidence)
          ? undefined
          : Math.max(0, Math.min(1, parsedConfidence))

        const envelope = await gateway.client.inferReasoning({
          publishVersion: pinned,
          intent,
          seeds,
          relations,
          depth,
          limit,
          ...(minConfidence !== undefined ? { minConfidence } : {}),
        })
        const meta = envelope.meta
        const data = envelope.data
        const version = rememberDiscoveredVersion(exec.agent, state, runtime, meta?.publishVersion ?? pinned)
        const inferences = data?.inferences ?? []
        return ok(withMeta({
          ok: true,
          supported: true,
          intent,
          engine: capabilities.engine,
          reasoner: capabilities.reasoner,
          profile: capabilities.profile,
          depth,
          limit,
          seeds,
          relations,
          inferences,
          inferenceCount: inferences.length,
          truncated: data?.truncated ?? false,
          unsupported: data?.unsupported ?? [],
          unknownSeeds: data?.unknownSeeds ?? [],
          scannedTriples: data?.scannedTriples ?? 0,
          evidenceNotice: "推理边来自发布图；basis 是证据路径。它不替代字段注释、SQL 校验和实际执行结果，也不证明 join 基数或指标数值口径。",
          ...(inferences.length === 0 ? { emptyNotice: "未推出关系；unknownSeeds/unsupported 仅表示种子或关系无法使用，不能据此断言业务上不存在关系" } : {}),
          ...(data?.unknownSeeds?.length ? { nextAction: "部分种子不在该发布版图谱中；请改用 data_search_ontology 返回的完整 assetId，不要猜测实体" } : {}),
          ...(meta?.stale ? { versionNotice: staleNotice(meta, version), stale: true } : {}),
        }, meta, version))
      },
    }),
  ]
}
