/**
 * DDL 方言解析与契约逐列比对（设计文档 3.1D / 3.4C / 5.1）。
 *
 * 解析只覆盖本套件生成的建表语法（Hive / Doris / StarRocks / ClickHouse / Flink），
 * 不追求通用 SQL 解析器能力；解析失败按 Blocker 返回，不猜测。
 */
import fs from "node:fs"
import path from "node:path"
import { CODES, DDL_DIR } from "./constants"
import {
  columnNames,
  normalizeType,
  tableByFqn,
  tableShortName,
  isHourly,
  type Contract,
} from "./contract"
import type { ContractTable, Finding } from "./schema"

export type ParsedColumn = { name: string; type: string; comment?: string }

export type ParsedDdl = {
  table: string | null
  columns: ParsedColumn[]
  partitionColumns: string[]
  partitionBy: string[]
  distributedColumns: string[]
  buckets: number | null
  orderBy: string[]
  findings: Finding[]
}

function stripSqlComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, "")
}

function unquote(name: string): string {
  return name.replace(/[`"[\]]/g, "").trim()
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  let quote: string | null = null
  for (const char of text) {
    if (quote) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char
      current += char
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") depth -= 1
    if (char === "," && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current.trim() !== "") parts.push(current)
  return parts.map((part) => part.trim()).filter(Boolean)
}

function matchParen(text: string, start: number): number {
  let depth = 0
  let quote: string | null = null
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char
      continue
    }
    if (char === "(") depth += 1
    if (char === ")") {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

const NON_COLUMN_PREFIX = /^(?:PRIMARY|UNIQUE|KEY|INDEX|CONSTRAINT|DISTRIBUTED|PARTITION|ORDER|CLUSTER|PROPERTIES|WITH|COMMENT|ENGINE)\b/i

function parseColumn(line: string): ParsedColumn | null {
  const trimmed = line.trim()
  if (!trimmed || NON_COLUMN_PREFIX.test(trimmed)) return null
  const nameMatch = /^(`?[A-Za-z_][A-Za-z0-9_]*`?)\s+([\s\S]+)$/.exec(trimmed)
  if (!nameMatch) return null
  let rest = nameMatch[2].trim()
  let comment: string | undefined
  const commentMatch = /\bCOMMENT\s+('([^']*)'|"([^"]*)"|`([^`]*)`)/i.exec(rest)
  if (commentMatch) {
    comment = commentMatch[2] ?? commentMatch[3] ?? commentMatch[4]
    rest = rest.slice(0, commentMatch.index).trim()
  }
  rest = rest
    .replace(/\bNOT\s+NULL\b/gi, "")
    .replace(/\bNULL\b/gi, "")
    .replace(/\bDEFAULT\s+[^,\s]+/gi, "")
    .replace(/\bAUTO_INCREMENT\b/gi, "")
    .trim()
  if (!rest) return null
  return { name: unquote(nameMatch[1]), type: normalizeType(rest), comment }
}

/** 提取 `PARTITIONED BY (...)` / `PARTITION BY RANGE(...)` / `PARTITION BY toYYYYMM(dt)`。 */
function extractPartition(text: string): { columns: string[]; expressions: string[] } {
  const partitioned = /PARTITIONED\s+BY\s*\(([\s\S]*?)\)/i.exec(text)
  if (partitioned) {
    const columns = splitTopLevel(partitioned[1]).map((item) => unquote(item.split(/\s+/)[0]))
    return { columns, expressions: columns }
  }
  const range = /PARTITION\s+BY\s+RANGE\s*(?:\(([\s\S]*?)\)|([A-Za-z_][A-Za-z0-9_]*))/i.exec(text)
  if (range) {
    const body = range[1] ?? range[2] ?? ""
    const expressions = splitTopLevel(body)
    const columns = expressions.map((item) => unquote(item.replace(/^[^A-Za-z]*/, "").split(/\s+/)[0]))
    return { columns, expressions }
  }
  const expr = /PARTITION\s+BY\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/i.exec(text)
  if (expr) {
    return { columns: [unquote(expr[2])], expressions: [expr[2]] }
  }
  return { columns: [], expressions: [] }
}

export function parseDdl(text: string): ParsedDdl {
  const findings: Finding[] = []
  const clean = stripSqlComments(text)
  const create = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\w.]+)\s*\(/i.exec(clean)
  if (!create) {
    return {
      table: null,
      columns: [],
      partitionColumns: [],
      partitionBy: [],
      distributedColumns: [],
      buckets: null,
      orderBy: [],
      findings: [{ level: "blocker", code: CODES.DDL_PARSE, rule: "CREATE TABLE", msg: "未找到 CREATE TABLE ... (" }],
    }
  }
  const table = create[1].replace(/[`"]/g, "")
  const openIndex = clean.indexOf("(", create.index)
  const closeIndex = matchParen(clean, openIndex)
  if (closeIndex < 0) {
    findings.push({ level: "blocker", code: CODES.DDL_PARSE, rule: "括号", msg: "CREATE TABLE 列定义括号未闭合" })
  }
  const body = closeIndex > 0 ? clean.slice(openIndex + 1, closeIndex) : ""
  const columns = splitTopLevel(body)
    .map(parseColumn)
    .filter((item): item is ParsedColumn => Boolean(item))

  if (columns.length === 0) {
    findings.push({ level: "blocker", code: CODES.DDL_PARSE, rule: "列定义", msg: "CREATE TABLE 内没有解析出任何列" })
  }

  const tail = closeIndex > 0 ? clean.slice(closeIndex) : ""
  const partition = extractPartition(tail)
  const distributed = /DISTRIBUTED\s+BY\s+HASH\s*\(([\s\S]*?)\)/i.exec(tail)
  const distributedColumns = distributed ? splitTopLevel(distributed[1]).map(unquote) : []
  const buckets = /BUCKETS\s+(\d+)/i.exec(tail)
  const orderBy = /ORDER\s+BY\s*\(([\s\S]*?)\)/i.exec(tail)
  const orderColumns = orderBy ? splitTopLevel(orderBy[1]).map((item) => unquote(item.split(/\s+/)[0])) : []

  return {
    table,
    columns,
    partitionColumns: partition.columns,
    partitionBy: partition.expressions,
    distributedColumns,
    buckets: buckets ? Number(buckets[1]) : null,
    orderBy: orderColumns,
    findings,
  }
}

function typeCompatible(logical: string, physical: string, engine: string): boolean {
  const left = normalizeType(logical)
  const right = normalizeType(physical)
  if (left === right) return true
  if (["doris", "starrocks", "clickhouse"].includes(engine)) {
    if (left === "string" && /^(?:string|varchar|text|longtext|nullable\(string\))$/.test(right)) return true
    if (left === "bigint" && /^(?:bigint|int64|largeint)$/.test(right)) return true
    if (left === "int" && /^(?:int|integer|int32|smallint|tinyint)$/.test(right)) return true
    if (left === "double" && /^(?:double|float|float64)$/.test(right)) return true
    if (left === "datetime" && /^(?:datetime|timestamp)$/.test(right)) return true
    if (left.startsWith("decimal") && right.startsWith("decimal")) {
      return left.replace(/\s/g, "") === right.replace(/\s/g, "")
    }
  }
  if (engine === "hive") {
    if (left === "string" && right === "varchar") return true
    if (left === "int" && right === "integer") return true
  }
  if (engine === "flink") {
    if (left === "string" && right === "string") return true
    if (left === "datetime" && /^(?:timestamp|timestamp\(3\)|timestamp_ltz)$/.test(right)) return true
  }
  return false
}

/** DDL 与契约逐列/分区/引擎结构比对。 */
export function checkDdl(
  parsed: ParsedDdl,
  table: ContractTable,
  engine: string,
  file: string,
): Finding[] {
  const findings: Finding[] = [...parsed.findings]
  const expectedName = `${table.layer}.${tableShortName(table)}`
  if (parsed.table !== expectedName && parsed.table !== table.fqn) {
    findings.push({
      level: "blocker",
      code: CODES.DDL_TABLE,
      rule: "DDL 表名",
      msg: `${file} 的 CREATE TABLE ${parsed.table ?? "(空)"} 与契约 ${table.fqn} 不一致`,
    })
  }

  const contractColumns = table.columns.map((column) => ({
    name: column.fqn.split(".").pop() as string,
    type: column.type,
    comment: column.comment ?? column.cn_name,
    partition: Boolean(column.partition),
  }))
  const partitionNames = contractColumns.filter((column) => column.partition).map((column) => column.name)

  let expectedInBody = contractColumns
  if (engine === "hive") {
    expectedInBody = contractColumns.filter((column) => !column.partition)
    const left = [...partitionNames].sort().join(",")
    const right = [...parsed.partitionColumns].sort().join(",")
    if (left !== right) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_PARTITION,
        rule: "Hive 分区列",
        msg: `${table.fqn} 契约分区列 ${left || "(空)"} 与 DDL PARTITIONED BY ${right || "(空)"} 不一致`,
      })
    }
  } else if (engine === "doris" || engine === "starrocks") {
    const partitionRefs = new Set(parsed.partitionBy.map((item) => unquote(item.replace(/^[^A-Za-z]*/, "").split(/\s+/)[0])))
    for (const name of partitionNames) {
      if (!parsed.partitionBy.some((item) => item.includes(name))) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_PARTITION,
          rule: "RANGE 分区",
          msg: `${table.fqn} 的 DDL 缺少 PARTITION BY RANGE(${name})`,
        })
      }
      partitionRefs.delete(name)
    }
    if (parsed.distributedColumns.length === 0) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_PARTITION,
        rule: "DISTRIBUTED BY",
        msg: `${table.fqn} 的 DDL 缺少 DISTRIBUTED BY HASH(grain 主键)`,
      })
    } else {
      for (const name of parsed.distributedColumns) {
        if (!table.grain.includes(name)) {
          findings.push({
            level: "blocker",
            code: CODES.DDL_PARTITION,
            rule: "DISTRIBUTED 列",
            msg: `${table.fqn} 的 DISTRIBUTED BY 列 ${name} 不在 grain ${table.grain.join(",")} 中`,
          })
        }
      }
      if (!parsed.buckets) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_PARTITION,
          rule: "BUCKETS",
          msg: `${table.fqn} 的 DDL 缺少 BUCKETS`,
        })
      }
    }
  } else if (engine === "clickhouse") {
    if (parsed.orderBy.length === 0) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_PARTITION,
        rule: "ORDER BY",
        msg: `${table.fqn} 的 DDL 缺少 ORDER BY (grain 主键)`,
      })
    } else {
      for (const name of table.grain) {
        if (!parsed.orderBy.includes(name)) {
          findings.push({
            level: "blocker",
            code: CODES.DDL_PARTITION,
            rule: "ORDER BY 列",
            msg: `${table.fqn} 的 ORDER BY 缺少 grain 列 ${name}`,
          })
        }
      }
    }
  }

  const bodyNames = new Set(parsed.columns.map((column) => column.name))
  for (const column of expectedInBody) {
    const actual = parsed.columns.find((item) => item.name === column.name)
    if (!actual) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_COLUMN,
        rule: "缺列",
        msg: `${file} 缺少契约列 ${table.fqn}.${column.name}`,
      })
      continue
    }
    if (!typeCompatible(column.type, actual.type, engine)) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_TYPE,
        rule: "类型一致",
        msg: `${table.fqn}.${column.name} 类型契约=${column.type} DDL=${actual.type}`,
      })
    }
    if (column.comment) {
      if (!actual.comment) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_COMMENT,
          rule: "注释一致",
          msg: `${table.fqn}.${column.name} 缺少 COMMENT（契约：${column.comment}）`,
        })
      } else if (actual.comment.trim() !== column.comment.trim()) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_COMMENT,
          rule: "注释一致",
          msg: `${table.fqn}.${column.name} 注释 DDL=${actual.comment} 契约=${column.comment}`,
        })
      }
    }
  }
  const expectedNames = new Set(expectedInBody.map((column) => column.name))
  for (const column of parsed.columns) {
    if (!expectedNames.has(column.name)) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_COLUMN,
        rule: "多列",
        msg: `${file} 出现契约未登记列 ${column.name}`,
      })
    }
  }
  void bodyNames

  // 分区列本身必须在契约里声明为 partition
  if (engine !== "hive") {
    for (const name of parsed.partitionColumns) {
      if (!partitionNames.includes(name)) {
        findings.push({
          level: "blocker",
          code: CODES.DDL_PARTITION,
          rule: "分区列登记",
          msg: `${file} 的分区列 ${name} 未在契约 partition_spec 中`,
        })
      }
    }
  }

  return findings
}

export type DdlPathInfo = { engine: string; dir: string; database: string; table: string }

export function parseDdlPath(relative: string): DdlPathInfo | null {
  const match = new RegExp(`^${DDL_DIR}\\/([a-z]+)\\/([a-z]+)\\/([a-z][a-z0-9]*)\\.([a-z][a-z0-9_]*)\\.sql$`).exec(relative)
  if (!match) return null
  return { engine: match[1], dir: match[2], database: match[3], table: match[4] }
}

export function lintDdlFile(root: string, file: string, contract: Contract): Finding[] {
  const absolute = path.isAbsolute(file) ? file : path.join(root, file)
  const relative = path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join("/") : file.replace(/\\/g, "/")
  const info = parseDdlPath(relative)
  if (!info) {
    return [{ level: "blocker", code: CODES.DDL_FILENAME, rule: "DDL 路径", msg: `DDL 路径不合规：${relative}` }]
  }
  const fqn = `dw.${info.database}.${info.table}`
  const table = tableByFqn(contract, fqn)
  if (!table) {
    return [{ level: "blocker", code: CODES.DDL_TABLE, rule: "契约登记", msg: `DDL 表 ${fqn} 未在契约中登记` }]
  }
  if (!fs.existsSync(absolute)) {
    return [{ level: "blocker", code: CODES.DDL_PARSE, rule: "文件", msg: `DDL 不存在：${relative}` }]
  }
  const parsed = parseDdl(fs.readFileSync(absolute, "utf8"))
  const findings = checkDdl(parsed, table, info.engine, relative)
  if (table.partition_spec.columns.length > 0) {
    const hourly = isHourly(table.period)
    if (hourly && !table.partition_spec.columns.includes("hour")) {
      findings.push({
        level: "blocker",
        code: CODES.DDL_PARTITION,
        rule: "小时表分区",
        msg: `${table.fqn} 是小时表但 partition_spec 缺少 hour`,
      })
    }
  }
  return findings
}

/** 递归列出 ddl/ 下所有 sql 文件（相对路径）。 */
export function listDdlFiles(root: string): string[] {
  const base = path.join(root, DDL_DIR)
  if (!fs.existsSync(base)) return []
  const output: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".sql")) output.push(path.relative(root, full).split(path.sep).join("/"))
    }
  }
  walk(base)
  return output.sort()
}

export function columnNamesOf(table: ContractTable): string[] {
  return columnNames(table)
}
