/**
 * G4：contract → DDL（方言模板）+ 反向解析。
 *
 * 只允许模板生成：表名/列名/类型/分区/生命周期全部来自 contract；
 * 反向解析逐项比对，任何漂移都是 blocker（E_DDL_DRIFT / E_DDL_EXTRA_COLUMN）。
 */
import crypto from "node:crypto"
import path from "node:path"
import { DW_ERROR, blocker, type DwIssue } from "./errors"
import { physicalTable } from "./contract"
import type { DwContract, TargetTable } from "./types"

export type Dialect = "hive" | "spark" | "starrocks" | "mysql"

export type DdlFile = { tableId: string; name: string; path: string; content: string; hash: string }

const sha = (text: string): string =>
  `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`

function header(contract: DwContract, table: TargetTable, dialect: Dialect): string {
  return [
    `-- @domain ${contract.scope.businessName}`,
    `-- @layer ${table.layer}`,
    `-- @需求 ${contract.source.specId} v${contract.source.specVersion}`,
    `-- @需求条目 ${table.reqRefs.join(",")}`,
    `-- @契约 ${contract.contractId} v${contract.contractVersion}`,
    `-- @契约哈希 ${contract.trace.contractHash ?? ""}`,
    `-- @产出表 ${contract.scope.targetDatabase}.${table.name}`,
    `-- @分区 ${table.partition.field}`,
    `-- @负责人 ${contract.scope.businessName}数据组`,
    `-- @备注 dw-dev 由 dw-contract 生成；禁止手改`,
    `-- @引擎 ${dialect}`,
    `-- @依赖 -`,
    `-- @数据源 ${table.sourceTable ?? "-"}`,
  ].join("\n")
}

function mapType(type: string, dialect: Dialect): string {
  const upper = type.toUpperCase().replace(/\s+/g, "")
  if (dialect === "mysql") {
    if (upper === "STRING") return "VARCHAR(255)"
    if (upper === "TIMESTAMP") return "DATETIME"
    if (upper === "BOOLEAN") return "TINYINT(1)"
  }
  if (dialect === "starrocks" && upper === "STRING") return "VARCHAR(65533)"
  return type
}

function renderColumn(column: TargetTable["columns"][number], dialect: Dialect): string {
  const parts = [`  ${column.name} ${mapType(column.type, dialect)}`]
  if (!column.nullable) parts.push("NOT NULL")
  if (column.default) parts.push(`DEFAULT ${column.default}`)
  if (column.comment) parts.push(`COMMENT '${String(column.comment).replace(/'/g, "''")}'`)
  return parts.join(" ")
}

export function renderDdl(contract: DwContract, table: TargetTable, dialect: Dialect): string {
  const db = contract.scope.targetDatabase
  const columns = table.columns.map((column) => renderColumn(column, dialect))
  const lines = [`${header(contract, table, dialect)}`, "", `CREATE TABLE IF NOT EXISTS ${db}.${table.name} (`]
  lines.push(columns.join(",\n"))
  lines.push(`)`)
  if (dialect === "mysql") {
    lines.push(`COMMENT='${(table.comment ?? table.name).replace(/'/g, "''")}'`)
    lines.push(`TBLPROPERTIES ('lifecycle'='${table.lifecycle.ttlDays}');`)
  } else if (dialect === "starrocks") {
    lines.push(`ENGINE=OLAP`)
    lines.push(`DUPLICATE KEY(${table.primaryKey.join(", ") || table.partition.field})`)
    lines.push(`PARTITION BY (${table.partition.field})`)
    lines.push(`DISTRIBUTED BY HASH(${table.primaryKey[0] ?? table.partition.field}) BUCKETS 10`)
    lines.push(`PROPERTIES ("replication_num"="1", "lifecycle"="${table.lifecycle.ttlDays}");`)
  } else {
    lines.push(`COMMENT '${(table.comment ?? table.name).replace(/'/g, "''")}'`)
    lines.push(`PARTITIONED BY (${table.partition.field})`)
    lines.push(`STORED AS PARQUET`)
    lines.push(`TBLPROPERTIES ('lifecycle'='${table.lifecycle.ttlDays}');`)
  }
  return `${lines.join("\n")}\n`
}

export function generateDdl(
  contract: DwContract,
  options: { dialect?: Dialect; root: string; dir: string; includeComments?: boolean },
): DdlFile[] {
  const dialect = options.dialect ?? (contract.scope.targetEngine as Dialect) ?? "spark"
  return contract.targetTables
    .filter((table) => table.status === "proposed")
    .map((table) => {
      const content = renderDdl(contract, table, dialect)
      return {
        tableId: table.tableId,
        name: table.name,
        path: path.join(options.dir, `${table.name}.sql`),
        content,
        hash: sha(content),
      }
    })
}

// ── 反向解析 ─────────────────────────────────────────────────────────────

export type ParsedColumn = { name: string; type: string; nullable: boolean }
export type ParsedTable = {
  physical: string
  columns: ParsedColumn[]
  partition: string | null
  lifecycle: number | null
}

function splitTopLevel(text: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ""
  for (const char of text) {
    if (char === "(") depth += 1
    if (char === ")") depth -= 1
    if (char === "," && depth === 0) {
      if (current.trim()) out.push(current.trim())
      current = ""
      continue
    }
    current += char
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function parseColumn(text: string): ParsedColumn | null {
  const trimmed = text.trim()
  if (!trimmed || /^(PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|PARTITION)\b/i.test(trimmed)) return null
  const match = trimmed.match(/^`?([A-Za-z_][\w$]*)`?\s+([\s\S]+)$/)
  if (!match) return null
  let rest = match[2]
  rest = rest.replace(/\s+COMMENT\s+'.*$/i, "")
  rest = rest.replace(/\s+DEFAULT\s+\S+$/i, "")
  const nullable = !/\bNOT\s+NULL\b/i.test(rest)
  rest = rest.replace(/\s+NOT\s+NULL\b.*$/i, "")
  const type = rest.trim().replace(/\s+/g, "").toUpperCase()
  return { name: match[1], type, nullable }
}

export function parseDdl(content: string): { ok: true; table: ParsedTable } | { ok: false; message: string } {
  const match = content.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w.$`"]+)\s*\(/i)
  if (!match) return { ok: false, message: "未找到 CREATE TABLE" }
  const open = content.indexOf("(", match.index ?? 0)
  let depth = 0
  let close = -1
  for (let index = open; index < content.length; index += 1) {
    const char = content[index]
    if (char === "(") depth += 1
    else if (char === ")") {
      depth -= 1
      if (depth === 0) {
        close = index
        break
      }
    }
  }
  if (close < 0) return { ok: false, message: "列定义括号不闭合" }
  const body = content.slice(open + 1, close)
  const columns = splitTopLevel(body)
    .map(parseColumn)
    .filter((column): column is ParsedColumn => Boolean(column))
  if (!columns.length) return { ok: false, message: "未解析到任何列" }
  const tail = content.slice(close + 1)
  const partitionMatch = tail.match(/PARTITIONED\s+BY\s*\(([^)]+)\)/i) ?? tail.match(/PARTITION\s+BY\s*\(([^)]+)\)/i)
  const partition = partitionMatch ? partitionMatch[1].trim().split(/\s+/)[0].replace(/`/g, "") : null
  const lifecycleMatch = tail.match(/lifecycle'?"?\s*[=:]\s*'?"?(\d+)/i)
  return {
    ok: true,
    table: {
      physical: match[1].replace(/`/g, "").replace(/"/g, ""),
      columns,
      partition,
      lifecycle: lifecycleMatch ? Number(lifecycleMatch[1]) : null,
    },
  }
}

export function compareDdl(
  contract: DwContract,
  files: Array<{ tableId: string; content: string }>,
): DwIssue[] {
  const issues: DwIssue[] = []
  const byId = new Map(contract.targetTables.map((table) => [table.tableId, table]))
  for (const file of files) {
    const expected = byId.get(file.tableId)
    if (!expected) {
      issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 引用了 contract 之外的表：${file.tableId}`, file.tableId))
      continue
    }
    const parsed = parseDdl(file.content)
    if (!parsed.ok) {
      issues.push(blocker(DW_ERROR.DDL_SYNTAX, `DDL 解析失败（${expected.name}）：${parsed.message}`, expected.tableId))
      continue
    }
    const physical = physicalTable(contract, expected.tableId)
    if (parsed.table.physical.toLowerCase() !== physical.toLowerCase()) {
      issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 表名漂移：${parsed.table.physical} ≠ ${physical}`, expected.tableId))
    }
    const actual = new Map(parsed.table.columns.map((column) => [column.name, column]))
    for (const column of expected.columns) {
      const hit = actual.get(column.name)
      if (!hit) {
        issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 缺少列 ${column.name}`, expected.tableId))
        continue
      }
      if (hit.type !== column.type.toUpperCase().replace(/\s+/g, "")) {
        issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 列类型漂移：${column.name} ${hit.type} ≠ ${column.type}`, expected.tableId))
      }
      if (hit.nullable !== column.nullable) {
        issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 列可空性漂移：${column.name}`, expected.tableId))
      }
    }
    for (const name of actual.keys()) {
      if (!expected.columns.some((column) => column.name === name)) {
        issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 出现 contract 未声明列：${name}`, expected.tableId))
      }
    }
    if (parsed.table.partition && parsed.table.partition !== expected.partition.field) {
      issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 分区漂移：${parsed.table.partition} ≠ ${expected.partition.field}`, expected.tableId))
    }
    if (parsed.table.lifecycle !== null && parsed.table.lifecycle !== expected.lifecycle.ttlDays) {
      issues.push(blocker(DW_ERROR.DDL_DRIFT, `DDL 生命周期漂移：${parsed.table.lifecycle} ≠ ${expected.lifecycle.ttlDays}`, expected.tableId))
    }
  }
  return issues
}
