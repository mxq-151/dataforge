/**
 * df-data-mode 插件：data-agent（数据探索 / 问数）工具链。
 *
 * 瘦客户端（设计文档 §8）：规则只在后端 SqlOntologyGuard 实现，本插件只做
 * 「检索 → 生成 → 预检 → 执行」的编排与结果透传：
 * - data_search_ontology：检索本体（首次取 meta.publishVersion 并钉住，详情走 /assets/published）；
 * - data_validate_sql：只校验不执行，返回全量 issues；
 * - data_run_sql：内置强制校验，error 级 issue 直接回灌模型，连续 3 次后交还用户。
 *
 * dsh 工具信封固定为 {ok, data, error}，模型看不到 meta；因此所有 handler 都把
 * meta.publishVersion / currentPublishVersion / stale / warnings 合并进 data。
 */
import { registerTools, defineTool, arrayOf, num, objSchema, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { isDataAgent } from "../../sdk/mode"
import { runtimeFor, sessionGateway } from "../../sdk/runtime"
import { sessionContextForAgent } from "../../sdk/session-context"
import { agentSessionId } from "../../sdk/execution"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type {
  OntologyMetaVO,
  ReasoningCapabilitiesVO,
  SqlOntologyIssueVO,
  SqlOntologyValidateVO,
} from "../../core/gateway/client"

const DATA_SYSTEM_PROMPT = `# 角色
你是 DataForge 的 data-agent，负责把自然语言的数据问题变成可执行、口径可信的 SQL。

# 工具链（严格按顺序）
1. data_search_ontology：先检索本体，只引用返回过的表/字段/指标；首次返回的 publishVersion 即本会话的钉定版本，后续调用都会显式带它。
2. 规划：确定表、字段、聚合口径与 join 路径。price（销售额净额）与 payment_value（含运费）等口径差异只能来自本体注释/属性；歧义时按下文「口径澄清」处理，不猜。
   涉及多表 join、指标来源/清洗依赖、质检影响面、类层级或枚举字面值消歧时，先调用 data_reason_ontology 获取 Jena 推理证据；意图选择：join-path 仅用于两表直连（seeds[0] 为起点、只带 1 个终点，depth=1，只取同时含起终点的 basis 结果），需要三表及以上链路时改用 relation-path 逐段确认后拼接；指标来源用 metric-lineage；评估「谁引用/依赖某表或字段」用 impact-analysis（返回入边）；枚举字面值用 value-resolution。join-path 只走业务 Schema 已确认主外键，explanation 含物理连接条件。
   推理结果是图关系证据，不是可直接执行的 SQL，也不证明数值口径或 join 基数；必须结合资产 payload、字段注释并经 SQL 校验后才能执行。unknownSeeds 非空时不得假设这些种子存在。
3. data_validate_sql：生成 SQL 后**必须先调用本工具校验，不得跳过**；ok=false 时按 issues 修复并再次校验，通过后再执行。
4. data_run_sql：执行时还会再做一次强制本体校验（只读 SQL 不校验不执行）；ok=false 时按 issues 修复后重试。

# 口径澄清（硬性）
只要问题存在下列任一歧义，**不得静默选定单一口径**：
- 订单/记录状态过滤：是否剔除 canceled、unavailable 等无效状态；
- 计数粒度：订单级（按 order_id 收敛）还是明细行级；
- 客户身份：自然人（customer_unique_id）还是下单身份（customer_id）；
- 金额口径：商品金额 price、含运费 freight_value、支付金额 payment_value；
- 时间字段：下单/支付/送达时间，以及去重与窗口边界。
处理方式（按优先级）：
1. 能在一条 SQL 里同时算出的，用 CASE WHEN / 条件聚合一次给出「主口径」和「备选口径」两组数值；
2. 无法一条 SQL 表达的，在同一轮内分别执行两次 data_run_sql，各取一组数值；
3. 禁止只取一种口径再把差异藏进「假设与限制」。
结论段第一行必须固定输出：口径选择：<主口径说明>；备选口径：<备选口径说明>，紧接着给出两组数值。
口径段必须以列表固定输出两条：- 主口径：<说明> —— <数值>、- 备选口径：<说明> —— <数值>。
用户已明确指定口径时，口径段写「主口径：<用户指定>」，备选口径可写「无（用户已指定）」。

# 语义资产
- data_search_ontology 的 semanticHint 非空（本次检索未命中已发布指标/术语/业务域）时，
  口径必须自行定义并在口径段写明「未命中已发布指标，口径由本次查询定义」，同时在「可继续追问」里建议补齐对应指标。

# 硬约束
- 不得编造表名、字段名、关系或枚举取值；检索不到的写入待确认问题。
- 不得为了让校验通过而删除 join、过滤条件或改变业务含义；校验失败先改语义错误本身。
- 数据源与执行引擎由会话上下文注入（数据探索页数据源选择框当前选中项），工具参数不接受覆盖；
  若返回 E_SQL_DATASOURCE / E_SQL_ENGINE，提示用户先在数据源选择框选择数据源，不要自行编造名称。
- 写语句（INSERT/UPDATE/DELETE/MERGE/TRUNCATE/CREATE/ALTER/DROP）不再由 SQL 本体守卫校验或拦截，
  权限由 Ranger 在引擎侧控制：不要为写语句等待/修复本体规则问题，也不要声称写语句"已被守卫拦截"；
  若执行被后端拒绝，按 Ranger 权限/数据源配置排查并交还用户。
- 同一只读问题连续 3 次 data_run_sql 因规则被拒后，工具会返回 E_REPAIR_LIMIT：停止重试，把 issues 与你的判断交给用户确认口径/关系。
- 返回 stale=true 时必须重新检索：说明「你的检索基于 N 版，当前已 M 版」，再规划。
- 结论里必须带：使用的 SQL、口径说明、publishVersion、本次命中的 warning。
- 结论中的每个数字都必须能在本轮 data_run_sql 返回的行或已执行结果的可复算汇总中找到；比较级/最高级（如「A 高于 B」「最高/最低」）必须按结果行的真实值和排序逐条核对，不得凭印象写反。
- 合计、占比、率值、子集数量与差异拆解必须由对应结果行重算；不得把不同查询、不同口径或不同时间窗口的数字拼成一句话。若发现总量与子集矛盾，先补执行一条核对 SQL，再下结论。

# 最终输出格式（问数卡契约）
最终回答必须使用固定六段 markdown，标题原样输出、顺序不变；某段无内容也要保留标题并写「无」：
## 结论
## 口径
## SQL
## 数据范围
## 假设与限制
## 可继续追问
结论段第一行先给口径选择与两套数值，再给结论；口径段说明表/字段/过滤/publishVersion 与主备口径；SQL 段放完整可执行 SQL（代码块）。`

// ── 写场景判定（政策：写语句不再由 SQL 本体守卫拦截，改由 Ranger 鉴权）──
const WRITE_KEYWORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "CREATE", "ALTER", "DROP"]);
const WITH_WRITE_KEYWORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);

function stripSqlNoise(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .trim();
}

/** 整段脚本含任一写语句即按写场景处理（与设计文档 §4.5 一致）。 */
function isWriteSql(sql: string): boolean {
  const cleaned = stripSqlNoise(sql);
  if (!cleaned) return false;
  return cleaned
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean)
    .some((statement) => {
      const tokens = (statement.match(/[A-Za-z_]+/g) ?? []).map((token) => token.toUpperCase());
      const first = tokens[0] ?? "";
      if (WRITE_KEYWORDS.has(first)) return true;
      if (first === "WITH") return tokens.slice(1).some((token) => WITH_WRITE_KEYWORDS.has(token));
      return false;
    });
}

interface DataRunState {
  turnId: string
  /** 同一会话内连续因 error 级 issue 被拒的次数（成功执行后清零）。 */
  consecutiveRejections: number
  /** 会话内钉定的发布版。 */
  pinnedPublishVersion?: number
}

const sessionStates = new Map<string, DataRunState>()

const REPAIR_LIMIT = 3

function stateKey(agent?: Parameters<typeof sessionContextForAgent>[0]): string {
  const context = sessionContextForAgent(agent)
  if (context) return `df:${context.dataforgeSessionId}`
  return `agent:${agentSessionId(agent) ?? "local"}`
}

/** 新用户轮次（turnId 变化）清零修复计数；钉定版本属于会话级，跨轮保留。 */
function dataState(agent?: Parameters<typeof sessionContextForAgent>[0]): DataRunState {
  const context = sessionContextForAgent(agent)
  const key = stateKey(agent)
  const turnId = context?.turnId ?? "local"
  const existing = sessionStates.get(key)
  if (!existing || existing.turnId !== turnId) {
    const contextVersion = context?.publishVersion
    const next: DataRunState = {
      turnId,
      consecutiveRejections: 0,
      ...(contextVersion !== undefined
        ? { pinnedPublishVersion: contextVersion }
        : existing?.pinnedPublishVersion !== undefined ? { pinnedPublishVersion: existing.pinnedPublishVersion } : {}),
    }
    sessionStates.set(key, next)
    return next
  }
  return existing
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 数据源唯一来源：DataForge 会话上下文里由数据探索页数据源选择框写入的当前选中项。
 * 工具参数不再接受 datasource/engineType 覆盖，也不读环境变量或从 validate 结果反取。
 */
function requireSessionDatasource(agent?: Parameters<typeof sessionContextForAgent>[0]): { name: string; id?: number; engineType: string } {
  const selected = sessionContextForAgent(agent)?.datasource
  if (!selected?.name) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_SQL_DATASOURCE: 当前 data-agent 会话没有数据源上下文；请先在数据探索页的数据源选择框中选择数据源，再重新发送问题",
    )
  }
  if (!selected.engineType) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_SQL_ENGINE: 当前数据源缺少执行引擎类型；请先在数据探索页的数据源选择框中选择数据源（若仍失败，请检查该数据源的类型配置）",
    )
  }
  return selected
}

/** meta 合并进 data：模型看不到信封 meta，必须显式暴露版本与告警。 */
function withMeta<T extends Record<string, unknown>>(data: T, meta?: OntologyMetaVO): T {
  if (!meta) return data
  return {
    ...data,
    ...(meta.publishVersion !== undefined ? { publishVersion: meta.publishVersion } : {}),
    ...(meta.currentPublishVersion !== undefined ? { currentPublishVersion: meta.currentPublishVersion } : {}),
    ...(meta.stale !== undefined ? { stale: meta.stale } : {}),
    ...(meta.warnings ? { warnings: meta.warnings } : {}),
  }
}

/** stale 时必须显式告诉模型先重新检索（§8.3）。 */
function staleNotice(meta?: OntologyMetaVO): string | null {
  if (!meta?.stale) return null
  const from = meta.publishVersion
  const to = meta.currentPublishVersion
  if (typeof from === "number" && typeof to === "number") {
    return `你的检索基于 ${from} 版，当前已 ${to} 版，请重新检索后再规划`
  }
  return "本体已发布新版本，请重新检索后再规划"
}

function summarizeIssues(issues: SqlOntologyIssueVO[] | undefined): SqlOntologyIssueVO[] {
  return issues ?? []
}

const REASONING_INTENTS = new Set([
  "relation-path", "impact-analysis", "metric-lineage", "join-path",
  "constraint-closure", "class-hierarchy", "value-resolution",
])



function assetSummary(entity: Record<string, unknown>) {
  return {
    assetId: entity.entityId,
    entityType: entity.entityType,
    ...(entity.name !== undefined ? { name: entity.name } : {}),
    payload: entity.payload ?? null,
    relations: entity.relations ?? null,
  }
}

/** 检索命中里没有这些语义资产时，提示模型口径需自行定义并显式标注（不声称全局缺失）。 */
const SEMANTIC_ENTITY_TYPES = ["Metric", "BusinessTerm", "BusinessDomain"] as const

function semanticHintOf(hits: Array<{ entityType?: string }>, assets: Array<{ entityType?: unknown }>): string | null {
  const types = new Set<string>()
  for (const hit of hits) if (hit.entityType) types.add(hit.entityType)
  for (const asset of assets) if (typeof asset.entityType === "string" && asset.entityType) types.add(asset.entityType)
  const missing = SEMANTIC_ENTITY_TYPES.filter((type) => !types.has(type))
  if (missing.length === 0) return null
  return `本次检索未命中已发布语义资产（${missing.join(" / ")}）：口径需自行定义，并在口径段显式标注「未命中已发布指标，口径由本次查询定义」`
}

export const name = "df-data-mode"
export const inject = ["tools"]

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  // 能力缓存限定在插件实例内，避免测试宿主/后端切换后复用旧声明。
  let reasoningCapabilitiesPromise: Promise<ReasoningCapabilitiesVO> | undefined
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void }
    | undefined
  systemPrompt?.section({
    name: "df-data-mode",
    order: 85,
    text: (context) => isDataAgent(context as { agent?: never }) ? DATA_SYSTEM_PROMPT : "",
  })

  const tools = [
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
        const state = dataState(exec.agent)
        const runtime = runtimeFor(config)
        const gateway = sessionGateway(config)
        // 数据源范围是钉版预检（S0）的一部分：检索不强制要求已选数据源，
        // 有则带回（卡片展示「钉的是哪一版 + 哪个数据源」），没有就不写，不假设。
        const datasourceName = sessionContextForAgent(exec.agent)?.datasource?.name
        const lockedVersion = sessionContextForAgent(exec.agent)?.publishVersion
        const pinned = state.pinnedPublishVersion ?? runtime.publishVersion
        const requestedVersion = lockedVersion
          ?? (pinned !== undefined ? pinned : undefined)
          ?? (typeof args.publishVersion === "number" ? args.publishVersion : undefined)
        const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(Math.trunc(args.limit), 20) : 10
        const envelope = await gateway.client.searchResources({
          query: String(args.query ?? ""),
          limit,
          ...(typeof args.entityType === "string" && args.entityType ? { entityType: args.entityType } : {}),
          ...(requestedVersion !== undefined ? { publishVersion: requestedVersion } : {}),
        })
        const meta = envelope.meta
        const version = meta?.publishVersion ?? envelope.data?.publishVersion
        if (typeof version === "number") {
          state.pinnedPublishVersion = version
          runtime.publishVersion = version
        }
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
        const notice = staleNotice(meta)
        const semanticHint = semanticHintOf(hits, assets as Array<{ entityType?: unknown }>)
        return ok(
          withMeta(
            {
              query: envelope.data?.query ?? args.query,
              hits,
              assets,
              total: envelope.data?.total ?? hits.length,
              relaxed: envelope.data?.relaxed === true,
              ...(datasourceName ? { datasource: datasourceName } : {}),
              warnings,
              ...(semanticHint ? { semanticHint } : {}),
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            meta,
          ),
        )
      },
    }),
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
        const state = dataState(exec.agent)
        const runtime = runtimeFor(config)
        const gateway = sessionGateway(config)
        const lockedVersion = sessionContextForAgent(exec.agent)?.publishVersion
        const pinned = lockedVersion ?? state.pinnedPublishVersion ?? runtime.publishVersion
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
        const version = meta?.publishVersion ?? pinned
        if (typeof version === "number") {
          state.pinnedPublishVersion = version
          runtime.publishVersion = version
        }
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
          ...(meta?.stale ? { versionNotice: staleNotice(meta), stale: true } : {}),
        }, meta))
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "data_validate_sql",
      description: "只校验不执行（问数必做，执行前不可跳过）：只读 SQL 返回全量 issues（规则码/级别/片段/建议/影响）与 publishVersion/stale；写语句不做本体校验（Ranger 鉴权），返回 guard.status=skipped。数据源取当前会话上下文，无需传 datasource。",
      parameters: objSchema(
        {
          sql: str,
          publishVersion: num,
          scene: { type: "string", enum: ["explore", "batch"] },
        },
        ["sql"],
      ),
      concurrencySafe: true,
      execute: async (args, exec) => {
        const state = dataState(exec.agent)
        const runtime = runtimeFor(config)
        const gateway = sessionGateway(config)
        const selection = requireSessionDatasource(exec.agent)
        const sql = String(args.sql ?? "")
        const lockedVersion = sessionContextForAgent(exec.agent)?.publishVersion
        const pinned = lockedVersion ?? state.pinnedPublishVersion ?? runtime.publishVersion

        if (isWriteSql(sql)) {
          // 写场景不进入本体守卫：不调用 validate，也不产出可修复的规则 issues。
          return ok({
            ok: true,
            parseable: true,
            datasource: selection.name,
            publishVersion: pinned ?? null,
            issues: [],
            guard: { status: "skipped", reason: "write" },
            notice: "写语句不做 SQL 本体校验（由 Ranger 在引擎侧鉴权），无需修复规则问题",
          })
        }

        const envelope = await gateway.client.validateSql({
          sql,
          datasource: selection.name,
          ...(typeof selection.id === "number" ? { datasourceId: selection.id } : {}),
          ...(pinned !== undefined ? { publishVersion: pinned } : {}),
          ...(args.scene === "explore" || args.scene === "batch" ? { scene: args.scene } : {}),
        })
        const meta = envelope.meta
        const version = meta?.publishVersion ?? envelope.data?.publishVersion
        if (typeof version === "number") {
          state.pinnedPublishVersion = version
          runtime.publishVersion = version
        }
        const notice = staleNotice(meta)
        return ok(
          withMeta(
            {
              ...(envelope.data ?? { ok: false, parseable: false, issues: [] }),
              datasource: selection.name,
              issues: summarizeIssues(envelope.data?.issues),
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            meta,
          ),
        )
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "data_run_sql",
      description: "执行 SQL：只读语句内置强制本体校验（先校验后执行，error 级 issue 不执行并回灌，连续 3 次被拒返回 E_REPAIR_LIMIT），结果里的 validation 字段记录本次校验；写语句不做本体校验，权限交由 Ranger。数据源与 engineType 取当前会话上下文。",
      parameters: objSchema(
        {
          sql: str,
          scene: { type: "string", enum: ["explore", "batch"] },
          publishVersion: num,
        },
        ["sql"],
      ),
      execute: async (args, exec) => {
        const state = dataState(exec.agent)
        const runtime = runtimeFor(config)
        const gateway = sessionGateway(config)
        const sql = String(args.sql ?? "")
        if (!sql.trim()) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: sql 不能为空")
        }
        const write = isWriteSql(sql)
        // 修复上限只对只读校验错误生效；写语句由 Ranger 鉴权，不进入守卫修复循环。
        if (!write && state.consecutiveRejections >= REPAIR_LIMIT) {
          return {
            ok: false,
            data: {
              issues: [],
              repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `已自动修复 ${REPAIR_LIMIT} 次仍未通过，请与用户确认口径/关系后再试`,
            },
          }
        }

        const selection = requireSessionDatasource(exec.agent)
        const lockedVersion = sessionContextForAgent(exec.agent)?.publishVersion
        const pinned = lockedVersion ?? state.pinnedPublishVersion ?? runtime.publishVersion
        let version: number | null | undefined = pinned
        let issues: SqlOntologyIssueVO[] = []
        let notice: string | null = null
        let meta: OntologyMetaVO | undefined

        if (!write) {
          const validation = await gateway.client.validateSql({
            sql,
            datasource: selection.name,
            ...(typeof selection.id === "number" ? { datasourceId: selection.id } : {}),
            ...(pinned !== undefined ? { publishVersion: pinned } : {}),
            ...(args.scene === "explore" || args.scene === "batch" ? { scene: args.scene } : {}),
          })
          meta = validation.meta
          const data = validation.data as SqlOntologyValidateVO | undefined
          if (!data) {
            throw new ToolFailure(ErrCodes.E_SQL_GUARD_UNAVAILABLE, "E_SQL_GUARD_UNAVAILABLE: 校验服务未返回结果，按未校验处理，拒绝自动执行")
          }
          version = meta?.publishVersion ?? data.publishVersion
          if (typeof version === "number") {
            state.pinnedPublishVersion = version
            runtime.publishVersion = version
          }
          issues = summarizeIssues(data.issues)
          notice = staleNotice(meta)

          if (!data.ok) {
            state.consecutiveRejections += 1
            const reachedLimit = state.consecutiveRejections >= REPAIR_LIMIT
            return {
              ok: false,
              data: withMeta(
                {
                  ok: false,
                  parseable: data.parseable,
                  datasource: selection.name,
                  issues,
                  publishVersion: version ?? null,
                  validation: { performed: true, ok: false, source: "data_run_sql", issueCount: issues.length },
                  statementCount: data.statements?.length ?? 0,
                  repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
                  ...(reachedLimit
                    ? { repairExhausted: true, nextAction: "停止自动重试，把 issues 交还用户确认口径/关系" }
                    : { nextAction: "按 issues 修复后再次调用 data_run_sql" }),
                  ...(notice ? { versionNotice: notice, stale: true } : {}),
                },
                meta,
              ),
              error: {
                code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
                message: `SQL 未通过本体校验（第 ${state.consecutiveRejections}/${REPAIR_LIMIT} 次）：${issues[0]?.message ?? "存在 error 级规则问题"}`,
              },
            }
          }
        }

        const execution = await gateway.client.executeSql({
          codeContent: sql,
          codeType: "sql",
          engineType: selection.engineType,
          datasources: [selection.name],
          remark: "data-agent",
        })
        const executionData = execution.data ?? {}
        const blocked = executionData.errorCode === "E_SQL_ONTOLOGY_BLOCKED" || execution.code === 409
        if (blocked) {
          if (write) {
            // 写语句不应再由守卫拒绝；若后端仍返回 409，按执行失败交还用户，不计入修复次数。
            return {
              ok: false,
              data: withMeta(
                {
                  ok: false,
                  datasource: selection.name,
                  engineType: selection.engineType,
                  issues: summarizeIssues(executionData.issues),
                  guard: { status: "skipped", reason: "write" },
                  executionId: executionData.executionId,
                  statementCount: executionData.statementCount ?? 0,
                  nextAction: "写语句由 Ranger 在引擎侧鉴权：请检查 Ranger 权限或数据源配置，不要通过修改 SQL 反复重试",
                },
                execution.meta ?? meta,
              ),
              error: {
                code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
                message: "写语句不再由 SQL 本体守卫拦截；本次执行被后端拒绝，请检查 Ranger 权限或联系管理员",
              },
            }
          }
          state.consecutiveRejections += 1
          return {
            ok: false,
            data: withMeta(
              {
                ok: false,
                datasource: selection.name,
                engineType: selection.engineType,
                issues: summarizeIssues(executionData.issues ?? issues),
                publishVersion: executionData.publishVersion ?? version ?? null,
                validation: { performed: true, ok: false, source: "data_run_sql", issueCount: summarizeIssues(executionData.issues ?? issues).length },
                executionId: executionData.executionId,
                statementCount: executionData.statementCount ?? 0,
                repair: { attempts: state.consecutiveRejections, limit: REPAIR_LIMIT },
              },
              execution.meta ?? meta,
            ),
            error: {
              code: ErrCodes.E_SQL_ONTOLOGY_BLOCKED,
              message: execution.message ?? "执行被后端本体守卫拒绝（409 E_SQL_ONTOLOGY_BLOCKED）",
            },
          }
        }

        if (executionData.success === false || executionData.status === "FAILED") {
          // 规则已通过（或写场景未校验）、执行自身失败：不计入修复次数，交给模型按错误信息判断。
          return ok(
            withMeta(
              {
                ok: true,
                datasource: selection.name,
                engineType: selection.engineType,
                issues,
                ...(write
                  ? { guard: { status: "skipped", reason: "write" } }
                  : { validation: { performed: true, ok: true, source: "data_run_sql", issueCount: issues.length } }),
                execution: executionData,
                errorMessage: executionData.errorMessage ?? execution.message ?? "执行失败",
                ...(notice ? { versionNotice: notice, stale: true } : {}),
              },
              execution.meta ?? meta,
            ),
          )
        }

        state.consecutiveRejections = 0
        return ok(
          withMeta(
            {
              ok: true,
              datasource: selection.name,
              engineType: selection.engineType,
              issues,
              ...(write
                ? {
                    guard: { status: "skipped", reason: "write" },
                    guardNotice: "守卫未校验（写场景，交由 Ranger 鉴权）",
                  }
                : { validation: { performed: true, ok: true, source: "data_run_sql", issueCount: issues.length } }),
              publishVersion: version ?? null,
              execution: executionData,
              ...(notice ? { versionNotice: notice, stale: true } : {}),
            },
            execution.meta ?? meta,
          ),
        )
      },
    }),
  ]

  registerTools(ctx, tools, { when: isDataAgent, requiresMode: "data" })
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
