/** DDL 确定性渲染（02 §7 W7）：已发布 SourceEntity/SourceField → ddl/{engine}/{layer}/。
 * LLM 不手写 DDL；表结构、分区、uniqueKeys、表属性按方言生成。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { Engine } from "../../sdk/workspace"

/** 已发布的 SourceEntity.payload.foreignKeys 条目（后端 CanonicalPayloads 形状）。 */
export interface TableForeignKey {
  /** 本表外键列；兼容 fields / columns 两种写法。 */
  fields?: string[]
  columns?: string[]
  /** 引用表（可带库前缀）；refDb 存在时拼成 db.table。 */
  refTable?: string
  refDb?: string
  refDatabase?: string
  /** 引用列；兼容 refFields / refColumns 两种写法。 */
  refFields?: string[]
  refColumns?: string[]
}

/** 表主键列：后端 payload.keyFields 优先，uniqueKeys 兜底。 */
function primaryKeyColumns(table: TableEntity): string[] {
  return table.payload.keyFields ?? table.payload.uniqueKeys?.[0]?.fields ?? []
}

export interface TableEntity {
  entityId: string
  payload: {
    table?: string
    engine?: string
    tableKind?: string
    layerCode?: string
    domainCode?: string
    domainCodes?: string[]
    businessDomains?: string[]
    description?: string
    partitionKeys?: string[]
    uniqueKeys?: Array<{ fields?: string[]; confidence?: string; enforced?: boolean }>
    /** 主键列（后端 payload.keyFields，优先于 uniqueKeys）。 */
    keyFields?: string[]
    /** 外键声明（后端 payload.foreignKeys）。 */
    foreignKeys?: TableForeignKey[]
    [key: string]: unknown
  }
}

export interface FieldEntity {
  entityId: string
  payload: {
    column?: string
    type?: string
    name?: string
    comment?: string
    nullable?: boolean
    [key: string]: unknown
  }
}

export function renderDdl(table: TableEntity, fields: FieldEntity[], engine: Engine): string {
  if (fields.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, `表 ${table.entityId} 无 SourceField，无法渲染 DDL`)
  }
  const tableName = (table.payload.table ?? table.entityId).replace(/[^\w]/g, "_")
  const partitionKeys = table.payload.partitionKeys ?? []
  const dataFields = fields.filter((f) => !partitionKeys.includes(f.payload.column ?? ""))
  if (dataFields.length === 0) {
    throw new ToolFailure(ErrCodes.E_ARGS, `表 ${table.entityId} 除分区列外无字段`)
  }
  const uniqueKeyFields = primaryKeyFields(table)

  const columnLine = (f: FieldEntity): string => {
    const column = (f.payload.column ?? f.entityId.slice(f.entityId.lastIndexOf("/") + 1) ?? "col").replace(/[^\w]/g, "_")
    const parts = [`  ${column}`, f.payload.type ?? "STRING"]
    const comment = f.payload.comment ?? f.payload.name
    if (comment) parts.push(`COMMENT '${escape(comment)}'`)
    return `${parts.join(" ")}`
  }

  const columns = dataFields.map(columnLine)
  const partitions = partitionKeys.map((p) => {
    const f = fields.find((x) => x.payload.column === p)
    return `  ${p} ${f?.payload.type ?? "STRING"} COMMENT '${escape(f?.payload.comment ?? f?.payload.name ?? p)}'`
  })

  switch (engine) {
    case "hive": {
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
        ")",
      ]
      if (partitions.length > 0) lines.push("PARTITIONED BY (", partitions.join(",\n"), ")")
      lines.push("STORED AS PARQUET")
      lines.push(renderHiveTblProperties(table))
      return `${lines.join("\n")};\n`
    }
    case "doris": {
      const keyModel = uniqueKeyFields ? "UNIQUE KEY" : "DUPLICATE KEY"
      const keyCols = (uniqueKeyFields ?? dataFields.slice(0, 1).map((f) => f.payload.column ?? "col")).map((c) => `.${c}`)
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
        ") ENGINE=OLAP",
        `${keyModel} (`,
        keyCols.join(",\n"),
        ")",
      ]
      if (partitions.length > 0) lines.push("PARTITION BY LIST (", partitions.map((p) => p.trim().split(/\s/)[0]).join(",\n"), ")")
      const distKey = (uniqueKeyFields?.[0] ?? dataFields[0]!.payload.column ?? "col").replace(/[^\w]/g, "_")
      lines.push("DISTRIBUTED BY HASH(`" + distKey + "`) BUCKETS 10")
      lines.push("PROPERTIES (\n  'replication_num' = '3',\n  'in_memory' = 'false'\n)")
      return `${lines.join("\n")};\n`
    }
    case "spark": {
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
        ")",
      ]
      if (partitions.length > 0) lines.push("USING PARQUET", "PARTITIONED BY (", partitions.join(",\n"), ")")
      else lines.push("USING PARQUET")
      if (table.payload.description) lines.push(`COMMENT '${escape(table.payload.description)}'`)
      if (uniqueKeyFields) lines.push(`-- uniqueKeys（${uniqueKeyFields.join(", ")}）：Spark SQL 无约束，依赖上游去重`)
      return `${lines.join("\n")};\n`
    }
    case "flink": {
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
      ]
      if (uniqueKeyFields) {
        lines.push(`  PRIMARY KEY (${uniqueKeyFields.join(", ")}) NOT ENFORCED,`)
      }
      lines.push("  WATERMARK FOR ROWTIME AS PROCTIME()")
      lines.push(") WITH (")
      lines.push("  'connector' = 'datagen', -- 由部署侧按实际 connector 覆盖")
      lines.push("  'format' = 'json'")
      lines.push(")")
      return `${lines.join("\n")};\n`
    }
    case "starrocks": {
      const pk = primaryKeyColumns(table)
      const domains = table.payload.businessDomains ?? []
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
        ") ENGINE=OLAP",
      ]
      if (pk.length) lines.push(`PRIMARY KEY (${pk.map((c) => `\`${c}\``).join(", ")})`)
      if (partitions.length > 0) lines.push("PARTITION BY LIST (", partitions.map((p) => p.trim().split(/\s/)[0]).join(",\n"), ")")
      const distKey = (pk[0] ?? dataFields[0]!.payload.column ?? "col").replace(/[^\w]/g, "_")
      lines.push("DISTRIBUTED BY HASH(`" + distKey + "` ) BUCKETS 10")
      const props = [
        "  'replication_num' = '3'",
        "  'in_memory' = 'false'",
        domains.length ? `  "business_domains" = "${domains.join(",")}"` : "",
        table.payload.tableKind ? `  "table_type" = "${table.payload.tableKind}"` : "",
      ].filter(Boolean)
      lines.push("PROPERTIES (\n" + props.join(",\n") + "\n)")
      return `${lines.join("\n")};\n`
    }
    case "clickhouse": {
      const pk = primaryKeyColumns(table)
      const domains = table.payload.businessDomains ?? []
      const lines = [
        `CREATE TABLE ${tableName} (`,
        columns.join(",\n"),
        ")",
        `ENGINE = MergeTree()`,
      ]
      if (pk.length) lines.push(`ORDER BY (${pk.join(", ")})`)
      const attrs = {
        ...(domains.length ? { business_domains: domains } : {}),
        ...(table.payload.tableKind ? { table_type: table.payload.tableKind } : {}),
      }
      if (Object.keys(attrs).length) lines.push(`COMMENT '${JSON.stringify(attrs)}'`)
      return `${lines.join("\n")};\n`
    }
    case "mysql": {
      const pk = primaryKeyColumns(table)
      const domains = table.payload.businessDomains ?? []
      const body = [...columns]
      if (pk.length) body.push(`PRIMARY KEY (${pk.map((c) => `\`${c}\``).join(", ")})`)
      const attrs = {
        ...(domains.length ? { business_domains: domains } : {}),
        ...(table.payload.tableKind ? { table_type: table.payload.tableKind } : {}),
      }
      const tail = Object.keys(attrs).length ? ` COMMENT='${JSON.stringify(attrs).replace(/'/g, "''")}'` : ""
      const lines = [`CREATE TABLE ${tableName} (`, body.join(",\n"), ")"] as string[]
      lines.push("ENGINE=InnoDB", `DEFAULT CHARSET=utf8mb4${tail}`)
      return `${lines.join("\n")};\n`
    }
    case "pg": {
      const pk = primaryKeyColumns(table)
      const domains = table.payload.businessDomains ?? []
      const body = [...columns]
      if (pk.length) body.push(`PRIMARY KEY (${pk.join(", ")})`)
      const lines = [`CREATE TABLE ${tableName} (`, body.join(",\n"), ")"] as string[]
      const attrs = {
        ...(domains.length ? { business_domains: domains } : {}),
        ...(table.payload.tableKind ? { table_type: table.payload.tableKind } : {}),
      }
      if (Object.keys(attrs).length) {
        lines.push(`COMMENT ON TABLE ${tableName} IS '${JSON.stringify(attrs).replace(/'/g, "''")}'`)
      }
      return `${lines.join("\n")};\n`
    }
    default:
      throw new ToolFailure(ErrCodes.E_ARGS, `不支持的引擎: ${engine}（值域 engines: hive/doris/starrocks/spark/flink/clickhouse/mysql/pg）`)
  }
}

function escape(text: string): string {
  return text.replace(/'/g, "''").replace(/\n/g, " ")
}

/** 主键列：payload.keyFields 优先，其次第一个带列清单的 uniqueKeys。 */
export function primaryKeyFields(table: TableEntity): string[] | undefined {
  const keyFields = (table.payload.keyFields ?? []).map((field) => field.trim()).filter(Boolean)
  if (keyFields.length > 0) return keyFields
  return (table.payload.uniqueKeys ?? []).find((u) => u.fields?.length)?.fields
}

/** 表归属业务域：businessDomains / domainCodes / domainCode，去空去重保序。 */
export function businessDomainCodes(table: TableEntity): string[] {
  const raw = table.payload.businessDomains
    ?? table.payload.domainCodes
    ?? (table.payload.domainCode ? [table.payload.domainCode] : [])
  const out: string[] = []
  for (const item of raw) {
    const code = typeof item === "string" ? item.trim() : ""
    if (code && !out.includes(code)) out.push(code)
  }
  return out
}

/** 分层码 → 语义规约 tableKinds 词表（fact/dim/other）。 */
export const TABLE_TYPE_BY_LAYER: Record<string, "fact" | "dim" | "other"> = {
  dim: "dim",
  dwd: "fact",
  dws: "other",
  ads: "other",
  ods: "other"
}

/**
 * TBLPROPERTIES 'table_type'：优先已发布的 tableKind（必须 ∈ fact/dim/other），
 * 否则按分层映射（dim→dim、dwd→fact、dws/ads→other），都取不到时归 other。
 */
export function tableTypeOf(table: TableEntity): "fact" | "dim" | "other" {
  const declared = (table.payload.tableKind ?? "").trim().toLowerCase()
  if (declared === "fact" || declared === "dim" || declared === "other") return declared
  const layer = (table.payload.layerCode ?? "").trim().toLowerCase()
  return TABLE_TYPE_BY_LAYER[layer] ?? "other"
}

/** 外键 → TBLPROPERTIES 约定值：col1[,col2] -> [db.]ref_table(ref_col1[,ref_col2])。 */
function foreignKeyValue(foreignKey: TableForeignKey): string | undefined {
  const columns = (foreignKey.fields ?? foreignKey.columns ?? []).map((column) => column.trim()).filter(Boolean)
  if (columns.length === 0) return undefined
  const refTable = (foreignKey.refTable ?? "").trim()
  if (!refTable) return undefined
  const refDb = (foreignKey.refDb ?? foreignKey.refDatabase ?? "").trim()
  const qualified = refDb ? `${refDb}.${refTable}` : refTable
  const refColumns = (foreignKey.refFields ?? foreignKey.refColumns ?? [])
    .map((column) => column.trim())
    .filter(Boolean)
  return `${columns.join(",")} -> ${qualified}${refColumns.length > 0 ? `(${refColumns.join(",")})` : ""}`
}

/** Hive TBLPROPERTIES：平台解析器（TableConstraintDdlParser）约定的键约束与表语义。 */
export function renderHiveTblProperties(table: TableEntity): string {
  const props: Array<[string, string]> = [["created.by", "dataforge-docs-agent"]]
  if (table.payload.description) props.push(["comment", table.payload.description])
  const primaryKey = primaryKeyFields(table)
  if (primaryKey && primaryKey.length > 0) props.push(["primary_key", primaryKey.join(",")])
  const foreignKeys = (table.payload.foreignKeys ?? [])
    .map(foreignKeyValue)
    .filter((value): value is string => Boolean(value))
  foreignKeys.forEach((value, index) => props.push([`foreign_key.${index + 1}`, value]))
  const domains = businessDomainCodes(table)
  if (domains.length > 0) props.push(["business_domains", domains.join(",")])
  props.push(["table_type", tableTypeOf(table)])
  const lines = props.map(([key, value], index) => `  '${key}' = '${escape(value)}'${index < props.length - 1 ? "," : ""}`)
  return `TBLPROPERTIES (\n${lines.join("\n")}\n)`
}

/** 语义规约已注册业务域（BusinessDomain 资产）。 */
export interface RegisteredBusinessDomain {
  code: string
  name?: string
}

/** 从发布快照提取已注册业务域；只有一个 payload 来源（domainCode 兼容 code）。 */
export function collectRegisteredDomains(
  entities: Array<{ entityType?: string; payload?: Record<string, unknown> | null }>
): RegisteredBusinessDomain[] {
  const out = new Map<string, RegisteredBusinessDomain>()
  for (const entity of entities) {
    if (entity.entityType !== "BusinessDomain") continue
    const payload = entity.payload ?? {}
    const code = String(payload["domainCode"] ?? payload["code"] ?? "").trim()
    if (!code || out.has(code)) continue
    const name = String(payload["name"] ?? code).trim()
    out.set(code, { code, ...(name ? { name } : {}) })
  }
  return [...out.values()]
}

/**
 * 生成 DDL 前的业务域门禁：只允许使用语义规约已注册的 domainCode。
 *
 * <p>清单为空、表未声明域、域未注册都直接报错——业务域是语义规约归属关系的来源，
 * 不能在生成侧凭空编造。</p>
 */
export function assertBusinessDomains(table: TableEntity, registered: RegisteredBusinessDomain[]): string[] {
  if (registered.length === 0) {
    throw new ToolFailure(
      ErrCodes.PC_BUSINESS_DOMAIN_MISSING,
      "语义规约未注册任何业务域（BusinessDomain），无法生成 DDL；请先在平台注册业务域后再生成"
    )
  }
  const declared = businessDomainCodes(table)
  if (declared.length === 0) {
    throw new ToolFailure(
      ErrCodes.PC_BUSINESS_DOMAIN_MISSING,
      `目标表 ${table.entityId} 未声明业务域，无法生成 business_domains；请先确认表归属域`
    )
  }
  const known = new Set(registered.map((domain) => domain.code))
  const unknown = declared.filter((code) => !known.has(code))
  if (unknown.length > 0) {
    throw new ToolFailure(
      ErrCodes.PC_BUSINESS_DOMAIN_UNREGISTERED,
      `业务域未在语义规约注册：${unknown.join(", ")}；只允许使用已注册域（${[...known].join(", ")}），不得凭空编造业务域`
    )
  }
  return declared
}

/** 从字段实体集合按表分组。字段 id 形如 table:hive/db/tbl/col，表 id 是去掉末段列名后的前缀。 */
export function groupFieldsByTable(fields: FieldEntity[]): Map<string, FieldEntity[]> {
  const out = new Map<string, FieldEntity[]>()
  for (const f of fields) {
    const cut = f.entityId.lastIndexOf("/")
    const tableId = cut > 0 ? f.entityId.slice(0, cut) : f.entityId
    const list = out.get(tableId) ?? []
    list.push(f)
    out.set(tableId, list)
  }
  return out
}
