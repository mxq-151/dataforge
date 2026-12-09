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

const ENUM_COLUMN = /(^|_)(status|state|type|kind|method|channel|category|level|grade|gender|flag|mode|class|tier|group)($|_)/i
const ENUM_COMMENT = /(状态|类型|取值\s*[:：]|枚举|标志|分类|等级)/
const GEO_COLUMN = /(^|_)(zip|zipcode|zip_code|postal|postal_code|postcode|cep|city|state|province|country|region|district|latitude|longitude|lat|lng|lon)($|_)/i
const GEO_COMMENT = /(邮编|城市|州|省|国家|地区|区域|纬度|经度|坐标)/
const IDENTITY_COLUMN = /(unique_id|_uk|natural_key|business_key)$/i
const TEMPORAL_COLUMN = /(_at|_date|_time|timestamp|datetime)$/i
/** 顺序号、数量、金额、评分等也可能在注释里出现“方式/类型”，不应误判为枚举。 */
const ORDINAL_OR_MEASURE = /(sequential|seq|_no|number|qty|quantity|count|amount|value|score|length|lenght|weight|height|width|price|freight|installments|latitude|longitude|lat|lng|lon)$/i
/** 码表/翻译表本身已经是参考实体，不再要求把类别等列提升成枚举个体。 */
const REFERENCE_TABLE = /(category|dict|lookup|translation|enum|_code$|_codes$)/i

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

export function detectTableSemanticSignals(table: DdlContextTable): TableSemanticSignals {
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
      (GEO_COLUMN.test(name) || GEO_COMMENT.test(comment)) && !/状态|status/i.test(comment)
    if (geoLike) {
      geoColumns.push(entry)
      continue
    }
    if (ENUM_COLUMN.test(name) || (ENUM_COMMENT.test(comment) && !ORDINAL_OR_MEASURE.test(name))) {
      enumColumns.push(entry)
    }
    if (IDENTITY_COLUMN.test(name)) identityColumns.push(entry)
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
    referenceTable: REFERENCE_TABLE.test(table.tableName),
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
  const tokens = segment.match(/[a-z][a-z0-9_]*(?=\s*[（(]|[、,，/]|\s|$)/gi) ?? []
  const individuals: ModelSpecEnumIndividual[] = []
  const seen = new Set<string>()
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
