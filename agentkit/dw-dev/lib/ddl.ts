/**
 * 交付契约 → 建表 DDL（ODS 原样镜像 + DM 交付对象宽表）。
 *
 * 不做「猜物理名」之外的任何补全：物理表名/字段类型缺失时用可解释的默认值，
 * 并在 warnings 里写明哪一处是推导出来的，供 G3 与人工评审区分事实与假设。
 */
import {
  AUDIT_COLUMNS,
  DEFAULT_DATASOURCE,
  DEFAULT_ENGINE,
  REQUIRED_HEADER_KEYS,
  safeIdent,
} from "./constants"
import type { DeliveryContract, DwDeliveryObject, DwMetric, DwTable } from "./contract"

export type DdlColumn = {
  name: string
  type: string
  comment?: string
  /** 来源：本体字段 / 指标列 / 审计列 / 分区列 */
  origin: "field" | "metric" | "audit" | "partition"
}

export type DdlTable = {
  kind: "ods" | "dm"
  engine: string
  fqn: string
  name: string
  comment?: string
  columns: DdlColumn[]
  partitionColumns: string[]
  /** 事实来源：ODS 为 SourceEntity，DM 为 DeliveryObject */
  entityIds: string[]
}

export type DdlBuild = {
  engine: string
  datasource: string
  tables: DdlTable[]
  warnings: string[]
}

const TYPE_ALIASES: Record<string, string> = {
  number: "decimal(38,6)",
  numeric: "decimal(38,6)",
  text: "string",
  varchar: "string",
  int64: "bigint",
  long: "bigint",
  bool: "boolean",
  datetime: "timestamp",
}

const TYPE_RE =
  /^(?:string|varchar\(\d+\)|char\(\d+\)|bigint|int|integer|smallint|tinyint|decimal\(\d+(?:\s*,\s*\d+)?\)|double|float|boolean|date|datetime|timestamp|binary|array<.+>|map<.+>|struct<.+>)$/i

function normalizeType(raw: string | undefined, tableId: string, column: string, warnings: string[]): string {
  const value = (raw ?? "").trim()
  if (value === "") {
    warnings.push(`E_TYPE_DEFAULT: ${tableId}.${column} 未声明类型，DDL 使用 string`)
    return "string"
  }
  const alias = TYPE_ALIASES[value.toLowerCase()]
  if (alias) return alias
  if (TYPE_RE.test(value)) return value
  warnings.push(`E_TYPE_UNKNOWN: ${tableId}.${column} 类型 "${value}" 不在 DDL 白名单内，保留原文（需人工确认）`)
  return value
}

/** 代码头：guard 要求首块注释含 @备注 @引擎 @依赖 @数据源 @产出表。 */
export function sqlHeader(input: {
  note: string
  engine: string
  datasource: string
  dependencies: string[]
  outputs: string[]
  extra?: Record<string, string>
}): string {
  const lines = [
    "/*",
    ` * @备注: ${input.note}`,
    ` * @引擎: ${input.engine}`,
    ` * @依赖: ${input.dependencies.length > 0 ? input.dependencies.join(",") : "无"}`,
    ` * @数据源: ${input.datasource}`,
    ` * @产出表: ${input.outputs.length > 0 ? input.outputs.join(",") : "无"}`,
  ]
  for (const [key, value] of Object.entries(input.extra ?? {})) lines.push(` * @${key}: ${value}`)
  lines.push(" */")
  return lines.join("\n")
}

/** 读取首块注释里的必填键，返回缺失项。 */
export function headerMissing(text: string): string[] {
  const match = /\/\*([\s\S]*?)\*\//.exec(text.slice(0, 2000))
  if (!match) return [...REQUIRED_HEADER_KEYS]
  const block = match[1]
  return REQUIRED_HEADER_KEYS.filter((key) => !new RegExp(`${key}\\s*[:：]`).test(block))
}

function qualifiedName(table: DwTable): string {
  return table.db ? `${table.db}.${table.table}` : table.table
}

function odsTable(contract: DeliveryContract, table: DwTable, warnings: string[]): DdlTable {
  const columns = table.fields.map((field) => ({
    name: field.column,
    type: normalizeType(field.type, table.entityId, field.column, warnings),
    comment: field.comment,
    origin: "field" as const,
  }))
  const partitionColumns = table.fields.some((field) => field.column === "dt") ? ["dt"] : []
  return {
    kind: "ods",
    engine: DEFAULT_ENGINE,
    fqn: qualifiedName(table),
    name: table.table,
    comment: table.comment,
    columns,
    partitionColumns,
    entityIds: [table.entityId],
  }
}

/** 指标列类型：按单位粗分；不根据单位猜业务精度，只给可解释的默认。 */
function metricColumnType(metric: DwMetric): string {
  const unit = (metric.unit ?? "").trim()
  if (unit === "%" || unit.includes("率") || unit.includes("比例")) return "decimal(18,6)"
  if (/(元|金额|价格|收入|成本|费)/.test(unit)) return "decimal(38,6)"
  return "decimal(38,6)"
}

/**
 * DM 物理表名：优先用本体登记，缺省按 `dm_{域码}_{对象码}` 推导。
 * `derived=true` 时调用方必须把它写进 warnings，避免推导值被当成事实。
 */
export function dmPhysicalName(
  object: DwDeliveryObject,
  contract: DeliveryContract,
): { name: string; derived: boolean } {
  const declared = (object.table ?? "").trim()
  if (declared) return { name: declared, derived: false }
  return {
    name: `dm_${safeIdent(contract.domain.code, "domain")}_${safeIdent(object.code, "object")}`,
    derived: true,
  }
}

function dmTable(
  contract: DeliveryContract,
  object: DwDeliveryObject,
  metrics: DwMetric[],
  warnings: string[],
): DdlTable {
  const physical = dmPhysicalName(object, contract)
  if (physical.derived) {
    warnings.push(`E_DM_TABLE_DERIVED: 交付对象 ${object.code} 未声明物理表名，按 dm_{域码}_{对象码} 推导为 ${physical.name}`)
  }
  const name = physical.name
  const db = contract.domain.db
  const columns: DdlColumn[] = metrics.map((metric) => ({
    name: safeIdent(metric.code, "metric"),
    type: metricColumnType(metric),
    comment: `${metric.name}${metric.unit ? `（${metric.unit}）` : ""}`,
    origin: "metric" as const,
  }))
  for (const audit of AUDIT_COLUMNS) {
    columns.push({ name: audit, type: "timestamp", comment: "ETL 写入时间", origin: "audit" })
  }
  const dimensions = new Set(metrics.flatMap((metric) => metric.dimensions.map((dim) => dim.code)))
  if (dimensions.size > 0) {
    warnings.push(
      `E_DM_DIM_UNRESOLVED: 交付对象 ${object.code} 引用维度 ${[...dimensions].join("、")}，`
      + "本体未登记维度物理列，DM 暂不生成维度列（需人工补列）",
    )
  }
  const timeFields = new Set(metrics.map((metric) => metric.timeField).filter((value): value is string => Boolean(value)))
  if (timeFields.size > 1) {
    warnings.push(`E_DM_TIME_CONFLICT: 交付对象 ${object.code} 的指标时间字段不一致：${[...timeFields].join("、")}，分区统一用 dt`)
  }
  const partition = "dt"
  return {
    kind: "dm",
    engine: DEFAULT_ENGINE,
    fqn: db ? `${db}.${name}` : name,
    name,
    comment: object.description ?? object.name,
    columns,
    partitionColumns: [partition],
    entityIds: [object.entityId],
  }
}

export function buildDdl(contract: DeliveryContract): DdlBuild {
  const warnings: string[] = []
  const tables: DdlTable[] = contract.tables.map((table) => odsTable(contract, table, warnings))
  const metricsById = new Map(contract.metrics.map((metric) => [metric.entityId, metric]))
  for (const object of contract.deliveryObjects) {
    const metrics = object.metricIds
      .map((id) => metricsById.get(id))
      .filter((metric): metric is DwMetric => Boolean(metric))
    if (metrics.length === 0) {
      warnings.push(`E_DM_EMPTY: 交付对象 ${object.code} 没有可物化指标，未生成 DM 表`)
      continue
    }
    tables.push(dmTable(contract, object, metrics, warnings))
  }
  return {
    engine: DEFAULT_ENGINE,
    datasource: DEFAULT_DATASOURCE,
    tables,
    warnings,
  }
}

function renderColumn(column: DdlColumn): string {
  const comment = column.comment ? ` COMMENT '${column.comment.replace(/'/g, "''")}'` : ""
  return `  ${column.name} ${column.type}${comment}`
}

function renderCreate(table: DdlTable, hive: boolean): string {
  const bodyColumns = hive
    ? table.columns.filter((column) => !table.partitionColumns.includes(column.name))
    : table.columns
  const lines = [`CREATE TABLE IF NOT EXISTS ${table.fqn} (`]
  lines.push(bodyColumns.map(renderColumn).join(",\n"))
  lines.push(")")
  if (table.comment) lines.push(`COMMENT '${table.comment.replace(/'/g, "''")}'`)
  if (hive && table.partitionColumns.length > 0) {
    lines.push(`PARTITIONED BY (${table.partitionColumns.map((name) => `${name} string`).join(", ")})`)
  }
  lines.push(";")
  return lines.join("\n")
}

/** 单表 DDL 文本（含代码头），文件名为 `<表名>.sql`。 */
export function renderDdlFile(table: DdlTable, contract: DeliveryContract): string {
  const hive = table.engine === DEFAULT_ENGINE
  const header = sqlHeader({
    note: `${contract.domain.name}（${contract.domain.code}）${table.kind === "ods" ? "ODS 来源表镜像" : "DM 交付表"}；`
      + `本体快照 ${contract.snapshotId} / instanceVersion ${contract.instanceVersion ?? "未知"}`,
    engine: table.engine,
    datasource: DEFAULT_DATASOURCE,
    dependencies: table.kind === "dm" ? contract.tables.map((item) => (item.db ? `${item.db}.${item.table}` : item.table)) : [],
    outputs: [table.fqn],
    extra: { 产出层: table.kind.toUpperCase() },
  })
  const notes: string[] = []
  if (!hive) {
    notes.push(`-- 引擎 ${table.engine}：分区/分布语法未自动生成，需人工补充`)
  } else if (table.partitionColumns.length === 0 && table.kind === "ods") {
    notes.push("-- 来源表未登记 dt 字段：未生成分区子句")
  }
  return [header, ...notes, "", renderCreate(table, hive), ""].join("\n")
}

export function ddlFileName(table: DdlTable): string {
  return `${safeIdent(table.name, "table")}.sql`
}
