/**
 * DDL 语义候选列识别。
 *
 * 实体阶段原本只看表级信息，导致模型看不到状态、唯一业务标识、地理与时间列；
 * 自检却在最后才提示“缺少枚举/归并/地理/时间概念”。这里把同一套识别结果
 * 同时用于：
 * - onto-stage-context 的实体阶段候选提示（只暴露少量语义列，不展开全量字段）；
 * - onto-check-model 的覆盖诊断。
 *
 * 仅做高置信词法/注释启发，最终是否提升为业务概念由模型判断。
 */
import type { DdlContextTable, ModelSpecEnumIndividual } from "./model-spec"

/**
 * 语义信号词根配置。业务侧只追加词根，不覆盖通用结构规则；
 * 默认词表不包含任何具体数据集的列名。
 */
export interface SemanticSignalLexicon {
  enumColumnTokens?: string[]
  geoColumnTokens?: string[]
  identityColumnTokens?: string[]
  measureColumnTokens?: string[]
  enumCommentHints?: string[]
  geoCommentHints?: string[]
}

/** 默认只保留跨行业结构词根，具体行业词根由调用方注入。 */
export const DEFAULT_SEMANTIC_SIGNAL_LEXICON: Required<SemanticSignalLexicon> = {
  enumColumnTokens: [
    "status", "state", "type", "kind", "method", "channel", "category",
    "level", "grade", "gender", "flag", "mode", "class", "tier", "group",
  ],
  geoColumnTokens: [
    "zip", "zipcode", "zip_code", "postal", "postal_code", "postcode",
    "city", "province", "country", "region", "district",
    "latitude", "longitude", "lat", "lng", "lon",
  ],
  identityColumnTokens: ["unique_id", "natural_key", "business_key", "_uk"],
  measureColumnTokens: [
    "sequential", "seq", "_no", "number", "qty", "quantity", "count", "amount",
    "value", "score", "length", "weight", "height", "width", "price",
    "latitude", "longitude", "lat", "lng", "lon",
  ],
  enumCommentHints: ["状态", "类型", "枚举", "标志", "分类", "等级"],
  geoCommentHints: ["邮编", "城市", "州", "省", "国家", "地区", "区域", "纬度", "经度", "坐标"],
}

const TEMPORAL_COLUMN = /(_at|_date|_time|timestamp|datetime)$/i
/** 码表/翻译表本身已经是参考实体，不再要求把类别等列提升成枚举个体。 */
const REFERENCE_TABLE = /(category|dict|lookup|translation|enum|_code$|_codes$)/i
/** 数值列即使注释出现“类型/方式”也不应被提升为枚举。 */
const NUMERIC_COLUMN_TYPE = /\b(int|integer|bigint|smallint|tinyint|decimal|numeric|double|float|real|number|long|short)\b/i
/** “取值：a、b”是明确的枚举取值说明；与普通“取值”描述区分。 */
const ENUM_VALUE_ASSIGNMENT = /取值\s*[:：]/

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const nonEmpty = (tokens: string[] | undefined): string[] =>
  (tokens ?? []).map((token) => token.trim()).filter(Boolean)

const mergeTokens = (base: string[], extra?: string[]): string[] =>
  [...new Set([...base, ...nonEmpty(extra)])]

const anyToken = (tokens: string[]): RegExp =>
  new RegExp(`(^|_)(${tokens.map(escapeRegExp).join("|")})($|_)`, "i")

const suffixToken = (tokens: string[]): RegExp =>
  new RegExp(`(${tokens.map(escapeRegExp).join("|")})$`, "i")

const hint = (tokens: string[]): RegExp =>
  new RegExp(`(${tokens.map(escapeRegExp).join("|")})`)

export interface SemanticSignalRules {
  enumColumn: RegExp
  geoColumn: RegExp
  identityColumn: RegExp
  measureColumn: RegExp
  referenceTable: RegExp
  enumComment: RegExp
  geoComment: RegExp
  numericType: RegExp
}

const EMPTY_LEXICON: SemanticSignalLexicon = {}
const RULES_CACHE = new WeakMap<SemanticSignalLexicon, SemanticSignalRules>()

/** 合并默认词表与业务词表并编译；同一 lexicon 对象只编译一次。 */
export function semanticSignalRules(
  lexicon: SemanticSignalLexicon = EMPTY_LEXICON,
): SemanticSignalRules {
  const cached = RULES_CACHE.get(lexicon)
  if (cached) return cached

  const rules: SemanticSignalRules = {
    enumColumn: anyToken(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.enumColumnTokens, lexicon.enumColumnTokens)),
    geoColumn: anyToken(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.geoColumnTokens, lexicon.geoColumnTokens)),
    identityColumn: suffixToken(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.identityColumnTokens, lexicon.identityColumnTokens)),
    measureColumn: suffixToken(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.measureColumnTokens, lexicon.measureColumnTokens)),
    referenceTable: REFERENCE_TABLE,
    enumComment: hint(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.enumCommentHints, lexicon.enumCommentHints)),
    geoComment: hint(mergeTokens(DEFAULT_SEMANTIC_SIGNAL_LEXICON.geoCommentHints, lexicon.geoCommentHints)),
    numericType: NUMERIC_COLUMN_TYPE,
  }
  RULES_CACHE.set(lexicon, rules)
  return rules
}

export const DEFAULT_SEMANTIC_SIGNAL_RULES = semanticSignalRules()

export interface SemanticColumn {
  name: string
  fieldAssetId: string
  comment?: string
}

export interface TableSemanticSignals {
  /** 状态/方式/类别等疑似枚举列（已排除地理 state 与外键列）。 */
  enumColumns: SemanticColumn[]
  /** 地址/区域/坐标等地理列。 */
  geoColumns: SemanticColumn[]
  /** 跨记录识别同一主体的稳定业务标识列。 */
  identityColumns: SemanticColumn[]
  /** 时间/日期列；两列以上通常意味着可拆出过程概念。 */
  temporalColumns: SemanticColumn[]
  /** 声明外键列；外键指向的参考实体不再重复提升为枚举。 */
  foreignKeyColumns: string[]
  /** 表名本身像码表/翻译表。 */
  referenceTable: boolean
}

export function detectTableSemanticSignals(
  table: DdlContextTable,
  rules: SemanticSignalRules = DEFAULT_SEMANTIC_SIGNAL_RULES,
): TableSemanticSignals {
  const enumColumns: SemanticColumn[] = []
  const geoColumns: SemanticColumn[] = []
  const identityColumns: SemanticColumn[] = []
  const temporalColumns: SemanticColumn[] = []
  const foreignKeyColumns = new Set<string>()

  for (const constraint of table.constraints ?? []) {
    if (!/FOREIGN_KEY/i.test(constraint.type ?? constraint.name ?? "") && !constraint.refTable) continue
    for (const column of constraint.columns ?? []) foreignKeyColumns.add(column.toLowerCase())
  }

  for (const column of table.columns ?? []) {
    const name = (column.name ?? "").trim()
    if (!name) continue
    const comment = column.comment ?? ""
    const entry: SemanticColumn = {
      name,
      fieldAssetId: column.fieldAssetId,
      ...(comment ? { comment } : {}),
    }
    const geoLike =
      (rules.geoColumn.test(name) || rules.geoComment.test(comment)) && !/状态|status/i.test(comment)
    if (geoLike) {
      geoColumns.push(entry)
      continue
    }
    // 显式枚举列名即使类型是数值也保留；仅凭注释判断时排除数值度量列。
    const enumByName = rules.enumColumn.test(name)
    const enumByComment =
      (rules.enumComment.test(comment) || ENUM_VALUE_ASSIGNMENT.test(comment)) &&
      !rules.measureColumn.test(name) &&
      !rules.numericType.test(column.type ?? "")
    if (enumByName || enumByComment) {
      enumColumns.push(entry)
    }
    if (rules.identityColumn.test(name)) identityColumns.push(entry)
    if (TEMPORAL_COLUMN.test(name) || /date|time|timestamp/i.test(column.type ?? "")) {
      temporalColumns.push(entry)
    }
  }

  return {
    enumColumns,
    geoColumns,
    identityColumns,
    temporalColumns,
    foreignKeyColumns: [...foreignKeyColumns],
    referenceTable: rules.referenceTable.test(table.tableName),
  }
}

/**
 * 从列注释中提取明确枚举值。
 *
 * 只接受“取值：a（中文）、b（中文）”或逗号/顿号分隔的成组编码；
 * 注释没有列出取值时返回空数组，绝不为了通过校验编造个体。
 */
export function enumIndividualsFromComment(comment: string | null | undefined): ModelSpecEnumIndividual[] {
  if (!comment) return []
  const text = comment.replace(/\s+/g, " ").trim()
  const marker = /(?:取值|可选值|枚举值)(?:为|包括|如下)?\s*[:：]?/i.exec(text)
  if (!marker) return []
  const tail = text.slice((marker.index ?? 0) + marker[0].length)
  const stop = tail.search(/[；;。]/)
  const segment = (stop >= 0 ? tail.slice(0, stop) : tail).trim()
  // “取值 0.85~6735”“取值范围 1-5”是观测/允许区间，不是枚举列表。
  if (/^(?:范围)?\s*[-+]?\d+(?:\.\d+)?\s*(?:~|～|至|到|-{1,2})\s*[-+]?\d/.test(segment)
    || /^(?:范围|区间|介于)/.test(segment)) return []
  const assignments = segment.matchAll(/(?:^|[、,，;；\s])([a-z0-9_]{1,40})\s*(?:=|[:：])\s*([^、,，;；]{1,40})/gi)
  const individuals: ModelSpecEnumIndividual[] = []
  const seen = new Set<string>()
  for (const match of assignments) {
    const raw = match[1]
    const label = match[2]?.trim()
    if (!raw || !label) continue
    const code = raw.trim().toLowerCase()
    if (!code || seen.has(code)) continue
    if (/^(the|and|or|for|value|values|unknown|null)$/.test(code)) continue
    seen.add(code)
    individuals.push({
      code,
      label: label.replace(/[。.].*$/, "").trim() || code,
      ...(/取消|不可用|终态|作废|失败/.test(label) ? { terminal: true } : {}),
    })
  }
  if (individuals.length >= 2) return individuals

  // 兼容 created（已创建）、delivered（已送达）这类没有等号的枚举说明。
  individuals.length = 0
  seen.clear()
  const tokens = segment.match(/(?<![a-z0-9_])[a-z0-9][a-z0-9_]{0,39}(?=\s*[（(]|[、,，/]|\s|$)/gi) ?? []
  let cursor = 0
  for (const raw of tokens) {
    const code = raw.trim().toLowerCase()
    if (!code || seen.has(code)) continue
    if (code.length > 40 || /^(the|and|or|for|value|values|unknown|null)$/.test(code)) continue
    seen.add(code)
    const at = segment.toLowerCase().indexOf(raw.toLowerCase(), cursor)
    cursor = at + raw.length
    const rest = segment.slice(cursor)
    const labelMatch = /^\s*[（(]([^）)]{1,40})[）)]/.exec(rest)
    individuals.push({
      code,
      label: labelMatch?.[1]?.trim() || code,
      ...(/取消|不可用|终态|作废|失败/.test(labelMatch?.[1] ?? "") ? { terminal: true } : {}),
    })
  }
  return individuals.length >= 2 ? individuals : []
}
