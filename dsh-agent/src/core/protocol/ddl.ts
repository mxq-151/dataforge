/** DDL 确定性渲染（02 §7 W7）：已发布 SourceEntity/SourceField → ddl/{engine}/{layer}/。
 * LLM 不手写 DDL；表结构、分区、uniqueKeys、表属性按方言生成。
 */
import { ErrCodes, ToolFailure } from "../../shared/errors"
import type { Engine } from "../../sdk/workspace"

export interface TableEntity {
  entityId: string
  payload: {
    table?: string
    engine?: string
    tableKind?: string
    layerCode?: string
    domainCode?: string
    description?: string
    partitionKeys?: string[]
    uniqueKeys?: Array<{ fields?: string[]; confidence?: string; enforced?: boolean }>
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
  const uniqueKeyFields = (table.payload.uniqueKeys ?? []).find((u) => u.fields?.length)?.fields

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
      lines.push(`TBLPROPERTIES ('created.by' = 'dataforge-docs-agent'${table.payload.description ? `, 'comment' = '${escape(table.payload.description)}'` : ""})`)
      if (uniqueKeyFields) lines.push(`-- uniqueKeys（${uniqueKeyFields.join(", ")}）：Hive 不强制，依赖清洗去重（dedupe 规则）`)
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
    default:
      throw new ToolFailure(ErrCodes.E_ARGS, `不支持的引擎: ${engine}（值域 engines: hive/doris/spark/flink）`)
  }
}

function escape(text: string): string {
  return text.replace(/'/g, "''").replace(/\n/g, " ")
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
