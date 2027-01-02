/**
 * 问数第 2 步（按需补充表上下文）：调用 `POST /semspec/ask-data/table-context`（contract_version = v3），
 * 批量返回 TableArtifact（fields / etl_sql / quality_sql / constraints / metrics）与 missing_table_ids / warnings。
 *
 * 工作流约束：
 * - 必须先调用 data_resolve_metrics（第 1 步）；未检索时返回 E_RESOLVE_REQUIRED（E_ARGS 载体），不发起 HTTP；
 * - 选用 top-1 表时直接使用检索内嵌的 top_table_artifact，禁止再调用本工具；
 * - 单轮最多调用 2 次（MAX_TABLE_CONTEXT_CALLS）、累计最多 3 张表（MAX_TABLES_PER_ROUND，含 top-1）；
 *   超限返回 E_TABLE_CONTEXT_LIMIT，不发起 HTTP；
 * - table_asset_ids 传 top_tables[].asset_id 或 top_tables[].related_tables[].asset_id；tables 传 `库.表` 限定名（不支持裸表名）；两者可混传，合并去重 1–10 张；
 * - 换轮（校验失败进入下一轮）时 calls 归零、已拉取的 artifacts 保留；每次新的 data_resolve_metrics 整体重置。
 */
import type {
  AskDataTableContextRequestVO,
  AskDataTableContextResponseVO,
  AskDataWarningVO,
  TableArtifact,
} from "../../core/gateway/client"
import { defineTool, arrayOf, objSchema, str } from "../../sdk/define-tool"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import { parseWarnings } from "./resolve-tools"
import {
  asRecord,
  compactArtifact,
  jsonLength,
  renderJson,
  SUMMARY_BUDGETS,
  TRUNCATED_MARKER,
  truncateText,
  type RenderPart,
} from "./summary"
import {
  MAX_TABLE_CONTEXT_CALLS,
  MAX_TABLES_PER_ROUND,
  requestedVersion,
  resetTableContextForResolution,
  type DataRunState,
  type TableContextSnapshot,
} from "./state"

const MAX_TABLES_PER_REQUEST = 10
const MAX_ITEM_LENGTH = 256

function normalizeStringArray(value: unknown, field: string, lowerDedupe: boolean): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须为字符串数组`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 数组项必须为字符串`)
    }
    if (!item.trim()) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 每项不能为空`)
    }
    const text = item.trim()
    if (text.length > MAX_ITEM_LENGTH) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 单个值长度不能超过 ${MAX_ITEM_LENGTH} 个字符`)
    }
    const key = lowerDedupe ? text.toLowerCase() : text
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

/** 与服务端 isQualifiedTableName 同口径：恰好一个 '.' 且点两侧非空（不支持裸表名 / a.b.c）。 */
function assertQualifiedTableName(name: string): void {
  const dot = name.indexOf(".")
  if (dot <= 0 || dot >= name.length - 1 || name.indexOf(".", dot + 1) >= 0
    || !name.slice(0, dot).trim() || !name.slice(dot + 1).trim()) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: tables 每项必须为 库.表（不支持裸表名）: ${name}`)
  }
}

function dedupeStrings(values: string[]): string[] {
  const out: string[] = []
  for (const value of values) {
    if (!out.includes(value)) out.push(value)
  }
  return out
}

function dedupeWarnings(values: AskDataWarningVO[]): AskDataWarningVO[] {
  const out: AskDataWarningVO[] = []
  for (const value of values) {
    if (!out.some(item => item.code === value.code && item.message === value.message)) out.push(value)
  }
  return out
}

function limitFailure(state: DataRunState, message: string, nextAction: string): {
  ok: false
  data: Record<string, unknown>
  error: { code: string; message: string }
} {
  const code = ErrCodes.E_TABLE_CONTEXT_LIMIT
  const ctx = state.tableContext
  return {
    ok: false,
    data: {
      ok: false,
      stage: "table_context",
      code,
      round: state.round,
      tableContextAttempt: ctx?.calls ?? 0,
      maxTableContextAttempts: MAX_TABLE_CONTEXT_CALLS,
      cachedTableCount: ctx ? Object.keys(ctx.artifacts).length : 0,
      maxTablesPerRound: MAX_TABLES_PER_ROUND,
      nextAction,
    },
    error: { code, message },
  }
}

function buildTableContextInstruction(input: {
  tables: TableArtifact[]
  missing: string[]
  warnings: AskDataWarningVO[]
  remaining: number
  cachedCount: number
}): string {
  const { tables, missing, warnings, remaining, cachedCount } = input
  const parts: string[] = []
  if (tables.length > 0) {
    parts.push(
      `已返回 ${tables.length} 张表上下文（TableArtifact：fields / etl_sql / quality_sql / constraints / metrics）。阅读顺序：fields（列名/类型/注释）→ constraints（primary_key / unique_keys / partition_field）→ metrics[]（code / name / unit / related_by / time / drillable_dimensions / required_cleaning / materialized_tables / preferred_plan / fallback_table / formula / from_fields / additivity）→ etl_sql（关注 @entity / @layer / @metric / @metric-time / @cleaning 锚点与注释）→ quality_sql[]（@quality 锚点）。`,
    )
    parts.push(
      "口径以结构化字段为准：指标口径/时间绑定/可下钻维度/必填清洗/物化优先与回退以 metrics[] 为准；主键/唯一键/分区字段以 constraints 为准；指标未物化在本表（preferred_plan == null）时可按 formula + from_fields 现算，或拉取 materialized_tables 中的物化表查询其 preferred_plan 物化列；本表已物化（preferred_plan 非空）时 formula 恒为 null，公式读本表 etl_sql 对应 @metric 锚点；fallback_table 为回退表。metrics[].additivity=non_additive 的指标不可对物化列做 SUM/AVG 等跨行汇总，必须回明细表按口径 COUNT(DISTINCT ...) 重新去重计算。",
    )
    parts.push(
      "SQL 原文是加工参考不是查询模板：禁止照抄 etl_sql（不得复制 ${dt} 等调度变量、INSERT OVERWRITE ... PARTITION、中间 CTE/表别名、@... 注释锚点）；查询 SQL 必须基于 fields / metrics / constraints 重新书写（时间过滤用 time.field 与 time.boundary/timezone，分区裁剪用 constraints.partition_field）；formula 可能含目标表 ETL 表别名，需结合 from_fields、materialized_tables 与目标表 etl_sql 解析后再落到查询 SQL；quality_sql[] 仅作质量约束参考，不直接执行。",
    )
    parts.push(
      `多子问题检索：每个子问题分别调用 data_resolve_metrics 得到各自的 top_table_artifact；新的检索会重置当前轮表上下文快照（仅保留最新 top-1），需要此前检索的其他表时按 asset_id 或 库.表 在此补取（仍受单轮 ${MAX_TABLE_CONTEXT_CALLS} 次 / 累计 ${MAX_TABLES_PER_ROUND} 张表限制）；生成 SQL 时综合各子问题检索到的表上下文用 JOIN / CTE 组合。`,
    )
    parts.push(
      "关联表使用：检索响应 top_tables[].related_tables 带出的一跳可关联表（含维度表）只有摘要与 join_keys 线索，不含表上下文；使用其字段前必须先在本工具按 asset_id 或 库.表 拉取表上下文，并在拉取到的 fields / constraints / etl_sql 中核对连接键、方向与语义（血缘关系无 join_keys），不得凭空编造关联条件。",
    )
    parts.push(
      "查询 SQL 优化（硬性）：必须带分区字段过滤（constraints.partition_field）；只查必要列、禁止 SELECT *（含 t.*）；过滤条件尽早下推（先过滤后聚合/关联）；避免重复扫描同一大表与无关联条件的笛卡尔积；能用 metrics[].preferred_plan / metrics[].materialized_tables 的高层物化表时优先使用；CTE 尽量扁平，尽量不要多层嵌套 CTE，CTE 输出列必须显式别名；优化不得省略业务限定词或改变口径。",
    )
  } else {
    parts.push(
      "本次请求未解析到任何可用表上下文（tables[] 为空）；不得凭空生成 SQL，请检查表名是否为 `库.表` 形态、是否在发布版目录且在当前用户数据权限范围内，或改用 data_resolve_metrics 返回的 Top 表。",
    )
  }
  if (missing.length > 0) {
    parts.push(
      `以下表不存在、未发布或无权访问：${missing.join(", ")}。不得使用这些表，也不得原样重复提交导致死循环；请用业务语言向用户说明（不暴露 table: 前缀等内部形态；asset_id 可换成业务上可理解的表名，若无法给出业务名，概括为「部分关联表不可用」）。`,
    )
  }
  const warningCodes = warnings.map(item => item.code).filter((code, index, list) => list.indexOf(code) === index)
  if (warningCodes.length > 0) {
    parts.push(
      `本次表上下文告警：${warningCodes.join("、")}。出现 W_ASKDATA_SQL_ARTIFACT_MISSING / W_ASKDATA_SQL_SCOPE_REDACTED / W_ASKDATA_SQL_ARTIFACT_TRUNCATED / W_ASKDATA_TABLE_FIELDS_MISSING / W_ASKDATA_METRIC_FORMULA_MISSING / W_ASKDATA_DRILLABLE_DIMENSIONS_MISSING / W_ASKDATA_QUALITY_SQL_MISSING / W_ASKDATA_SCOPE_FILTERED 时，仍可用 fields / metrics / constraints 继续生成 SQL，但不得编造 etl_sql、字段、维度或公式，并在回答「假设与限制」用业务语言说明受限/缺失。`,
    )
  }
  parts.push(
    remaining > 0
      ? `本轮还可调用 data_get_table_context ${remaining} 次（累计最多 ${MAX_TABLES_PER_ROUND} 张表，含 top-1，当前已缓存 ${cachedCount} 张）。`
      : `本轮 data_get_table_context 调用次数已用完（累计最多 ${MAX_TABLES_PER_ROUND} 张表，当前已缓存 ${cachedCount} 张），不得继续调用；请基于已有表上下文作答或向用户说明需补充的范围。`,
  )
  return parts.join("")
}

// ── 模型可见摘要（P1）：单表 ≤6KB、单次总预算 ≤18KB；canonical 与 state 仍保存完整 artifact ──

const TABLE_CONTEXT_INSTRUCTION_MAX_CHARS = 1200

function buildTableContextInstructionSummary(input: {
  tables: unknown[]
  missing: string[]
  warnings: AskDataWarningVO[]
  remaining?: number
  cachedCount: number
}): string {
  const parts: string[] = []
  if (input.tables.length > 0) {
    parts.push(`已返回 ${input.tables.length} 张表上下文（模型摘要：fields / constraints / metrics 为核心证据，etl_sql 为锚点摘要，quality_sql 为规则摘要）。`)
    parts.push("生成 SQL 前先读 constraints（partition_field，以及透传的 query_requirements / data_profile），优先使用其中的分区过滤模板与数据覆盖/时间范围信息，避免编写探查 SQL。")
  } else {
    parts.push("本次请求未解析到任何可用表上下文（tables[] 为空）；不得凭空生成 SQL，请检查表名是否为 `库.表` 形态或改用 data_resolve_metrics 返回的 Top 表。")
  }
  if (input.missing.length > 0) {
    parts.push(`以下表不存在、未发布或无权访问：${input.missing.join(", ")}；不得使用这些表，也不得原样重复提交；请用业务语言向用户说明。`)
  }
  const warningCodes = input.warnings
    .map(item => item.code)
    .filter((code, index, list) => Boolean(code) && list.indexOf(code) === index)
  if (warningCodes.length > 0) {
    parts.push(`告警：${warningCodes.join("、")}；受限/缺失时仍可用 fields / metrics / constraints 生成 SQL，但不得编造 etl_sql、字段、维度或公式，并在「假设与限制」说明。`)
  }
  parts.push(
    input.remaining !== undefined && input.remaining > 0
      ? `本轮还可调用 data_get_table_context ${input.remaining} 次（累计最多 ${MAX_TABLES_PER_ROUND} 张表，含 top-1，当前已缓存 ${input.cachedCount} 张）。`
      : `本轮 data_get_table_context 调用次数已用完（累计最多 ${MAX_TABLES_PER_ROUND} 张表，当前已缓存 ${input.cachedCount} 张），不得继续调用。`,
  )
  parts.push("下一步：基于已返回表上下文生成只读 SQL 并调用 data_run_sql；仅当 truncated 标记且确实缺少证据时按需调用 data_get_detail（默认不调用）。")
  return parts.join("")
}

function renderTableContextSummary(_args: unknown, value: unknown): RenderPart[] {
  const envelope = asRecord(value)
  if (!envelope || envelope.ok !== true) return renderJson(value)
  const data = asRecord(envelope.data)
  if (!data) return renderJson(value)
  const tablesRaw = Array.isArray(data.tables) ? data.tables : []
  const missing = Array.isArray(data.missing_table_ids)
    ? data.missing_table_ids.filter((item): item is string => typeof item === "string")
    : []
  const warnings = Array.isArray(data.warnings) ? data.warnings as AskDataWarningVO[] : []
  const attempt = typeof data.tableContextAttempt === "number" ? data.tableContextAttempt : undefined
  const maxAttempts = typeof data.maxTableContextAttempts === "number" ? data.maxTableContextAttempts : undefined
  const remaining = attempt !== undefined && maxAttempts !== undefined ? Math.max(0, maxAttempts - attempt) : undefined
  const cachedIds = Array.isArray(data.cached_asset_ids) ? data.cached_asset_ids : []

  const build = (opts: { perTableBudget: number; instructionMax: number }): {
    summary: Record<string, unknown>
    sections: string[]
  } => {
    const sections: string[] = []
    const mark = (section: string) => {
      if (section && !sections.includes(section)) sections.push(section)
    }
    const compactTables = tablesRaw.map((raw, index) => {
      const record = asRecord(raw) ?? {}
      const assetId = typeof record.asset_id === "string" && record.asset_id ? record.asset_id : `table-${index + 1}`
      const compact = compactArtifact(record, {
        budgetChars: opts.perTableBudget,
        sectionPrefix: `tables.${assetId}`,
      })
      for (const section of compact.truncatedSections) mark(section)
      return compact.artifact
    })
    const fullInstruction = buildTableContextInstructionSummary({
      tables: tablesRaw,
      missing,
      warnings,
      ...(remaining !== undefined ? { remaining } : {}),
      cachedCount: cachedIds.length,
    })
    const instruction = truncateText(fullInstruction, opts.instructionMax, TRUNCATED_MARKER)
    if (instruction.length < fullInstruction.length) mark("instruction")
    const summary: Record<string, unknown> = {
      ok: true,
      stage: typeof data.stage === "string" ? data.stage : "table_context",
      ...(data.publishVersion !== undefined ? { publishVersion: data.publishVersion } : {}),
      ...(data.datasource !== undefined ? { datasource: data.datasource } : {}),
      tables: compactTables,
      missing_table_ids: missing,
      warnings,
      ...(data.round !== undefined ? { round: data.round } : {}),
      ...(attempt !== undefined ? { tableContextAttempt: attempt } : {}),
      ...(maxAttempts !== undefined ? { maxTableContextAttempts: maxAttempts } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
      cached_asset_ids: cachedIds,
      instruction,
    }
    return { summary, sections }
  }
  const attachTruncated = (built: { summary: Record<string, unknown>; sections: string[] }) => {
    if (built.sections.length > 0) {
      built.summary.truncated = {
        sections: built.sections,
        hint: '完整表上下文可用 data_get_detail({kind:"table_artifact", asset_id, section?}) 按需获取（默认不调用）',
      }
    }
    return built.summary
  }
  const budget = SUMMARY_BUDGETS.tableContext
  let opts: { perTableBudget: number; instructionMax: number } = {
    perTableBudget: SUMMARY_BUDGETS.tableArtifact,
    instructionMax: TABLE_CONTEXT_INSTRUCTION_MAX_CHARS,
  }
  let summary = attachTruncated(build(opts))
  const tightening = [4500, 3500, 2800, 2200, 1800, 1400, 1000, 700, 500]
  for (const perTableBudget of tightening) {
    if (jsonLength(summary) <= budget) break
    opts = { ...opts, perTableBudget, instructionMax: Math.max(240, Math.min(opts.instructionMax, 700)) }
    summary = attachTruncated(build(opts))
  }
  if (jsonLength(summary) > budget) {
    opts = { perTableBudget: 350, instructionMax: 120 }
    summary = attachTruncated(build(opts))
  }
  return renderJson(summary)
}

export function createTableContextTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_get_table_context",
      description: [
        "第 2 步（按需补充表上下文）：当选用 top_tables 第 2 张及以后的表、top_tables[].related_tables 带出的可关联表（含维度表），或需要依据 etl_sql / metrics[].materialized_tables / metrics[].fallback_table 中的 `库.表` 拉取上游表 / 物化目标表 / 回退表时，调用 POST /semspec/ask-data/table-context，返回 TableArtifact（fields / etl_sql / quality_sql / constraints / metrics）与 missing_table_ids / warnings。",
        "选用 top-1 表时直接使用 data_resolve_metrics 响应内嵌的 top_table_artifact，禁止再调用本工具；top_table_artifact 为 null 时才需要对本工具拉取 top-1。",
        "复合问题拆成多个子问题分别检索时，各子问题返回的 top_table_artifact 均保留；新检索会重置当前轮表上下文快照（仅保留最新 top-1），需要此前检索的其他表时在此按 asset_id / 库.表 补取。",
        `单轮最多调用 ${MAX_TABLE_CONTEXT_CALLS} 次、累计最多 ${MAX_TABLES_PER_ROUND} 张表（含 top-1）；超限返回 E_TABLE_CONTEXT_LIMIT，不得重试。`,
        "table_asset_ids 传 top_tables[].asset_id 或 top_tables[].related_tables[].asset_id；tables 传 `库.表` 限定名（不支持裸表名）；两者可混传，合并去重后 1–10 张。",
        "publish_version 由会话钉定版本自动注入，不需要传。",
      ].join("\n"),
      parameters: objSchema(
        {
          table_asset_ids: {
            ...arrayOf(str),
            description: "表资产 ID 列表（来自 top_tables[].asset_id 或 top_tables[].related_tables[].asset_id，如 table:hive/olist_dws/dws_olist_order_d）；每项 ≤ 256 字符",
          },
          tables: {
            ...arrayOf(str),
            description: "`库.表` 限定名列表（来自 etl_sql 的 FROM/JOIN、materialized_tables、fallback_table，如 olist_ods.olist_order_items）；不支持裸表名",
          },
        },
        [],
      ),
      render: renderTableContextSummary,
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)

        // 1) 前置守卫：必须先完成本轮检索（不能用 resolveAttempts 判断：换轮后归零但 resolution 仍有效）
        if (!state.resolution) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            "E_RESOLVE_REQUIRED: 当前轮尚未调用 data_resolve_metrics 获取表语义规约与发布版；请先执行第 1 步",
          )
        }
        const ctx: TableContextSnapshot = state.tableContext
          ?? (state.tableContext = resetTableContextForResolution(state.resolution))
        if (ctx.calls >= MAX_TABLE_CONTEXT_CALLS) {
          return limitFailure(
            state,
            `单轮最多调用 data_get_table_context ${MAX_TABLE_CONTEXT_CALLS} 次（累计最多 ${MAX_TABLES_PER_ROUND} 张表，含 top-1）`,
            "本轮 data_get_table_context 调用次数已用完，不得继续重试；请基于已拿到的表上下文继续生成 SQL，或向用户说明需补充的范围。",
          )
        }

        // 2) 入参归一化（与服务端同口径，提前拦截；非法入参抛 E_ARGS，不发 HTTP）
        const ids = normalizeStringArray(args.table_asset_ids, "table_asset_ids", false)
        const names = normalizeStringArray(args.tables, "tables", true)
        for (const name of names) assertQualifiedTableName(name)
        // 客户端按输入项小写近似计数（跨形态同一表可能保守多计 1）；服务端按解析结果精确计数并以 400 兜底
        const distinct = new Set([...ids.map(id => id.toLowerCase()), ...names.map(name => name.toLowerCase())])
        if (distinct.size === 0) {
          throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: table_asset_ids 与 tables 至少提供一个")
        }
        if (distinct.size > MAX_TABLES_PER_REQUEST) {
          throw new ToolFailure(
            ErrCodes.E_ARGS,
            `E_ARGS: table_asset_ids 与 tables 合并去重后必须为 1–${MAX_TABLES_PER_REQUEST} 张表`,
          )
        }

        // 累计表数守卫（含 top-1）：已缓存表 + 本次请求中尚未缓存的表 ≤ MAX_TABLES_PER_ROUND
        const cachedIds = new Set(Object.keys(ctx.artifacts).map(id => id.toLowerCase()))
        const cachedNames = new Set(
          Object.values(ctx.artifacts)
            .map(artifact => String(artifact.table ?? "").toLowerCase())
            .filter(Boolean),
        )
        const newCount = ids.filter(id => !cachedIds.has(id.toLowerCase())).length
          + names.filter(name => !cachedNames.has(name.toLowerCase())).length
        if (Object.keys(ctx.artifacts).length + newCount > MAX_TABLES_PER_ROUND) {
          return limitFailure(
            state,
            `单轮累计最多 ${MAX_TABLES_PER_ROUND} 张表（含 top-1），当前已缓存 ${Object.keys(ctx.artifacts).length} 张，本次请求将新增 ${newCount} 张`,
            "请基于已有表上下文作答或向用户说明需补充的范围；不得重复发起新表请求。",
          )
        }

        // 3) 调用（publish_version 由会话钉定版本注入，不暴露给模型）
        const version = requestedVersion(exec.agent, state, runtime) ?? state.resolution.publishVersion
        const request: AskDataTableContextRequestVO = {
          ...(ids.length ? { table_asset_ids: ids } : {}),
          ...(names.length ? { tables: names } : {}),
          publish_version: version,
        }
        const response: AskDataTableContextResponseVO = await gateway.client.fetchTableContext(request)

        // 4) 写回 state
        ctx.calls += 1
        const tables = Array.isArray(response.tables) ? response.tables : []
        for (const artifact of tables) {
          if (artifact && typeof artifact.asset_id === "string" && artifact.asset_id.trim()) {
            ctx.artifacts[artifact.asset_id] = artifact
          }
        }
        const missing = Array.isArray(response.missing_table_ids)
          ? response.missing_table_ids.filter((item): item is string => typeof item === "string")
          : []
        ctx.missing = dedupeStrings([...ctx.missing, ...missing])
        const warnings = parseWarnings(response.warnings)
        ctx.warnings = dedupeWarnings([...ctx.warnings, ...warnings])

        // 5) 返回给模型（artifact 原样直出，不做裁剪；服务端已限体积）
        const remaining = Math.max(0, MAX_TABLE_CONTEXT_CALLS - ctx.calls)
        return ok({
          ok: true,
          stage: "table_context",
          publishVersion: typeof response.publish_version === "number" ? response.publish_version : version,
          datasource: selection.name,
          tables,
          missing_table_ids: missing,
          warnings,
          round: state.round,
          tableContextAttempt: ctx.calls,
          maxTableContextAttempts: MAX_TABLE_CONTEXT_CALLS,
          cached_asset_ids: Object.keys(ctx.artifacts),
          instruction: buildTableContextInstruction({
            tables,
            missing,
            warnings,
            remaining,
            cachedCount: Object.keys(ctx.artifacts).length,
          }),
        })
      },
    }),
  ]
}
