/**
 * 模型可见摘要工具（P1 双通道摘要公共库）：
 * - 字符预算裁剪与截断标记；
 * - TableArtifact 紧凑化（fields/constraints 透传、metrics 相关性 TopN、etl_sql 锚点摘要、quality_sql 规则摘要）；
 * - 合法的 lossless JSON 文本渲染（无 undefined/NaN）。
 *
 * 仅作用于 output.render 生成的模型可见文本；canonical 返回值与 state 快照保持完整不变。
 */
import type { TableArtifact } from "../../core/gateway/client"

export const SUMMARY_BUDGETS = {
  resolve: 20_000,
  tableArtifact: 6_000,
  tableContext: 18_000,
  runSql: 8_000,
  present: 1_000,
  hints: 2_000,
  resolveInstruction: 2_000,
} as const

export const TRUNCATED_MARKER = "…[truncated]"
export const ETL_TRUNCATED_MARKER = "\n-- ...[truncated]"
export const ETL_SQL_MAX_CHARS = 2_000
export const QUALITY_SQL_MAX_CHARS = 1_000
export const MAX_METRICS_IN_SUMMARY = 5

export interface RenderPart {
  type: string
  text?: string
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function stringifyLossless(value: unknown): string {
  const text = JSON.stringify(value)
  return text === undefined ? "null" : text
}

export function renderJson(value: unknown): RenderPart[] {
  return [{ type: "text", text: stringifyLossless(value) }]
}

export function jsonLength(value: unknown): number {
  return stringifyLossless(value).length
}

/** 按字符预算裁剪文本；超长时尾部替换为截断标记。 */
export function truncateText(text: string, maxChars: number, marker: string = TRUNCATED_MARKER): string {
  const source = String(text ?? "")
  if (maxChars <= 0) return ""
  if (source.length <= maxChars) return source
  if (marker.length >= maxChars) return marker.slice(0, maxChars)
  return source.slice(0, maxChars - marker.length) + marker
}

export interface EtlSqlSummary {
  text: string
  truncated: boolean
  originalChars: number
}

const ETL_ANCHOR_PATTERN = /@(entity|layer|metric|metric-time|metric-use|cleaning|quality)\b/
const ETL_HEADER_MAX_LINES = 40

/** etl_sql 摘要：≤maxChars 原样；超长时保留头部注释 + 锚点行，并截断到 maxChars。 */
export function summarizeEtlSql(sqlInput: unknown, maxChars: number = ETL_SQL_MAX_CHARS): EtlSqlSummary {
  const sql = typeof sqlInput === "string" ? sqlInput : ""
  if (!sql) return { text: "", truncated: false, originalChars: 0 }
  if (sql.length <= maxChars) return { text: sql, truncated: false, originalChars: sql.length }
  const lines = sql.split(/\r?\n/)
  const picked: string[] = []
  const seen = new Set<string>()
  const push = (line: string) => {
    const cleaned = line.replace(/\s+$/, "")
    const key = cleaned.trim()
    if (!key || seen.has(key)) return
    seen.add(key)
    picked.push(cleaned.trim())
  }
  // 头部注释块（跳过起始空行）
  let headerLines = 0
  let headerStarted = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      if (!headerStarted) continue
      headerLines += 1
      if (headerLines >= ETL_HEADER_MAX_LINES) break
      continue
    }
    const isComment = trimmed.startsWith("--")
      || trimmed.startsWith("/*")
      || trimmed.startsWith("*")
      || trimmed.startsWith("//")
      || trimmed.startsWith("#")
    if (!isComment) break
    headerStarted = true
    push(line)
    headerLines += 1
    if (headerLines >= ETL_HEADER_MAX_LINES) break
  }
  // 锚点行（全文任意位置）
  for (const line of lines) {
    if (ETL_ANCHOR_PATTERN.test(line)) push(line)
  }
  let text = picked.join("\n")
  if (!text) text = sql.slice(0, maxChars)
  if (text.length + ETL_TRUNCATED_MARKER.length > maxChars) {
    text = truncateText(text, maxChars, ETL_TRUNCATED_MARKER)
  } else {
    text += ETL_TRUNCATED_MARKER
  }
  return { text, truncated: true, originalChars: sql.length }
}

const QUALITY_KNOWN_KEYS = [
  "rule_code",
  "code",
  "name",
  "rule_name",
  "severity",
  "threshold",
  "action",
  "description",
  "target",
  "dimension",
  "category",
] as const

function compactQualityRule(item: unknown, index: number): Record<string, unknown> {
  const record = asRecord(item)
  if (!record) {
    if (typeof item === "string" && item.trim()) {
      return { rule_code: truncateText(item.trim(), 160), sql_chars: item.length }
    }
    return { rule_code: `rule-${index + 1}` }
  }
  const out: Record<string, unknown> = {}
  for (const key of QUALITY_KNOWN_KEYS) {
    if (!(key in record) || record[key] === undefined) continue
    const value = record[key]
    if (typeof value === "string") out[key] = truncateText(value, 160)
    else if (typeof value === "number" || typeof value === "boolean" || value === null) out[key] = value
    else if (Array.isArray(value)) out[key] = value.slice(0, 5).map(entry => typeof entry === "string" ? truncateText(entry, 80) : entry)
    else out[key] = truncateText(stringifyLossless(value), 160)
  }
  if (typeof record.rule_code !== "string" && typeof record.code !== "string") {
    const fallback = typeof record.ruleCode === "string" && record.ruleCode.trim() ? record.ruleCode.trim() : `rule-${index + 1}`
    out.rule_code = fallback
  }
  const sql = typeof record.sql === "string" ? record.sql : ""
  if (sql) {
    out.sql_chars = sql.length
    const anchor = sql.split(/\r?\n/).find(line => /@quality\b/.test(line))
    if (anchor) out.sql_anchor = truncateText(anchor.trim(), 160)
  }
  return out
}

function shrinkQualityRule(rule: Record<string, unknown>, maxChars: number): Record<string, unknown> {
  const out = { ...rule }
  for (const cap of [80, 48, 24, 8, 0]) {
    if (jsonLength([out]) <= maxChars) return out
    for (const [key, value] of Object.entries(out)) {
      if (typeof value === "string") out[key] = cap === 0 ? "" : truncateText(value, cap)
    }
  }
  const rawCode = typeof out.rule_code === "string" ? out.rule_code : typeof out.code === "string" ? out.code : ""
  for (const cap of [Math.max(1, maxChars - 30), 16, 4, 1]) {
    const candidate = { rule_code: truncateText(rawCode, Math.max(1, cap)) }
    if (jsonLength([candidate]) <= maxChars) return candidate
  }
  return { rule_code: "" }
}

export interface QualitySqlSummary {
  items: Array<Record<string, unknown>>
  total: number
  truncated: boolean
}

/** quality_sql 摘要：仅保留规则元信息（不含完整 SQL），JSON 长度 ≤ maxChars。 */
export function summarizeQualitySql(value: unknown, maxChars: number = QUALITY_SQL_MAX_CHARS): QualitySqlSummary {
  const list = Array.isArray(value) ? value : []
  const total = list.length
  if (total === 0) return { items: [], total: 0, truncated: false }
  const all = list.map((item, index) => compactQualityRule(item, index))
  let items = [...all]
  let truncated = false
  while (items.length > 1 && jsonLength(items) > maxChars) {
    items = items.slice(0, -1)
    truncated = true
  }
  if (items.length === 1 && jsonLength(items) > maxChars) {
    items = [shrinkQualityRule(items[0], maxChars)]
    truncated = true
  }
  return { items, total, truncated }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string")
}

/** 指标与问题/关键词的相关性评分：匹配 code / name / related_by / from_fields。 */
export function metricRelevance(metric: unknown, question: string, keywords: string[][]): number {
  const record = asRecord(metric)
  if (!record) return 0
  const fields: string[] = []
  if (typeof record.code === "string") fields.push(record.code)
  if (typeof record.name === "string") fields.push(record.name)
  fields.push(...stringList(record.related_by))
  fields.push(...stringList(record.from_fields))
  const normalizedFields = fields.map(field => field.trim().toLowerCase()).filter(Boolean)
  if (normalizedFields.length === 0) return 0
  let score = 0
  const keywordTerms = new Set<string>()
  for (const group of keywords) {
    if (!Array.isArray(group)) continue
    for (const term of group) {
      const text = String(term ?? "").trim().toLowerCase()
      if (text.length >= 2) keywordTerms.add(text)
    }
  }
  for (const term of keywordTerms) {
    for (const field of normalizedFields) {
      if (field.includes(term) || (field.length >= 2 && term.includes(field))) {
        score += 4
        break
      }
    }
  }
  const questionText = question.trim().toLowerCase()
  if (questionText) {
    for (const field of normalizedFields) {
      if (field.length >= 2 && questionText.includes(field)) {
        score += 2
        break
      }
    }
    const tokens = new Set<string>()
    for (const part of questionText.split(/[\s,，。；;、/|()（）?:：!！?？"'“”‘’\-_+]+/)) {
      if (part.length >= 2) tokens.add(part)
    }
    for (const token of tokens) {
      for (const field of normalizedFields) {
        if (field.includes(token) || (field.length >= 2 && token.includes(field))) {
          score += 1
          break
        }
      }
    }
  }
  return score
}

function selectMetrics(metrics: unknown[], question: string, keywords: string[][], maxMetrics: number): unknown[] {
  if (metrics.length === 0 || maxMetrics <= 0) return []
  const scored = metrics.map((metric, index) => ({ metric, index, score: metricRelevance(metric, question, keywords) }))
  const relevant = scored.filter(item => item.score > 0)
  if (relevant.length > 0) {
    relevant.sort((a, b) => b.score - a.score || a.index - b.index)
    return relevant.slice(0, maxMetrics).map(item => item.metric)
  }
  return metrics.slice(0, maxMetrics)
}

function truncateDeepStrings(value: unknown, maxLen: number): unknown {
  if (typeof value === "string") return value.length > maxLen ? truncateText(value, maxLen) : value
  if (Array.isArray(value)) return value.map(item => truncateDeepStrings(item, maxLen))
  const record = asRecord(value)
  if (record) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) out[key] = truncateDeepStrings(item, maxLen)
    return out
  }
  return value
}

/** 对紧凑 artifact 做预算收敛（按优先级裁剪并标记 truncated 段）。 */
function fitCompactArtifactBudget(
  artifact: Record<string, unknown>,
  budgetChars: number,
  mark: (section: string) => void,
): void {
  const len = () => jsonLength(artifact)
  if (len() <= budgetChars) return
  mark("budget")

  // 1) etl_sql 逐级缩短
  if (typeof artifact.etl_sql === "string" && artifact.etl_sql.length > 0) {
    for (const cap of [1200, 600, 240]) {
      if (len() <= budgetChars) return
      const current = typeof artifact.etl_sql === "string" ? artifact.etl_sql : ""
      if (current.length > cap) {
        artifact.etl_sql = truncateText(current, cap, ETL_TRUNCATED_MARKER)
        artifact.etl_sql_truncated = true
        mark("etl_sql")
      }
    }
  }
  // 2) quality_sql 从尾部裁剪
  if (Array.isArray(artifact.quality_sql)) {
    while ((artifact.quality_sql as unknown[]).length > 0 && len() > budgetChars) {
      artifact.quality_sql = (artifact.quality_sql as unknown[]).slice(0, -1)
      artifact.quality_sql_truncated = true
      mark("quality_sql")
    }
  }
  // 3) metrics 数量缩减
  if (Array.isArray(artifact.metrics)) {
    for (const keep of [3, 2, 1, 0]) {
      if (len() <= budgetChars) return
      const metrics = artifact.metrics as unknown[]
      if (metrics.length > keep) {
        artifact.metrics = metrics.slice(0, keep)
        mark("metrics")
      }
    }
  }
  // 4) metric_codes 裁剪
  if (Array.isArray(artifact.metric_codes)) {
    for (const cap of [60, 30, 10]) {
      if (len() <= budgetChars) return
      const codes = artifact.metric_codes as unknown[]
      if (codes.length > cap) {
        artifact.metric_codes = codes.slice(0, cap)
        artifact.metric_codes_truncated = true
        mark("metric_codes")
      }
    }
  }
  // 5) fields 注释缩短与列表裁剪
  if (Array.isArray(artifact.fields)) {
    for (const cap of [80, 40]) {
      if (len() <= budgetChars) return
      artifact.fields = (artifact.fields as unknown[]).map(item => {
        const record = asRecord(item)
        if (!record) return item
        if (typeof record.comment === "string" && record.comment.length > cap) {
          mark("fields")
          return { ...record, comment: truncateText(record.comment, cap) }
        }
        return item
      })
    }
    if (len() > budgetChars) {
      artifact.fields = (artifact.fields as unknown[]).map(item => {
        const record = asRecord(item)
        if (!record) return item
        if (typeof record.comment === "string" && record.comment.length > 0) {
          mark("fields")
          return { ...record, comment: null }
        }
        return item
      })
    }
    for (const cap of [60, 30, 12]) {
      if (len() <= budgetChars) return
      const fields = artifact.fields as unknown[]
      if (fields.length > cap) {
        artifact.fields = fields.slice(0, cap)
        artifact.fields_truncated = true
        mark("fields")
      }
    }
  }
  // 6) warnings 裁剪
  if (Array.isArray(artifact.warnings)) {
    while ((artifact.warnings as unknown[]).length > 0 && len() > budgetChars) {
      artifact.warnings = (artifact.warnings as unknown[]).slice(0, -1)
      mark("warnings")
    }
  }
  // 7) 丢弃大段内容（仍保留指标 code 列表）
  if (len() > budgetChars && Array.isArray(artifact.metrics) && (artifact.metrics as unknown[]).length > 0) {
    artifact.metrics = []
    mark("metrics")
  }
  if (len() > budgetChars && typeof artifact.etl_sql === "string" && artifact.etl_sql.length > 0) {
    artifact.etl_sql = truncateText(artifact.etl_sql, 60, ETL_TRUNCATED_MARKER)
    artifact.etl_sql_truncated = true
    mark("etl_sql")
  }
  if (len() > budgetChars && Array.isArray(artifact.quality_sql) && (artifact.quality_sql as unknown[]).length > 0) {
    artifact.quality_sql = []
    artifact.quality_sql_truncated = true
    mark("quality_sql")
  }
  if (len() > budgetChars && Array.isArray(artifact.metric_codes) && (artifact.metric_codes as unknown[]).length > 0) {
    artifact.metric_codes = []
    mark("metric_codes")
  }
  if (len() > budgetChars && Array.isArray(artifact.fields) && (artifact.fields as unknown[]).length > 0) {
    artifact.fields = []
    artifact.fields_truncated = true
    mark("fields")
  }
  // 8) 极端情况：仅缩短 constraints / data_profile 的长字符串（保留全部键，不删除未知键）
  for (const cap of [160, 60, 20]) {
    if (len() <= budgetChars) return
    if (artifact.constraints !== undefined) {
      artifact.constraints = truncateDeepStrings(artifact.constraints, cap)
      mark("constraints")
    }
    for (const key of ["data_profile", "dataProfile", "comment"]) {
      if (artifact[key] !== undefined) {
        artifact[key] = truncateDeepStrings(artifact[key], cap)
        mark(key)
      }
    }
  }
}

export interface CompactArtifactOptions {
  /** 原始问题（与 keywords 一起用于挑选相关指标） */
  question?: string
  keywords?: string[][]
  maxMetrics?: number
  etlSqlMaxChars?: number
  qualitySqlMaxChars?: number
  /** 紧凑 artifact JSON 的字符预算（可选，超限继续裁剪并记录 truncated） */
  budgetChars?: number
  /** truncated 段名称前缀（如 top_table_artifact / tables.<asset_id>） */
  sectionPrefix?: string
}

export interface CompactArtifactResult {
  artifact: Record<string, unknown>
  truncatedSections: string[]
}

/** TableArtifact 紧凑化（保留 fields/constraints/warnings；metrics 相关 TopN；etl_sql/quality_sql 摘要）。 */
export function compactArtifact(
  input: TableArtifact | Record<string, unknown>,
  options: CompactArtifactOptions = {},
): CompactArtifactResult {
  const source = asRecord(input) ?? {}
  const prefix = options.sectionPrefix ?? ""
  const truncated: string[] = []
  const mark = (section: string) => {
    const key = prefix ? `${prefix}.${section}` : section
    if (!truncated.includes(key)) truncated.push(key)
  }
  const metricsAll = Array.isArray(source.metrics) ? source.metrics : []
  const metricCodes = metricsAll
    .map(item => {
      const record = asRecord(item)
      return typeof record?.code === "string" ? record.code : undefined
    })
    .filter((code): code is string => Boolean(code))
  const maxMetrics = Math.max(0, options.maxMetrics ?? MAX_METRICS_IN_SUMMARY)
  const selectedMetrics = selectMetrics(metricsAll, options.question ?? "", options.keywords ?? [], maxMetrics)
  if (metricsAll.length > selectedMetrics.length) mark("metrics")
  const etlSummary = summarizeEtlSql(source.etl_sql, options.etlSqlMaxChars ?? ETL_SQL_MAX_CHARS)
  if (etlSummary.truncated) mark("etl_sql")
  const qualitySummary = summarizeQualitySql(source.quality_sql, options.qualitySqlMaxChars ?? QUALITY_SQL_MAX_CHARS)
  if (qualitySummary.truncated) mark("quality_sql")
  const fields = Array.isArray(source.fields) ? [...source.fields] : []
  const constraints = source.constraints !== undefined
    ? source.constraints
    : { primary_key: [], unique_keys: [], partition_field: null }
  const warnings = Array.isArray(source.warnings) ? [...source.warnings] : []

  const compact: Record<string, unknown> = {
    asset_id: source.asset_id,
    table: source.table,
    comment: source.comment ?? null,
    layer: source.layer ?? null,
    engine: source.engine ?? null,
    table_kind: source.table_kind ?? null,
    fields,
    constraints,
    warnings,
    ...(source.data_profile !== undefined ? { data_profile: source.data_profile } : {}),
    ...(source.dataProfile !== undefined ? { dataProfile: source.dataProfile } : {}),
    metrics: selectedMetrics,
    metrics_total: metricsAll.length,
    metric_codes: metricCodes,
    etl_sql: etlSummary.text,
    ...(etlSummary.truncated ? { etl_sql_truncated: true, etl_sql_chars: etlSummary.originalChars } : {}),
    quality_sql: qualitySummary.items,
    ...(qualitySummary.truncated ? { quality_sql_truncated: true, quality_sql_total: qualitySummary.total } : {}),
  }
  if (options.budgetChars !== undefined && options.budgetChars > 0) {
    fitCompactArtifactBudget(compact, options.budgetChars, mark)
  }
  return { artifact: compact, truncatedSections: truncated }
}
