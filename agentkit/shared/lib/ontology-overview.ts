/**
 * 本体发布资产 → 数据概况（纯函数，无 IO）。
 *
 * 服务两个消费方：
 * 1. `onto-overview` 工具（对话侧 D1 盘点：有哪些数据/有哪些指标/能分析什么）；
 * 2. 前端「数据概况」卡（暂缓实施，恢复时以本文件逻辑为准做镜像）。
 *
 * 输入是已拉好的发布信息 + 各类型资产清单（**必须含 payload**——中文注释/声明外键/
 * 指标口径都在 payload 里，见 listAssets 的 includePayload），本模块只做收敛：
 * 计数分组 → 结构识别（声明外键优先，字段类型辅助）→ 场景模板 → 缺口提示 → next。
 * 不做 HTTP、不建 run、不落盘。
 *
 * 口径（2026-11-29 实测 publish-3）：
 * - 表/字段 payload 均带中文注释（如「CUSTOMER 客户」「c_acctbal 账户余额」）；
 * - 表 payload 的 foreignKeys 为声明外键（refTable/refFields），是事实/维表识别的权威依据；
 * - 清单接口不传 includePayload 时 payload 为 null，概况会退化成纯计数。
 */
import type { JsonObject } from "./ontology"

// ── 类型 ────────────────────────────────────────────────────────────

export const OVERVIEW_ENTITY_TYPES = [
  "SourceEntity",
  "SourceField",
  "Metric",
  "CleaningRule",
  "QualityRule",
  "BusinessDomain",
] as const

export type OverviewEntityType = (typeof OVERVIEW_ENTITY_TYPES)[number]

export const OVERVIEW_ENTITY_LABELS: Record<OverviewEntityType, string> = {
  SourceEntity: "表",
  SourceField: "字段",
  Metric: "指标",
  CleaningRule: "清洗规则",
  QualityRule: "质检规则",
  BusinessDomain: "业务域",
}

/** 工具层传入的资产记录（只要 assetId 与 payload；payload 允许双包或平铺）。 */
export type OverviewAssetRecord = {
  assetId: string
  payload?: unknown | null
}

/** 某资产类型的清单桶（records 可被工具层按 cap 截断，total 是权威总数）。 */
export type OverviewBucket = {
  entityType: OverviewEntityType
  total: number
  records: OverviewAssetRecord[]
}

export type OverviewAssetBrief = {
  assetId: string
  name: string
  /** payload 中文注释/释义（无则 null）。 */
  comment: string | null
  /** 类型相关一行摘要（列数/主键、口径/计算式、规则类型等；无则 null）。 */
  brief: string | null
}

export type OverviewGroup = {
  entityType: OverviewEntityType
  label: string
  total: number
  truncated: boolean
  items: OverviewAssetBrief[]
}

export type OverviewStructure = {
  /** 一句话结构描述（中文，用注释呈现，不用英文表名裸奔）。 */
  summary: string
  facts: string[]
  dims: string[]
  subjects: string[]
  /** 事实/维表区分是否可信（false = 字段明细被截断，主体与事实未区分）。 */
  reliable: boolean
}

export type OntologyOverview = {
  /** 发布版号不进入概况：调用方（agent）不得把它暴露给 LLM。 */
  publishedAt: string | null
  totalAssets: number
  counts: Array<{ entityType: OverviewEntityType; label: string; total: number }>
  /** 聚焦模式下的类型；null = 全量概况。 */
  focus: OverviewEntityType | null
  groups: OverviewGroup[]
  /** 全量模式且有表资产时给出；聚焦模式为 null。 */
  structure: OverviewStructure | null
  scenarios: string[]
  gaps: string[]
  next: string[]
}

export type OverviewPublishInput = {
  publishedAt?: string | null
}

export type BuildOverviewOptions = {
  /** 聚焦单一类型（单类型盘点，如「有哪些指标」）。 */
  focus?: OverviewEntityType | null
  /** 非聚焦类型名单上限（默认 30）。 */
  itemLimit?: number
  /** 聚焦类型名单上限（默认 50）。 */
  focusItemLimit?: number
}

// ── payload 工具 ────────────────────────────────────────────────────

/** 资产 payload 兼容两种形态：{payload:{...}} 双包（列表接口实测形态）与平铺。 */
export function payloadOf(asset: OverviewAssetRecord): JsonObject {
  const raw = asset.payload
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const outer = raw as JsonObject
  const inner = outer.payload
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as JsonObject
  return outer
}

/** assetId 尾段作为展示名（table:a/b/c/tbl → tbl）。 */
export function nameOfAsset(assetId: string): string {
  const body = assetId.includes(":") ? assetId.slice(assetId.indexOf(":") + 1) : assetId
  const tail = body.slice(body.lastIndexOf("/") + 1)
  return tail || assetId
}

/** 取注释里的中文尾段：「CUSTOMER 客户」→「客户」；无中文返回原注释。 */
export function chineseTail(comment: string | null | undefined): string | null {
  const text = typeof comment === "string" ? comment.trim() : ""
  if (!text) return null
  const runs = text.match(/[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9_]*/g)
  if (!runs || runs.length === 0) return text
  return runs.join("")
}

function fieldOf(payload: JsonObject, keys: string[]): string | null {
  for (const key of keys) {
    const value = payload[key]
    if (typeof value === "string" && value.trim() !== "") return value.trim()
  }
  return null
}

/** 类型相关一行摘要；键名取实际 payload 观测 + 防御性候选（指标类尚无真实样本）。 */
export function briefOf(entityType: OverviewEntityType, payload: JsonObject): string | null {
  switch (entityType) {
    case "SourceEntity": {
      const parts: string[] = []
      const layer = fieldOf(payload, ["layerCode"])
      if (layer) parts.push(`分层 ${layer}`)
      const columns = payload.columnCount
      if (typeof columns === "number") parts.push(`${columns} 列`)
      const pk = payload.keyFields ?? payload.pkColumns
      if (Array.isArray(pk) && pk.length > 0) parts.push(`主键 ${pk.join(", ")}`)
      const domains = payload.businessDomains
      if (Array.isArray(domains) && domains.length > 0) parts.push(`业务域 ${domains.join(", ")}`)
      return parts.length > 0 ? parts.join(" · ") : null
    }
    case "SourceField": {
      const parts: string[] = []
      const type = fieldOf(payload, ["type", "dataType"])
      if (type) parts.push(type)
      const pk = payload.isPrimaryKey === true ? "主键" : null
      if (pk) parts.push(pk)
      return parts.length > 0 ? parts.join(" · ") : null
    }
    case "Metric": {
      const parts: string[] = []
      const definition = fieldOf(payload, ["caliber", "description", "definition", "comment", "remark"])
      if (definition) parts.push(`口径：${definition}`)
      // v1.17：computation 是判别联合对象（{kind, fn|formula, operands}），不是字符串。
      const computation = payload.computation
      if (computation && typeof computation === "object" && !Array.isArray(computation)) {
        const node = computation as JsonObject
        const kind = fieldOf(node, ["kind"])
        const fn = fieldOf(node, ["fn"])
        const formula = fieldOf(node, ["formula"])
        parts.push(`计算：${[kind, fn].filter(Boolean).join("/") || "—"}${formula ? `（${formula}）` : ""}`)
      } else {
        // 历史/防御形态：computation 直接是表达式字符串。
        const raw = typeof payload.computation === "string" ? payload.computation : null
        const formula = raw || fieldOf(payload, ["formula", "expression", "calculation"])
        if (formula) parts.push(`计算式：${formula}`)
      }
      return parts.length > 0 ? parts.join("；") : null
    }
    case "CleaningRule": {
      const parts: string[] = []
      const action = fieldOf(payload, ["action", "actionType"])
      if (action) parts.push(`动作：${action}`)
      const phase = fieldOf(payload, ["phase"])
      if (phase) parts.push(`阶段：${phase}`)
      const target = fieldOf(payload, ["target"])
      if (target) parts.push(`目标：${target}`)
      return parts.length > 0 ? parts.join(" · ") : null
    }
    case "QualityRule": {
      const parts: string[] = []
      const ruleType = fieldOf(payload, ["ruleType"])
      if (ruleType) parts.push(`规则：${ruleType}`)
      const remediation = fieldOf(payload, ["remediation"])
      if (remediation) parts.push(`补救：${remediation}`)
      return parts.length > 0 ? parts.join(" · ") : null
    }
    case "BusinessDomain": {
      const code = fieldOf(payload, ["domainCode", "code"])
      return code ? `域码：${code}` : null
    }
  }
}

// ── 结构识别（声明外键优先，字段类型辅助）───────────────────────────

type TableNode = {
  name: string
  label: string
  outbound: string[]
  inbound: number
  dateFields: string[]
}

function isDateType(type: string | null): boolean {
  if (!type) return false
  const lowered = type.toLowerCase()
  return lowered.startsWith("date") || lowered.startsWith("timestamp") || lowered.startsWith("datetime")
}

function labelOf(name: string, comment: string | null): string {
  const tail = chineseTail(comment)
  return tail && tail !== name ? `${name}（${tail}）` : name
}

/**
 * 表结构识别。fields 传 SourceField 桶的记录（含 payload）时启用字段类型辅助：
 * 事实表 = 出边≥1 且含日期字段（加法证据，字段被截断不推翻已识别事实）；
 * 维表 = 被引用；其余（未被引用的关联/主体表）= 业务主体。
 *
 * 截断语义：
 * - 表清单被截断（total > records）→ 返回 null：字母序抽样不构成结构叙事，宁可不给；
 * - 字段明细被截断 → reliable=false + summary 附 caveat（未列为事实表的资产未必不是）。
 */
export function recognizeStructure(
  tableBucket: OverviewBucket | null,
  fieldBucket: OverviewBucket | null,
): OverviewStructure | null {
  const tables = tableBucket?.records ?? []
  if (tables.length === 0) return null
  if ((tableBucket?.total ?? tables.length) > tables.length) return null

  const byName = new Map<string, TableNode>()
  const nodes: TableNode[] = []
  for (const record of tables) {
    const name = nameOfAsset(record.assetId)
    const payload = payloadOf(record)
    const node: TableNode = {
      name,
      label: labelOf(name, typeof payload.comment === "string" ? payload.comment : null),
      outbound: [],
      inbound: 0,
      dateFields: [],
    }
    const fks = payload.foreignKeys
    if (Array.isArray(fks)) {
      for (const fk of fks) {
        if (!fk || typeof fk !== "object") continue
        const refTable = (fk as JsonObject).refTable
        if (typeof refTable === "string" && refTable.trim() !== "") {
          node.outbound.push(refTable.trim().toLowerCase())
        }
      }
    }
    nodes.push(node)
    byName.set(name.toLowerCase(), node)
  }
  // 入边计数（refTable 按表名尾段匹配；指向清单外的表不计）
  for (const node of nodes) {
    for (const ref of node.outbound) {
      const target = byName.get(ref)
      if (target && target !== node) target.inbound += 1
    }
  }

  // 字段明细 → 每表日期字段（payload.type 判定）
  let hasFieldTypes = false
  const fieldTotal = fieldBucket?.total ?? 0
  const fieldShown = fieldBucket?.records.length ?? 0
  const fieldTruncated = fieldTotal > fieldShown
  if (fieldBucket && fieldShown > 0) {
    const byTable = new Map<string, { comment: string | null; type: string | null }[]>()
    for (const record of fieldBucket.records) {
      const body = record.assetId.includes(":") ? record.assetId.slice(record.assetId.indexOf(":") + 1) : record.assetId
      const segments = body.split("/").filter(Boolean)
      if (segments.length < 2) continue
      const table = segments[segments.length - 2].toLowerCase()
      const payload = payloadOf(record)
      const type = fieldOf(payload, ["type", "dataType"])
      if (type) hasFieldTypes = true
      const list = byTable.get(table) ?? []
      list.push({ comment: typeof payload.comment === "string" ? payload.comment : null, type })
      byTable.set(table, list)
    }
    if (hasFieldTypes) {
      for (const node of nodes) {
        const fields = byTable.get(node.name.toLowerCase())
        if (!fields) continue
        node.dateFields = fields
          .filter((field) => isDateType(field.type))
          .map((field) => chineseTail(field.comment) ?? "")
          .filter((label) => label !== "")
          .slice(0, 3)
      }
    }
  }

  const facts: string[] = []
  const dims: string[] = []
  const subjects: string[] = []
  // 事实表优先判定（明细表引用事实表很常见——orders 被 lineitem 引用仍是事实表）：
  // 事实 = 含日期字段且有出边；维表 = 被引用；其余（未被引用的关联/主体表）= 业务主体。
  for (const node of nodes) {
    if (hasFieldTypes && node.outbound.length > 0 && node.dateFields.length > 0) {
      facts.push(node.label)
    } else if (node.inbound > 0) {
      dims.push(node.label)
    } else {
      subjects.push(node.label)
    }
  }
  // 展示顺序稳定化：不依赖后端清单的返回顺序
  facts.sort()
  dims.sort()
  subjects.sort()

  const parts: string[] = []
  if (facts.length > 0) parts.push(`事实表 ${facts.join("、")}`)
  if (dims.length > 0) parts.push(`维表 ${dims.join("、")}`)
  if (subjects.length > 0) parts.push(`业务主体 ${subjects.join("、")}`)
  let summary =
    parts.length > 0
      ? `${facts.length > 0 && dims.length > 0 ? "星型模型：" : ""}${parts.join("；")}。`
      : "表资产暂无声明外键，无法识别结构关系。"
  if (fieldTruncated) {
    summary += "（字段明细被截断：事实表识别不完整，未列为事实表的资产未必不是事实表）"
  }
  return { summary, facts, dims, subjects, reliable: hasFieldTypes && !fieldTruncated }
}

// ── 场景模板（结构驱动，不臆造业务口径）────────────────────────────

export function buildScenarios(
  structure: OverviewStructure | null,
  tableBucket: OverviewBucket | null,
  fieldBucket: OverviewBucket | null,
): string[] {
  if (!structure || structure.facts.length === 0) return []
  const scenarios: string[] = []

  // 每张事实表：日期字段 → 趋势；出边主体 → 排行/画像；≥2 日期字段 → 时效
  for (const record of tableBucket?.records ?? []) {
    const name = nameOfAsset(record.assetId)
    const payload = payloadOf(record)
    const comment = typeof payload.comment === "string" ? payload.comment : null
    const label = labelOf(name, comment)
    // 精确比对（part 与 partsupp 前缀重叠，startsWith 会互相误匹配）
    const isFact = structure.facts.includes(label)
    if (!isFact) continue

    const body = record.assetId.includes(":") ? record.assetId.slice(record.assetId.indexOf(":") + 1) : record.assetId
    const segments = body.split("/").filter(Boolean)
    const tableKey = segments[segments.length - 1].toLowerCase()
    const fields = (fieldBucket?.records ?? [])
      .filter((fieldRecord) => {
        const fieldBody = fieldRecord.assetId.includes(":")
          ? fieldRecord.assetId.slice(fieldRecord.assetId.indexOf(":") + 1)
          : fieldRecord.assetId
        const fieldSegments = fieldBody.split("/").filter(Boolean)
        return fieldSegments.length >= 2 && fieldSegments[fieldSegments.length - 2].toLowerCase() === tableKey
      })
      .map((fieldRecord) => {
        const fieldPayload = payloadOf(fieldRecord)
        return {
          comment: typeof fieldPayload.comment === "string" ? fieldPayload.comment : null,
          type: fieldOf(fieldPayload, ["type", "dataType"]),
        }
      })
    const dates = fields.filter((field) => isDateType(field.type))

    if (dates.length > 0) {
      const dateLabel = chineseTail(dates[0].comment) ?? "日期字段"
      scenarios.push(`趋势分析：${label} 按${dateLabel}观察走势`)
    }
    const targets = (payloadOf(record).foreignKeys as JsonObject[] | undefined)
      ?.map((fk) => (typeof fk?.refTable === "string" ? fk.refTable.toLowerCase() : ""))
      .filter((ref) => ref !== "")
      .map((ref) => labelOf(ref, tableCommentOf(tableBucket, ref)))
      .slice(0, 3)
    if (targets && targets.length > 0) {
      scenarios.push(`排行/画像：${label} 关联 ${targets.join("、")} 做汇总与主体分析`)
    }
    if (dates.length >= 2) {
      const from = chineseTail(dates[0].comment) ?? dates[0].comment ?? ""
      const to = chineseTail(dates[1].comment) ?? dates[1].comment ?? ""
      if (from && to) scenarios.push(`履约/时效：${label} 的 ${from} → ${to} 差值`)
    }
    if (scenarios.length >= 6) break
  }
  return scenarios.slice(0, 6)
}

function tableCommentOf(tableBucket: OverviewBucket | null, tableName: string): string | null {
  for (const record of tableBucket?.records ?? []) {
    if (nameOfAsset(record.assetId).toLowerCase() === tableName.toLowerCase()) {
      const payload = payloadOf(record)
      return typeof payload.comment === "string" ? payload.comment : null
    }
  }
  return null
}

// ── 缺口与 next ─────────────────────────────────────────────────────

export function buildGaps(counts: Map<OverviewEntityType, number>): string[] {
  const gaps: string[] = []
  if ((counts.get("SourceEntity") ?? 0) === 0) {
    gaps.push("发布版没有任何表资产——本体尚未盘点入库，请先完成库表采集与发布")
    return gaps
  }
  if ((counts.get("Metric") ?? 0) === 0) {
    gaps.push("尚未发布数据指标——指标需在业务建模中定义、签核后进入发布版；发布后可直接进入需求文档流程")
  }
  if ((counts.get("BusinessDomain") ?? 0) === 0) {
    gaps.push("未划分业务域——按域组织资产可提升检索与导航体验")
  }
  if ((counts.get("CleaningRule") ?? 0) === 0 && (counts.get("QualityRule") ?? 0) === 0) {
    gaps.push("未发布清洗/质检规则——数据质量口径暂不可追溯")
  }
  return gaps
}

export function buildNext(
  counts: Map<OverviewEntityType, number>,
  scale: { tablesTruncated?: boolean; tablesTotal?: number; tablesShown?: number } = {},
): string[] {
  const next: string[] = []
  if ((counts.get("SourceEntity") ?? 0) > 0 && (counts.get("Metric") ?? 0) === 0) {
    next.push("用户给出业务对象或指标名时，可走 onto-retrieve 检索相关表与字段并进入需求文档流程")
  }
  if (scale.tablesTruncated) {
    next.push(
      `表资产较多（共 ${scale.tablesTotal ?? "?"} 张，概况抽样展示前 ${scale.tablesShown ?? "?"} 张）——`
      + "不要让用户逐张翻名单；引导用户说出业务对象（如客户、订单），用检索定位相关表更高效",
    )
  }
  next.push("用户追问单表明细时，直接转述名单中该表的注释与列信息；更深的字段级血缘在页面详情或需求流程中查看")
  return next
}

// ── 主入口 ──────────────────────────────────────────────────────────

/** 发布资产清单 → 数据概况。buckets 缺类型时按 0 计；records 已含 payload。 */
export function buildOntologyOverview(
  publish: OverviewPublishInput,
  buckets: Partial<Record<OverviewEntityType, OverviewBucket>>,
  options: BuildOverviewOptions = {},
): OntologyOverview {
  const focus = options.focus && OVERVIEW_ENTITY_TYPES.includes(options.focus) ? options.focus : null
  const defaultLimit = options.itemLimit ?? 30
  const focusLimit = options.focusItemLimit ?? 50

  const counts = new Map<OverviewEntityType, number>()
  let totalAssets = 0
  for (const entityType of OVERVIEW_ENTITY_TYPES) {
    const total = buckets[entityType]?.total ?? 0
    counts.set(entityType, total)
    totalAssets += total
  }

  const groups: OverviewGroup[] = []
  for (const entityType of OVERVIEW_ENTITY_TYPES) {
    const cap = focus ? (entityType === focus ? focusLimit : 0) : defaultLimit
    const bucket = buckets[entityType]
    const records = bucket?.records ?? []
    const shown = records.slice(0, cap)
    groups.push({
      entityType,
      label: OVERVIEW_ENTITY_LABELS[entityType],
      total: bucket?.total ?? 0,
      truncated: (bucket?.total ?? 0) > shown.length,
      items: shown.map((record) => {
        const payload = payloadOf(record)
        return {
          assetId: record.assetId,
          name: nameOfAsset(record.assetId),
          comment: chineseTail(typeof payload.comment === "string" ? payload.comment : null),
          brief: briefOf(entityType, payload),
        }
      }),
    })
  }

  const structure =
    focus === null || focus === "SourceEntity"
      ? recognizeStructure(buckets.SourceEntity ?? null, buckets.SourceField ?? null)
      : null
  const scenarios =
    structure && structure.facts.length > 0
      ? buildScenarios(structure as OverviewStructure, buckets.SourceEntity ?? null, buckets.SourceField ?? null)
      : []

  const tableBucket = buckets.SourceEntity
  const tablesTruncated = (tableBucket?.total ?? 0) > (tableBucket?.records.length ?? 0)

  return {
    publishedAt: publish.publishedAt ?? null,
    totalAssets,
    counts: OVERVIEW_ENTITY_TYPES.map((entityType) => ({
      entityType,
      label: OVERVIEW_ENTITY_LABELS[entityType],
      total: counts.get(entityType) ?? 0,
    })),
    focus,
    groups,
    structure,
    scenarios,
    gaps: buildGaps(counts),
    next: buildNext(counts, {
      tablesTruncated,
      tablesTotal: tableBucket?.total ?? 0,
      tablesShown: tableBucket?.records.length ?? 0,
    }),
  }
}
