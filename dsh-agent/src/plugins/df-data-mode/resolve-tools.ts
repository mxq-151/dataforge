/**
 * 问数语义规约资源检索（第 1 步）：把用户问题拆成最小粒度关键词组，提交
 * `POST /semspec/ask-data/search`（contract_version = v3），获取 Top 表摘要（含可关联表）、
 * 候选资源、排名第 1 表的表上下文（top_table_artifact）与 warnings。
 *
 * 契约见 dataforge-server docs/contracts/askdata-search-v3.schema.json 与 askdata-table-context-v3.schema.json：
 * - 请求 `{question?, keywords, time?, top_k_tables?, publish_version?}`；
 * - keywords 为关键词组数组，每组是最小词数组（如 [["评分"],["订单","占比"],["下单","时间"]]）；
 *   时间词放 time，不进入 keywords；单字词必须与同组其他词组合；
 * - 响应 `{contract_version:"v3", publish_version, top_tables[7 键摘要：asset_id/table/layer/comment/score/matched_keywords/related_tables],
 *   related_tables[7 键 RelatedTable：asset_id/table/layer/table_kind/comment/relation_types/join_keys] + JoinKeyView{local_fields,related_fields}],
 *   candidate_resources[4 键], top_table_artifact(TableArtifact|null), warnings[]}`；
 * - 选用 top-1 表直接使用 top_table_artifact，不调用 data_get_table_context；其余表（含 related_tables）按需调用 data_get_table_context；
 * - 同一轮最多调用 3 次（调整 keywords/question/time 重试），每次成功检索都会清空本轮旧表上下文与校验结果。
 */
import { defineTool, arrayOf, num, objSchema, str } from "../../sdk/define-tool"
import type {
  AskDataCandidateResourceVO,
  AskDataJoinKeyVO,
  AskDataRelatedTableVO,
  AskDataSearchRequestVO,
  AskDataSearchResponseVO,
  AskDataTableSummaryVO,
  AskDataTimeVO,
  AskDataWarningVO,
  TableArtifact,
} from "../../core/gateway/client"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { requireSessionDatasource } from "./datasource"
import { ok } from "./presenters"
import { dataToolContext } from "./tool-deps"
import {
  compactArtifact,
  jsonLength,
  renderJson,
  SUMMARY_BUDGETS,
  TRUNCATED_MARKER,
  truncateText,
  type RenderPart,
} from "./summary"
import {
  MAX_RESOLVE_ATTEMPTS,
  MAX_TABLE_CONTEXT_CALLS,
  MAX_TABLES_PER_ROUND,
  MAX_WORKFLOW_ROUNDS,
  rememberDiscoveredVersion,
  requestedVersion,
  resetTableContextForResolution,
} from "./state"

const MAX_KEYWORD_GROUPS = 16
const MAX_TERMS_PER_GROUP = 8
const MAX_TERM_LENGTH = 64
const MAX_TOP_K_TABLES = 10
const DEFAULT_TOP_K_TABLES = 5
const MAX_QUESTION_LENGTH = 512
const MAX_RELATED_TABLES_IN_INSTRUCTION = 8
const TIME_GRAINS = new Set(["day", "month", "none"])
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function optionalText(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须为字符串`)
  }
  const text = value.trim()
  if (!text) return undefined
  if (text.length > maxLength) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 长度不能超过 ${maxLength}`)
  }
  return text
}

function normalizeKeywords(value: unknown): string[][] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ToolFailure(
      ErrCodes.E_ARGS,
      "E_ARGS: keywords 必填且不能为空（最小粒度关键词组数组，如 [[\"评分\"],[\"订单\",\"占比\"]]）",
    )
  }
  if (value.length > MAX_KEYWORD_GROUPS) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: keywords 最多 ${MAX_KEYWORD_GROUPS} 个关键词组`)
  }
  const groups: string[][] = []
  const seenGroups = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const rawGroup = value[i]
    const field = `keywords[${i}]`
    if (!Array.isArray(rawGroup)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 必须是字符串数组`)
    }
    if (rawGroup.length === 0) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 不能为空`)
    }
    if (rawGroup.length > MAX_TERMS_PER_GROUP) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 最多 ${MAX_TERMS_PER_GROUP} 个最小词`)
    }
    const terms: string[] = []
    for (const item of rawGroup) {
      if (typeof item !== "string") {
        throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 数组项必须为字符串`)
      }
      const text = item.trim()
      if (!text) continue
      if (text.length > MAX_TERM_LENGTH) {
        throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 单项长度不能超过 ${MAX_TERM_LENGTH}`)
      }
      if (!terms.includes(text)) terms.push(text)
    }
    if (terms.length === 0) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: ${field} 不能为空`)
    }
    if (terms.length === 1 && Array.from(terms[0]).length === 1) {
      throw new ToolFailure(
        ErrCodes.E_ARGS,
        `E_ARGS: ${field} 单字词「${terms[0]}」不能单独成组，必须与同组其他词组成组合关键词（如 ["客户","州"]）`,
      )
    }
    const groupKey = terms.join("\u0001")
    if (seenGroups.has(groupKey)) continue
    seenGroups.add(groupKey)
    groups.push(terms)
  }
  if (groups.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: keywords 至少包含一个有效关键词组")
  }
  return groups
}

function normalizeTime(value: unknown): AskDataTimeVO | undefined {
  if (value === undefined || value === null) return undefined
  const root = asRecord(value)
  if (!root) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time 必须是对象或 null")
  }
  const rangeText = optionalText(root.range_text, "time.range_text", MAX_TERM_LENGTH)
  const start = optionalText(root.start, "time.start", 10)
  const end = optionalText(root.end, "time.end", 10)
  for (const [field, date] of [["start", start], ["end", end]] as const) {
    if (date && !DATE_PATTERN.test(date)) {
      throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: time.${field} 必须为 yyyy-MM-dd 字符串`)
    }
  }
  if (start && end && start > end) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time.start 不能晚于 time.end")
  }
  const grain = optionalText(root.grain, "time.grain", 16)
  if (grain && !TIME_GRAINS.has(grain)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: time.grain 仅支持 day / month / none")
  }
  const basis = optionalText(root.basis, "time.basis", MAX_TERM_LENGTH)
  const resolved: AskDataTimeVO = {
    ...(rangeText ? { range_text: rangeText } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
    ...(grain ? { grain: grain as AskDataTimeVO["grain"] } : {}),
    ...(basis ? { basis } : {}),
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined
}

function normalizeTopKTables(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_TOP_K_TABLES
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_TOP_K_TABLES) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: top_k_tables 必须为 1–${MAX_TOP_K_TABLES} 的整数`)
  }
  return value
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

function parseJoinKeys(value: unknown): AskDataJoinKeyVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataJoinKeyVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record) continue
    out.push({
      local_fields: stringList(record.local_fields),
      related_fields: stringList(record.related_fields),
    })
  }
  return out
}

/** 解析可关联表（7 键）；缺少 related_tables（旧后端）或非法项时宽容忽略。 */
function parseRelatedTables(value: unknown): AskDataRelatedTableVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataRelatedTableVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.asset_id !== "string" || !record.asset_id.trim()) continue
    const relationTypes = stringList(record.relation_types)
      .map(text => text.trim())
      .filter((text, index, list) => text.length > 0 && list.indexOf(text) === index)
    out.push({
      asset_id: record.asset_id.trim(),
      table: typeof record.table === "string" ? record.table : "",
      layer: typeof record.layer === "string" ? record.layer : null,
      table_kind: typeof record.table_kind === "string" ? record.table_kind : null,
      comment: typeof record.comment === "string" ? record.comment : null,
      relation_types: relationTypes,
      join_keys: parseJoinKeys(record.join_keys),
    })
  }
  return out
}

/** 解析 Top 表摘要（7 键扁平结构，不再内嵌完整表上下文；related_tables 为一跳可关联表）。 */
function parseTopTables(value: unknown): AskDataTableSummaryVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataTableSummaryVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.asset_id !== "string" || !record.asset_id.trim()) continue
    out.push({
      asset_id: record.asset_id.trim(),
      table: typeof record.table === "string" ? record.table : "",
      layer: typeof record.layer === "string" ? record.layer : null,
      comment: typeof record.comment === "string" ? record.comment : null,
      score: typeof record.score === "number" && Number.isFinite(record.score) ? record.score : 0,
      matched_keywords: stringList(record.matched_keywords),
      related_tables: parseRelatedTables(record.related_tables),
    })
  }
  return out
}

function parseCandidateResources(value: unknown): AskDataCandidateResourceVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataCandidateResourceVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.asset_id !== "string" || !record.asset_id.trim()) continue
    const assetId = record.asset_id.trim()
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : assetId
    out.push({
      asset_id: assetId,
      asset_type: typeof record.asset_type === "string" ? record.asset_type : "",
      name,
      matched_keywords: stringList(record.matched_keywords),
    })
  }
  return out
}

/** 解析告警：code 取封闭集合（含信息性 W_PUBLISH_VERSION_STALE 等未知 code 宽容保留），message 仅诊断用。 */
export function parseWarnings(value: unknown): AskDataWarningVO[] {
  if (!Array.isArray(value)) return []
  const out: AskDataWarningVO[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.code !== "string" || !record.code.trim()) continue
    out.push({
      code: record.code.trim(),
      message: typeof record.message === "string" ? record.message : "",
    })
  }
  return out
}

/** 解析 TableArtifact（对象或 null）；结构不完整（缺 asset_id）时按 null 处理。 */
export function parseArtifact(value: unknown): TableArtifact | null {
  const record = asRecord(value)
  if (!record || typeof record.asset_id !== "string" || !record.asset_id.trim()) return null
  return record as unknown as TableArtifact
}

function tableLabel(table: AskDataTableSummaryVO): string {
  const name = table.table ? `（${table.table}）` : ""
  const layer = table.layer ? ` [${String(table.layer).toUpperCase()}]` : ""
  return `${table.asset_id}${name}${layer}`
}

function formatRelatedTable(related: AskDataRelatedTableVO): string {
  const layer = related.layer ? ` [${String(related.layer).toUpperCase()}]` : ""
  const kind = related.table_kind ? ` ${related.table_kind}` : ""
  const types = related.relation_types.length ? related.relation_types.join("+") : "unknown"
  const joins = related.join_keys
    .map(key => `${key.local_fields.join(",") || "?"}→${key.related_fields.join(",") || "?"}`)
    .join(" | ")
  return `${related.asset_id}（${related.table || "未知表名"}${layer}${kind}，relation_types=${types}${joins ? `，join_keys=[${joins}]` : ""}）`
}

function buildInstruction(input: {
  topTables: AskDataTableSummaryVO[]
  candidateResources: AskDataCandidateResourceVO[]
  topTableArtifact: TableArtifact | null
  warnings: AskDataWarningVO[]
  time?: AskDataTimeVO
  remainingResolveAttempts: number
  round: number
}): string {
  const { topTables, candidateResources, topTableArtifact, warnings, time, remainingResolveAttempts, round } = input
  const parts: string[] = []
  if (topTables.length === 0) {
    parts.push(
      "本次检索未命中任何候选资源与 Top 表：不得生成 SQL；请用业务语言向用户说明未检索到相关表/字段/指标/规则，并请其补充或调整问题描述。",
    )
    if (remainingResolveAttempts > 0) {
      parts.push(
        "可在本轮剩余次数内调整 keywords（按最小粒度拆分业务词、补充同义词/业务词、剔除时间词与泛词）后重试 data_resolve_metrics。",
      )
    }
  } else {
    const tableSummaries = topTables
      .slice(0, 5)
      .map((item, index) => {
        const matched = item.matched_keywords.length
          ? `，matched_keywords=[${item.matched_keywords.join("、")}]`
          : ""
        const related = item.related_tables.length
          ? `，related_tables=${item.related_tables.length} 张`
          : ""
        return `${index + 1}) score=${item.score}，table=${tableLabel(item)}${matched}${related}`
      })
      .join("；")
    parts.push(
      `已返回 ${topTables.length} 张 Top 表（按 boost 得分降序）：${tableSummaries}。top_tables 仅含摘要（asset_id / table / layer / comment / score / matched_keywords / related_tables），完整表上下文为 TableArtifact（fields / etl_sql / quality_sql / constraints / metrics）。`,
    )
    const relatedLines: string[] = []
    for (const item of topTables.slice(0, 5)) {
      if (item.related_tables.length === 0) continue
      const shown = item.related_tables.slice(0, MAX_RELATED_TABLES_IN_INSTRUCTION)
      const more = item.related_tables.length > shown.length
        ? `；等共 ${item.related_tables.length} 张（完整列表见该表 top_tables[].related_tables）`
        : ""
      relatedLines.push(`${tableLabel(item)} → ${shown.map(formatRelatedTable).join("；")}${more}`)
    }
    if (relatedLines.length > 0) {
      parts.push(
        `各 Top 表的一跳可关联表（related_tables，含维度表，已按数据权限与禁访分层过滤）：${relatedLines.join("；")}。related_tables 仅用于发现可关联表与连接键，不含表上下文：需要使用其中某张表时，调用 data_get_table_context（table_asset_ids 传其 asset_id，或 tables 传其 库.表），仍受单轮 ${MAX_TABLE_CONTEXT_CALLS} 次 / 累计 ${MAX_TABLES_PER_ROUND} 张表（含 top-1）限制；join_keys（local_fields 属当前 Top 表、related_fields 属关联表）仅 foreign_key 关系提供，血缘关系（lineage）的 join_keys 为空，落 JOIN 前必须在已拉取的表上下文（fields / constraints / etl_sql）中核对连接键、方向与语义，不得凭空编造关联条件，也不得在未拉取表上下文时引用其字段。`,
      )
    }
    if (topTableArtifact) {
      parts.push(
        "排名第 1 张表的完整表上下文已内嵌在 top_table_artifact：选用 top-1 表时直接使用 top_table_artifact，禁止再调用 data_get_table_context 拉取 top-1。",
      )
    } else {
      parts.push(
        "本次未内嵌 top_table_artifact（服务端关闭内嵌开关或异常）：需要表上下文时调用 data_get_table_context({ table_asset_ids: [该表 asset_id] }) 获取。",
      )
    }
    parts.push(
      `选用 top_tables 第 2 张及以后的表、或使用相关表的 related_tables 带出的可关联表（含维度表）时，调用 data_get_table_context（table_asset_ids 传 top_tables[].asset_id 或 top_tables[].related_tables[].asset_id；tables 传 \`库.表\` 限定名，不支持裸表名；两者可混传），或需要 etl_sql 中的上游表 / metrics[].materialized_tables 目标表 / metrics[].fallback_table 回退表的上下文时同样调用；单轮最多额外调用 ${MAX_TABLE_CONTEXT_CALLS} 次、累计最多 ${MAX_TABLES_PER_ROUND} 张表（含 top-1），超过上限返回 E_TABLE_CONTEXT_LIMIT，不得重试。`,
    )
    parts.push(
      "复合/多步问题拆分检索（硬性）：若问题包含多个独立业务子问题或阶段（如「某指标排名前 N 的实体」+「每个实体在某维度下某指标最高的成员及该指标值」），必须拆成子问题逐个调用 data_resolve_metrics，每次只带该子问题的 keywords/question/time，不要把全部业务词合并成一次检索（合并检索往往只能命中低层明细表）；每次检索返回的 top_tables 与 top_table_artifact 都保留用于后续选表，新的检索会重置当前轮表上下文快照，需要此前检索的其他表时用 data_get_table_context 补取；单轮最多 3 次检索，按子问题数量规划（2 个子问题用 2 次，保留 1 次调整重试）。",
    )
    parts.push(
      `候选资源 candidate_resources 共 ${candidateResources.length} 条（含 name），用于诊断命中来源；命中依据为 keywords 最小词邻近匹配与同义词扩展，最终选表与口径以表上下文 TableArtifact（top_table_artifact 或 data_get_table_context 返回的 tables[]）为准。`,
    )
    if (time) {
      const range = time.range_text ?? [time.start, time.end].filter(Boolean).join("~")
      const basis = time.basis ? `，时间口径依据=${time.basis}` : ""
      parts.push(
        `time 条件（range_text=${range || "未指定"}${time.grain ? `，grain=${time.grain}` : ""}${basis}）不参与检索匹配，生成 SQL 时必须按该时间范围、粒度与时间字段依据落实时间过滤与时间字段选择。`,
      )
    }
    parts.push(
      "阅读表上下文的顺序：fields（列名/类型/注释）→ constraints（primary_key / unique_keys / partition_field）→ metrics[]（code / name / unit / related_by / time / drillable_dimensions / required_cleaning / materialized_tables / preferred_plan / fallback_table / formula / from_fields / additivity）→ etl_sql（关注 @entity / @layer / @metric / @metric-time / @cleaning 锚点与注释）→ quality_sql[]（@quality 锚点）。",
    )
    parts.push(
      "口径以结构化字段为准：指标口径/时间绑定/可下钻维度/必填清洗/物化优先与回退以 metrics[] 为准；主键/唯一键/分区字段以 constraints 为准；指标未物化在本表（preferred_plan == null）时可按 formula + from_fields 现算，或拉取 materialized_tables 中的物化表查询其 preferred_plan 物化列；本表已物化（preferred_plan 非空）时 formula 恒为 null，公式读本表 etl_sql 对应 @metric 锚点；fallback_table 为回退表。metrics[].additivity=non_additive 的指标不可对物化列做 SUM/AVG 等跨行汇总，必须回明细表按口径 COUNT(DISTINCT ...) 重新去重计算。",
    )
    parts.push(
      "SQL 原文是加工参考不是查询模板：禁止照抄 etl_sql（不得复制 ${dt} 等调度变量、INSERT OVERWRITE ... PARTITION、中间 CTE/表别名、@... 注释锚点）；查询 SQL 必须基于 fields / metrics / constraints 重新书写（时间过滤用 time.field 与 time.boundary/timezone，分区裁剪用 constraints.partition_field）；formula 可能含目标表 ETL 表别名，需结合 from_fields、materialized_tables 与目标表 etl_sql 解析后再落到查询 SQL；quality_sql[] 仅作质量约束参考，不直接执行。",
    )
    parts.push(
      "查询 SQL 优化（硬性）：必须带分区字段过滤（constraints.partition_field）；只查必要列、禁止 SELECT *（含 t.*）；过滤条件尽早下推（先过滤后聚合/关联）；避免重复扫描同一大表与无关联条件的笛卡尔积；能用 metrics[].preferred_plan / metrics[].materialized_tables 的高层物化表时优先使用；CTE 尽量扁平，尽量不要多层嵌套 CTE，CTE 输出列必须显式别名；优化不得省略业务限定词或改变口径。",
    )
    parts.push(
      "生成 SQL 前，请对用户问题中的每个业务限定词（如有效订单、排除取消、清洗、去重、时间归属等）在已选表上下文的 fields / metrics（口径、time）/ etl_sql（@cleaning 锚点与注释）/ quality_sql 中逐项核对并在 SQL 中显式落实；找不到依据时不得编造或省略，应先澄清或调整 keywords 重试。",
    )
    const warningCodes = warnings
      .map(item => item.code)
      .filter((code, index, list) => list.indexOf(code) === index)
    if (warningCodes.length > 0) {
      parts.push(
        `本次检索/表上下文告警：${warningCodes.join("、")}。出现 W_ASKDATA_SQL_ARTIFACT_MISSING / W_ASKDATA_SQL_SCOPE_REDACTED / W_ASKDATA_SQL_ARTIFACT_TRUNCATED / W_ASKDATA_TABLE_FIELDS_MISSING / W_ASKDATA_METRIC_FORMULA_MISSING / W_ASKDATA_DRILLABLE_DIMENSIONS_MISSING / W_ASKDATA_QUALITY_SQL_MISSING / W_ASKDATA_SCOPE_FILTERED 时，仍可用 fields / metrics / constraints 继续生成 SQL，但不得编造 etl_sql、字段、维度或公式，并在回答「假设与限制」用业务语言说明受限/缺失。`,
      )
    }
    parts.push(
      "执行说明：data_run_sql 内置校验门禁（先调用 /semspec/sql/validate，verdict 为 PASS / PASS_WITH_WARNINGS 才执行），只需提交 sql 与可选 expectations（时间范围、运行期变量绑定参数等），不要传指标/清洗规则/业务过程等资产 ID；服务端按 SQL 表达式自动推断命中的标准指标并自动关联清洗规则与业务过程，未命中标准指标时自动按自定义查询收集适用的清洗规则校验；工具会返回 validationParams（校验参数）与 validation（校验结果）；若返回 optimizedSql 且与提交 SQL 不同，必须强制使用优化后的 SQL（executedSql / optimizedSql），不得再使用提交校验的原始 SQL。",
    )
    parts.push(
      "选层按 ADS → DWS → DIM → DWD 优先级（智能问数禁止访问 ODS 层，检索/表上下文/校验门禁均会阻断 ODS）；判断依据为 layer、table（库.表）前缀、metrics[].materialized_tables / preferred_plan.table / fallback_table；高层无法满足时必须完成降层证明并优先使用能覆盖口径与维度/时间/过滤的层。",
    )
  }
  parts.push(
    remainingResolveAttempts > 0
      ? `当前为第 ${round}/${MAX_WORKFLOW_ROUNDS} 轮，本轮还可调用 data_resolve_metrics ${remainingResolveAttempts} 次（可用于拆分子问题分别检索或调整 keywords 重试）。`
      : "本轮 data_resolve_metrics 调用次数已用完，不得继续重试；请使用已有 Top 表继续校验，或向用户澄清/说明缺失来源。",
  )
  return parts.join("")
}

// ── 模型可见摘要（P1）：canonical 返回值保持完整，render 仅输出预算内摘要 ──

const MAX_CANDIDATE_RESOURCES_PER_TYPE = 25
const MAX_CANDIDATE_RESOURCES_TOTAL = 100
const MAX_RELATED_TABLES_PER_TABLE = 3
const MAX_INSTRUCTION_SUMMARY_CHARS = SUMMARY_BUDGETS.resolveInstruction

function countCandidateTypes(candidates: unknown[]): { field: number; metric: number; rule: number; table: number } {
  const byType = { field: 0, metric: 0, rule: 0, table: 0 }
  for (const raw of candidates) {
    const record = asRecord(raw)
    const type = typeof record?.asset_type === "string" ? record.asset_type : ""
    if (type === "field" || type === "metric" || type === "rule" || type === "table") byType[type] += 1
  }
  return byType
}

function limitCandidates(candidates: unknown[], perTypeLimit: number, totalLimit: number): unknown[] {
  const counts = { field: 0, metric: 0, rule: 0, table: 0 }
  const shown: unknown[] = []
  for (const raw of candidates) {
    if (shown.length >= totalLimit) break
    const record = asRecord(raw)
    const type = typeof record?.asset_type === "string" ? record.asset_type : ""
    if (type === "field" || type === "metric" || type === "rule" || type === "table") {
      if (counts[type] >= perTypeLimit) continue
      counts[type] += 1
    }
    shown.push(raw)
  }
  return shown
}

function limitRelatedTables(related: unknown[], maxCount: number): { items: unknown[]; total: number; truncated: boolean } {
  const total = related.length
  if (total <= maxCount) return { items: [...related], total, truncated: false }
  const foreignKeyIndexes: number[] = []
  const otherIndexes: number[] = []
  related.forEach((raw, index) => {
    const record = asRecord(raw)
    const types = Array.isArray(record?.relation_types)
      ? record!.relation_types.filter((item): item is string => typeof item === "string")
      : []
    if (types.includes("foreign_key")) foreignKeyIndexes.push(index)
    else otherIndexes.push(index)
  })
  const selected = [...foreignKeyIndexes, ...otherIndexes].slice(0, Math.max(0, maxCount)).sort((a, b) => a - b)
  return { items: selected.map(index => related[index]), total, truncated: true }
}

function summarizeTopTablesForModel(
  topTables: unknown[],
  maxRelated: number,
): { tables: Array<Record<string, unknown>>; truncatedRelated: boolean } {
  let truncatedRelated = false
  const tables = topTables.map(raw => {
    const record = asRecord(raw) ?? {}
    const relatedRaw = Array.isArray(record.related_tables) ? record.related_tables : []
    const related = limitRelatedTables(relatedRaw, maxRelated)
    if (related.truncated) truncatedRelated = true
    const out: Record<string, unknown> = {
      asset_id: record.asset_id,
      table: record.table,
      comment: record.comment ?? null,
      layer: record.layer ?? null,
      score: record.score ?? 0,
      matched_keywords: Array.isArray(record.matched_keywords) ? record.matched_keywords : [],
      related_tables: related.items,
    }
    if (related.truncated) out.related_tables_total = related.total
    return out
  })
  return { tables, truncatedRelated }
}

function buildTruncatedResolve(sections: string[]): Record<string, unknown> {
  const unique = sections.filter((section, index) => Boolean(section) && sections.indexOf(section) === index)
  const hints: string[] = []
  if (unique.some(section => section === "candidate_resources" || section.startsWith("candidate_resources."))) {
    hints.push('完整候选列表可用 data_get_detail({kind:"candidates", type?, offset?, limit?}) 分页获取')
  }
  if (unique.some(section => section.startsWith("top_table_artifact"))) {
    hints.push('完整表上下文可用 data_get_detail({kind:"table_artifact", asset_id, section?}) 获取')
  }
  const hint = hints.length > 0
    ? `${hints.join("；")}（默认不调用）`
    : "完整内容可用 data_get_detail 按需获取（默认不调用）"
  return { sections: unique, hint }
}

/** 精简 instruction：只保留动态信息（选中表/可关联表、warnings、剩余检索次数、下一步动作），≤2000 字符。 */
function buildInstructionSummary(input: {
  topTables: AskDataTableSummaryVO[]
  topTableArtifact: TableArtifact | null
  warnings: AskDataWarningVO[]
  time?: AskDataTimeVO
  remainingResolveAttempts: number
  round: number
  candidateTotal: number
  candidateShown: number
}): string {
  const parts: string[] = []
  if (input.topTables.length === 0) {
    parts.push("本次检索未命中任何 Top 表：不得生成 SQL；请用业务语言向用户说明未检索到相关表/字段/指标/规则，并请其调整问题。")
    if (input.remainingResolveAttempts > 0) {
      parts.push(`本轮还可调整 keywords/question/time 重试 data_resolve_metrics ${input.remainingResolveAttempts} 次。`)
    }
  } else {
    const top = input.topTables[0]
    parts.push(`已返回 ${input.topTables.length} 张 Top 表（按得分降序）；top-1=${tableLabel(top)}，score=${top.score}。`)
    if (input.topTableArtifact) {
      parts.push("top-1 表上下文已内嵌 top_table_artifact：直接使用，禁止再调用 data_get_table_context。")
    } else {
      parts.push("本次未内嵌 top_table_artifact：需要表上下文时调用 data_get_table_context。")
    }
    const relatedBits: string[] = []
    for (const table of input.topTables.slice(0, 5)) {
      const relatedList = Array.isArray(table.related_tables) ? table.related_tables : []
      for (const related of relatedList.slice(0, MAX_RELATED_TABLES_PER_TABLE)) {
        if (relatedBits.length >= 6) break
        const types = related.relation_types?.length ? related.relation_types.join("+") : "unknown"
        const joins = Array.isArray(related.join_keys)
          ? related.join_keys
            .map(key => `${key.local_fields?.join(",") ?? ""}→${key.related_fields?.join(",") ?? ""}`)
            .join("|")
          : ""
        relatedBits.push(`${related.asset_id}${related.table ? `(${related.table})` : ""}[${types}${joins ? `;${joins}` : ""}]`)
      }
      if (relatedBits.length >= 6) break
    }
    if (relatedBits.length > 0) {
      parts.push(`可关联表（related_tables）：${relatedBits.join("、")}；使用前按需 data_get_table_context 拉取并核对 join。`)
    }
    parts.push(
      `candidate_resources 共 ${input.candidateTotal} 条`
      + (input.candidateShown < input.candidateTotal
        ? `（模型摘要展示 ${input.candidateShown} 条，完整列表用 data_get_detail({kind:"candidates"})）`
        : "")
      + "。",
    )
    if (input.time) {
      const range = input.time.range_text ?? [input.time.start, input.time.end].filter(Boolean).join("~")
      const basis = input.time.basis ? `（${input.time.basis}）` : ""
      parts.push(`time=${range || "未指定"}${input.time.grain ? `/${input.time.grain}` : ""}${basis}，生成 SQL 时须落实时间过滤与时间字段选择。`)
    }
    const warningCodes = input.warnings
      .map(item => item.code)
      .filter((code, index, list) => Boolean(code) && list.indexOf(code) === index)
    if (warningCodes.length > 0) {
      parts.push(`告警：${warningCodes.join("、")}；受限/缺失时不得编造 etl_sql、字段、维度或公式，并在「假设与限制」用业务语言说明。`)
    }
    parts.push(
      "下一步：核对 fields / constraints（含 query_requirements / data_profile 等透传字段）/ metrics，优先使用其中的分区过滤模板与数据覆盖信息，生成只读 SQL 调用 data_run_sql；仅当 truncated 标记或确实缺少证据时按需调用 data_get_detail（默认不调用）。",
    )
  }
  parts.push(
    input.remainingResolveAttempts > 0
      ? `当前第 ${input.round}/${MAX_WORKFLOW_ROUNDS} 轮，本轮还可调用 data_resolve_metrics ${input.remainingResolveAttempts} 次。`
      : "本轮 data_resolve_metrics 调用次数已用完，不得重试；请基于已有 Top 表继续校验或向用户澄清。",
  )
  return truncateText(parts.join(""), MAX_INSTRUCTION_SUMMARY_CHARS, TRUNCATED_MARKER)
}

function renderResolveSummary(args: unknown, value: unknown): RenderPart[] {
  const envelope = asRecord(value)
  if (!envelope || envelope.ok !== true) return renderJson(value)
  const data = asRecord(envelope.data)
  if (!data) return renderJson(value)
  const argsRecord = asRecord(args) ?? {}
  const rawKeywords = Array.isArray(data.keywords)
    ? data.keywords
    : Array.isArray(argsRecord.keywords) ? argsRecord.keywords : []
  const keywords = rawKeywords
    .filter((group): group is unknown[] => Array.isArray(group))
    .map(group => group.filter((term): term is string => typeof term === "string"))
  const question = typeof argsRecord.question === "string" ? argsRecord.question : ""
  const topTables = Array.isArray(data.top_tables) ? data.top_tables : []
  const candidates = Array.isArray(data.candidate_resources) ? data.candidate_resources : []
  const artifact = asRecord(data.top_table_artifact)
  const warnings = Array.isArray(data.warnings) ? data.warnings : []
  const time = asRecord(data.time)

  const build = (opts: {
    candidatePerType: number
    candidateTotal: number
    relatedMax: number
    artifactBudget: number
    instructionMax: number
    topTablesMax: number
  }): { summary: Record<string, unknown>; sections: string[] } => {
    const sections: string[] = []
    const mark = (section: string) => {
      if (section && !sections.includes(section)) sections.push(section)
    }
    const limitedCandidates = limitCandidates(candidates, opts.candidatePerType, opts.candidateTotal)
    if (limitedCandidates.length < candidates.length) mark("candidate_resources")
    const limitedTopTables = topTables.slice(0, opts.topTablesMax)
    if (limitedTopTables.length < topTables.length) mark("top_tables")
    const topResult = summarizeTopTablesForModel(limitedTopTables, opts.relatedMax)
    if (topResult.truncatedRelated) mark("top_tables.related_tables")
    let compactTopArtifact: unknown = null
    if (artifact) {
      const compact = compactArtifact(artifact as unknown as TableArtifact, {
        question,
        keywords,
        budgetChars: opts.artifactBudget,
        sectionPrefix: "top_table_artifact",
      })
      compactTopArtifact = compact.artifact
      for (const section of compact.truncatedSections) mark(section)
    }
    const fullInstruction = buildInstructionSummary({
      topTables: topTables as AskDataTableSummaryVO[],
      topTableArtifact: artifact as unknown as TableArtifact | null,
      warnings: warnings as AskDataWarningVO[],
      ...(time ? { time: time as AskDataTimeVO } : {}),
      remainingResolveAttempts: typeof data.remainingResolveAttempts === "number" ? data.remainingResolveAttempts : 0,
      round: typeof data.round === "number" ? data.round : 1,
      candidateTotal: candidates.length,
      candidateShown: limitedCandidates.length,
    })
    const instruction = truncateText(fullInstruction, opts.instructionMax, TRUNCATED_MARKER)
    if (instruction.length < fullInstruction.length) mark("instruction")
    const summary: Record<string, unknown> = {
      ok: true,
      stage: typeof data.stage === "string" ? data.stage : "resolve",
      ...(data.publishVersion !== undefined ? { publishVersion: data.publishVersion } : {}),
      ...(data.datasource !== undefined ? { datasource: data.datasource } : {}),
      keywords,
      ...(time ? { time } : {}),
      warnings,
      top_tables: topResult.tables,
      ...(limitedTopTables.length < topTables.length ? { top_tables_total: topTables.length } : {}),
      candidate_resources_summary: {
        total: candidates.length,
        by_type: countCandidateTypes(candidates),
      },
      candidate_resources: limitedCandidates,
      top_table_artifact: compactTopArtifact,
      has_top_table_artifact: data.has_top_table_artifact ?? artifact !== null,
      ...(data.round !== undefined ? { round: data.round } : {}),
      ...(data.maxRounds !== undefined ? { maxRounds: data.maxRounds } : {}),
      ...(data.resolveAttempt !== undefined ? { resolveAttempt: data.resolveAttempt } : {}),
      ...(data.maxResolveAttempts !== undefined ? { maxResolveAttempts: data.maxResolveAttempts } : {}),
      ...(data.remainingResolveAttempts !== undefined ? { remainingResolveAttempts: data.remainingResolveAttempts } : {}),
      instruction,
    }
    return { summary, sections }
  }
  const attachTruncated = (built: { summary: Record<string, unknown>; sections: string[] }) => {
    if (built.sections.length > 0) built.summary.truncated = buildTruncatedResolve(built.sections)
    return built.summary
  }
  const budget = SUMMARY_BUDGETS.resolve
  let opts: {
    candidatePerType: number
    candidateTotal: number
    relatedMax: number
    artifactBudget: number
    instructionMax: number
    topTablesMax: number
  } = {
    candidatePerType: MAX_CANDIDATE_RESOURCES_PER_TYPE,
    candidateTotal: MAX_CANDIDATE_RESOURCES_TOTAL,
    relatedMax: MAX_RELATED_TABLES_PER_TABLE,
    artifactBudget: SUMMARY_BUDGETS.tableArtifact,
    instructionMax: MAX_INSTRUCTION_SUMMARY_CHARS,
    topTablesMax: topTables.length,
  }
  let summary = attachTruncated(build(opts))
  const tightening = [
    { candidatePerType: 15, candidateTotal: 60, relatedMax: 2, artifactBudget: 5_000, instructionMax: 1_500, topTablesMax: 10 },
    { candidatePerType: 10, candidateTotal: 40, relatedMax: 2, artifactBudget: 4_000, instructionMax: 1_200, topTablesMax: 10 },
    { candidatePerType: 6, candidateTotal: 25, relatedMax: 1, artifactBudget: 3_200, instructionMax: 1_000, topTablesMax: 8 },
    { candidatePerType: 3, candidateTotal: 12, relatedMax: 1, artifactBudget: 2_400, instructionMax: 800, topTablesMax: 6 },
    { candidatePerType: 1, candidateTotal: 5, relatedMax: 1, artifactBudget: 1_800, instructionMax: 500, topTablesMax: 4 },
    { candidatePerType: 0, candidateTotal: 0, relatedMax: 1, artifactBudget: 1_200, instructionMax: 300, topTablesMax: 3 },
    { candidatePerType: 0, candidateTotal: 0, relatedMax: 1, artifactBudget: 800, instructionMax: 120, topTablesMax: 2 },
  ]
  for (const next of tightening) {
    if (jsonLength(summary) <= budget) break
    opts = { ...opts, ...next }
    summary = attachTruncated(build(opts))
  }
  return renderJson(summary)
}

export function createResolveTools(config?: Record<string, unknown>) {
  return [
    defineTool<Record<string, unknown>>({
      name: "data_resolve_metrics",
      description: [
        "第 1 步（关键词检索语义规约资源 + Top 表摘要 + top-1 表上下文）：把用户问题拆成最小粒度关键词组 keywords（与可选 question、time），提交 POST /semspec/ask-data/search（请求体 {question?, keywords, time?, top_k_tables?, publish_version?}），返回 top_tables（7 键摘要：asset_id / table / layer / comment / score / matched_keywords / related_tables）、candidate_resources（含 name）、top_table_artifact（排名第 1 张表的 TableArtifact：fields / etl_sql / quality_sql / constraints / metrics，可能为 null）与 warnings。",
        "related_tables 为各 Top 表一跳可关联表（含维度表），每项 7 键：asset_id / table / layer / table_kind / comment / relation_types（foreign_key / lineage）/ join_keys（[{local_fields, related_fields}]，仅外键关系提供，local_fields 属当前 Top 表、related_fields 属关联表；血缘关系为 []）；受数据权限与禁访分层过滤；无则 []。需要使用 related_tables 中的表时调用 data_get_table_context（table_asset_ids 传其 asset_id 或 tables 传其 库.表），仍受单轮 2 次 / 累计 3 张表限制；related_tables 不含表上下文，不得未拉取上下文就引用其字段，join 条件须在表上下文中核对，不得凭空编造。",
        "keywords 生成规则（必须遵守）：keywords 为关键词组数组，每组是最小词数组（每组 1–8 个最小词，最多 16 组）：单业务词如 [\"支付方式\"]、[\"评分\"]；组合业务短语拆成最小词并用邻近匹配，如 有效订单 → [\"有效\",\"订单\"]、客户所在州 → [\"客户\",\"州\"]、订单占比 → [\"订单\",\"占比\"]、下单时间 → [\"下单\",\"时间\"]；剔除时间词（2018下半年、按月等放 time）、泛词（数据/指标/查询/统计/明细/信息/表/字段等）、停用词与纯标点；单字词（如“州”）不能单独成组，必须与同组其他词组合；不要输出 query_slots，也不要输出 assetId。",
        "time 为可选时间条件 {range_text, start, end, grain, basis}：start/end 为 yyyy-MM-dd 且 start<=end，grain ∈ day/month/none；basis 记录时间口径（如“订单下单时间”）。time 不参与关键词匹配，供生成 SQL 时选择时间范围与时间字段。",
        "top_k_tables 取值 1–10（建议 5，缺省 5）；同一轮最多调用 3 次，每次成功检索会覆盖本轮旧 Top 表与表上下文快照并清空旧校验结论；若结果不符合需求，可调整 keywords/time/question 后重试。",
        "复合/多步问题必须拆成多个子问题分别调用本工具（每次只带该子问题的 keywords/question/time），不要把全部业务词合并成一次检索（合并检索往往只能命中低层明细表）；单轮最多 3 次，按子问题数量规划（2 个子问题用 2 次，保留 1 次调整重试）；每次返回的 top_tables 与 top_table_artifact 均保留，新的检索会重置当前轮表上下文快照。",
        "选用 top-1 表直接使用 top_table_artifact，禁止再调用 data_get_table_context；选用第 2 张及以后的表、或需要 etl_sql 上游表 / materialized_tables / fallback_table 的上下文时，调用 data_get_table_context（单轮最多额外 2 次、累计最多 3 张表，含 top-1）。",
        "后续 data_run_sql（内置校验门禁）：只需传 sql 与可选 expectations；服务端按 SQL 表达式自动推断标准指标并自动收集适用清洗规则，无需传指标/清洗规则等资产 ID；若返回 optimizedSql 且与提交 SQL 不同，必须强制使用优化后的 SQL。",
      ].join("\n"),
      parameters: objSchema(
        {
          question: {
            type: "string",
            description: "原始用户问题（trim 后 ≤512 字符，始终建议传；用于理解业务语义、限定词与生成 SQL）",
          },
          keywords: {
            ...arrayOf(arrayOf(str)),
            description: "最小粒度关键词组数组（必填，1–16 组，每组 1–8 个最小词）：如 [[\"评分\"],[\"订单\",\"占比\"],[\"下单\",\"时间\"]]；时间词不放入，放 time",
          },
          time: {
            type: "object",
            description: "时间条件（可选）：不参与关键词匹配，用于生成 SQL 时的时间范围与时间字段依据",
            properties: {
              range_text: { type: "string", description: "原始时间描述（如 2018下半年）" },
              start: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
              end: { type: "string", description: "ISO 日期 yyyy-MM-dd" },
              grain: { type: "string", enum: ["day", "month", "none"], description: "期望时间粒度，缺省 none" },
              basis: { type: "string", description: "时间口径/时间字段依据（如 订单下单时间）" },
            },
          },
          top_k_tables: {
            ...num,
            minimum: 1,
            maximum: MAX_TOP_K_TABLES,
            description: "返回 Top 表数量上限 1–10（建议 5），缺省 5",
          },
        },
        ["keywords"],
      ),
      render: renderResolveSummary,
      concurrencySafe: false,
      execute: async (args, exec) => {
        const { state, runtime, gateway } = dataToolContext(config, exec.agent)
        const selection = requireSessionDatasource(exec.agent)
        const keywords = normalizeKeywords(args.keywords)
        const question = optionalText(args.question, "question", MAX_QUESTION_LENGTH)
        const time = normalizeTime(args.time)
        const topKTables = normalizeTopKTables(args.top_k_tables)

        if (state.exhausted) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_REPAIR_LIMIT,
              round: state.round,
              maxRounds: MAX_WORKFLOW_ROUNDS,
              repairExhausted: true,
              nextAction: `已完成 ${MAX_WORKFLOW_ROUNDS} 轮仍未通过 SQL 校验，必须停止自动重试，把 issues 与缺失来源交还用户确认口径后再试。`,
            },
            error: {
              code: ErrCodes.E_REPAIR_LIMIT,
              message: `问数流程已用完 ${MAX_WORKFLOW_ROUNDS} 轮，请停止自动重试并交还用户确认`,
            },
          }
        }
        if (state.resolveAttempts >= MAX_RESOLVE_ATTEMPTS) {
          return {
            ok: false,
            data: {
              ok: false,
              stage: "resolve",
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              round: state.round,
              attempts: state.resolveAttempts,
              limit: MAX_RESOLVE_ATTEMPTS,
              resolveExhausted: true,
              nextAction: `本轮已调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，不得继续重试；请使用已返回 Top 表继续生成 SQL 并校验，或向用户澄清/说明缺失来源。`,
            },
            error: {
              code: ErrCodes.E_METRIC_RESOLVE_LIMIT,
              message: `当前轮最多调用 data_resolve_metrics ${MAX_RESOLVE_ATTEMPTS} 次，已达上限`,
            },
          }
        }

        const requested = requestedVersion(exec.agent, state, runtime)
        const request: AskDataSearchRequestVO = {
          ...(question ? { question } : {}),
          keywords,
          ...(time ? { time } : {}),
          top_k_tables: topKTables,
          ...(typeof requested === "number" ? { publish_version: requested } : {}),
        }
        const response: AskDataSearchResponseVO = await gateway.client.searchAskData(request)
        state.resolveAttempts += 1

        const responseVersion = typeof response.publish_version === "number" ? response.publish_version : requested
        const discovered = rememberDiscoveredVersion(exec.agent, state, runtime, responseVersion, requested)
        const publishVersion = typeof discovered === "number" ? discovered : responseVersion
        if (typeof publishVersion !== "number") {
          throw new ToolFailure(ErrCodes.SEMSPEC_BACKEND_ERROR, "POST /semspec/ask-data/search 未返回 publish_version")
        }

        const topTables = parseTopTables(response.top_tables)
        const candidateResources = parseCandidateResources(response.candidate_resources)
        const topTableArtifact = parseArtifact(response.top_table_artifact)
        const warnings = parseWarnings(response.warnings)

        state.resolution = {
          publishVersion,
          keywords,
          ...(time ? { time } : {}),
          topTables,
          candidateResources,
          topTableArtifact,
          warnings,
        }
        // 表上下文基线：仅含 top-1 内嵌 artifact（若有），计数与缺失/告警清零。
        state.tableContext = resetTableContextForResolution(state.resolution)
        // 新的检索结果意味着旧的 SQL 校验结论不再适用。
        state.validation = undefined

        const remainingResolveAttempts = Math.max(0, MAX_RESOLVE_ATTEMPTS - state.resolveAttempts)
        const instruction = buildInstruction({
          topTables,
          candidateResources,
          topTableArtifact,
          warnings,
          ...(time ? { time } : {}),
          remainingResolveAttempts,
          round: state.round,
        })
        return ok({
          ok: true,
          stage: "resolve",
          publishVersion,
          datasource: selection.name,
          keywords,
          ...(time ? { time } : {}),
          warnings,
          top_tables: topTables,
          candidate_resources: candidateResources,
          top_table_artifact: topTableArtifact,
          has_top_table_artifact: topTableArtifact !== null,
          round: state.round,
          maxRounds: MAX_WORKFLOW_ROUNDS,
          resolveAttempt: state.resolveAttempts,
          maxResolveAttempts: MAX_RESOLVE_ATTEMPTS,
          remainingResolveAttempts,
          instruction,
        })
      },
    }),
  ]
}
