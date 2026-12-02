/**
 * G4：contract → ETL 代码（SQL / PySpark 模板）+ 反向解析。
 *
 * 代码只允许 contract 中的表名、列名、公式与过滤；任何漂移由 dw-check 阻断，
 * 生成器不读叙事，也不手写业务逻辑。
 */
import crypto from "node:crypto"
import path from "node:path"
import { DW_ERROR, blocker, type DwIssue } from "./errors"
import { physicalTable } from "./contract"
import type { DwContract, DwTask, TargetColumn, TargetTable } from "./types"

export type CodeEngine = "spark-sql" | "pyspark"

export type CodeFile = { taskId: string; path: string; content: string; hash: string }

const sha = (text: string): string => `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`

const AGG_RE = /\b(SUM|COUNT|AVG|MIN|MAX)\s*\(/i

const MODE = "'${bizdate}'"

function header(contract: DwContract, task: DwTask, engine: CodeEngine, partition: string): string {
  const prefix = engine === "pyspark" ? "#" : "--"
  return [
    `${prefix} @engine ${engine}`,
    `${prefix} @domain ${contract.scope.businessName}`,
    `${prefix} @需求 ${contract.source.specId} v${contract.source.specVersion}`,
    `${prefix} @需求条目 ${task.reqRefs.join(",")}`,
    `${prefix} @契约 ${contract.contractId} v${contract.contractVersion}`,
    `${prefix} @契约哈希 ${contract.trace.contractHash ?? ""}`,
    `${prefix} @依赖 ${task.dependsOn.join(",") || "-"}`,
    `${prefix} @数据源 ${task.reads.map((read) => physicalTable(contract, read)).join(",")}`,
    `${prefix} @产出表 ${physicalTable(contract, task.writes[0] ?? "")}`,
    `${prefix} @分区 ${partition}=\${bizdate}`,
    `${prefix} @负责人 ${contract.scope.businessName}数据组`,
    `${prefix} @备注 dw-dev 由 dw-contract 生成；禁止手改`,
    `${prefix} @引擎 ${engine}`,
    `${prefix} @规则 ${task.dqc?.join(",") || "-"}`,
  ].join("\n")
}

function columnExpr(contract: DwContract, table: TargetTable, column: TargetColumn): string {
  const mapping = contract.columnMappings.find(
    (item) => item.targetTable === table.tableId && item.targetColumn === column.name,
  )
  if (column.technical) return mapping?.expr ?? "CURRENT_TIMESTAMP()"
  if (mapping?.expr) {
    const expr = mapping.expr.trim()
    if (/^[A-Za-z_][\w$]*$/.test(expr) && expr !== column.name) return `s0.${expr}`
    return expr
  }
  return `CAST(NULL AS ${column.type})`
}

function buildSql(contract: DwContract, task: DwTask, partition: string): string {
  const table = contract.targetTables.find((item) => item.tableId === task.writes[0])
  if (!table) return ""
  const reads = task.reads.map((read) => physicalTable(contract, read))
  const from = reads[0] ? `${reads[0]} s0` : "UNKNOWN"
  const selects = table.columns.map((column) => `  ${columnExpr(contract, table, column)} AS ${column.name}`)
  const aggregates = table.columns.filter((column) => {
    const mapping = contract.columnMappings.find(
      (item) => item.targetTable === table.tableId && item.targetColumn === column.name,
    )
    return mapping ? AGG_RE.test(mapping.expr) : false
  })
  const groupBy = aggregates.length
    ? `\nGROUP BY ${table.partition.field}`
    : ""
  const extraReads = reads.slice(1).map((read, index) => `CROSS JOIN ${read} s${index + 1}`)
  const joins = contract.joins
    .filter(
      (join) =>
        join.status === "RESOLVED" &&
        reads.includes(physicalTable(contract, join.right)) &&
        reads.includes(physicalTable(contract, join.left)),
    )
    .map((join, index) => {
      const on = join.on.map((pair) => `s0.${pair.leftField} = j${index}.${pair.rightField}`).join(" AND ")
      return `LEFT JOIN ${physicalTable(contract, join.right)} j${index}\n  ON ${on}`
    })
  return [
    `INSERT OVERWRITE TABLE ${physicalTable(contract, table.tableId)} PARTITION (${partition}=${MODE})`,
    `SELECT`,
    selects.join(",\n"),
    `FROM ${from}`,
    ...extraReads,
    ...joins,
    `WHERE s0.${partition} = ${MODE}${groupBy};`,
  ].join("\n")
}

export function generateCode(
  contract: DwContract,
  options: { engine?: CodeEngine; dir: string; taskFilter?: string[] },
): CodeFile[] {
  const engine = options.engine ?? (contract.scope.targetEngine === "pyspark" ? "pyspark" : "spark-sql")
  const partition = contract.scope.defaultPartition
  return contract.tasks
    .filter((task) => task.taskType === "SPARK_SQL" || task.taskType === "PYSPARK")
    .filter((task) => !options.taskFilter || options.taskFilter.includes(task.taskId))
    .map((task) => {
      const sql = buildSql(contract, task, partition)
      const content =
        engine === "pyspark"
          ? `${header(contract, task, engine, partition)}\n\nfrom pyspark.sql import SparkSession\n\nspark = SparkSession.builder.getOrCreate()\nspark.sql("""\n${sql}\n""")\n`
          : `${header(contract, task, "spark-sql", partition)}\n\n${sql}\n`
      const ext = engine === "pyspark" ? "py" : "sql"
      return {
        taskId: task.taskId,
        path: path.join(options.dir, `${task.jobName}.${ext}`),
        content,
        hash: sha(content),
      }
    })
}

// ── 反向解析 ─────────────────────────────────────────────────────────────

export type ParsedCode = {
  header: Record<string, string>
  write: string | null
  reads: string[]
  columns: Array<{ expr: string; name: string }>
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

export function normalizeFormula(expr: string): string {
  return expr
    .replace(/[`"]/g, "")
    .replace(/\b(?:s\d+|o|c|j\d+)\./gi, "")
    .replace(/\s+/g, "")
    .toUpperCase()
}

export function parseCode(content: string): ParsedCode {
  const headerMap: Record<string, string> = {}
  for (const line of content.split(/\r?\n/).slice(0, 30)) {
    const match = line.match(/^\s*(?:--|#)\s*@(\S+)\s*(.*)$/)
    if (match) headerMap[match[1]] = match[2].trim()
  }
  const sql = content.includes('"""')
    ? content.slice(content.indexOf('"""') + 3, content.lastIndexOf('"""'))
    : content
  const writeMatch = sql.match(/INSERT\s+(?:OVERWRITE|INTO)\s+TABLE\s+([\w.$`"]+)/i)
  const reads: string[] = []
  for (const match of sql.matchAll(/(?:FROM|JOIN)\s+([\w.$`"]+)/gi)) {
    const table = match[1].replace(/[`"]/g, "")
    if (!reads.includes(table)) reads.push(table)
  }
  const selectMatch = sql.match(/SELECT([\s\S]*?)\bFROM\b/i)
  const columns = selectMatch
    ? splitTopLevel(selectMatch[1])
        .map((item) => {
          const match = item.match(/([\s\S]+?)\s+AS\s+`?([\w$]+)`?\s*$/i)
          return match ? { expr: match[1].trim(), name: match[2] } : null
        })
        .filter((item): item is { expr: string; name: string } => Boolean(item))
    : []
  return {
    header: headerMap,
    write: writeMatch ? writeMatch[1].replace(/[`"]/g, "") : null,
    reads,
    columns,
  }
}

const REQUIRED_HEADERS = ["契约", "契约哈希", "需求", "需求条目", "数据源", "产出表", "引擎"]

export function compareCode(
  contract: DwContract,
  files: Array<{ taskId: string; content: string }>,
): DwIssue[] {
  const issues: DwIssue[] = []
  const tasks = new Map(contract.tasks.map((task) => [task.taskId, task]))
  const taskByTable = new Map(contract.tasks.map((task) => [task.writes[0], task]))
  const knownPhysical = new Set<string>([
    ...contract.targetTables.map((table) => physicalTable(contract, table.tableId)),
    ...contract.sourceBindings.flatMap((binding) => binding.sourceTables.map((table) => physicalTable(contract, table))),
  ])
  for (const file of files) {
    const task = tasks.get(file.taskId)
    if (!task) {
      issues.push(blocker(DW_ERROR.CODE_EXTRA_REF, `代码文件不在 contract 任务中：${file.taskId}`, file.taskId))
      continue
    }
    const parsed = parseCode(file.content)
    for (const key of REQUIRED_HEADERS) {
      if (!parsed.header[key]) issues.push(blocker(DW_ERROR.CODE_HEADER, `代码头缺少 @${key}`, file.taskId))
    }
    if (parsed.header["契约哈希"] && parsed.header["契约哈希"] !== contract.trace.contractHash) {
      issues.push(blocker(DW_ERROR.CODE_DRIFT, `代码头 @契约哈希 与 contract 不一致`, file.taskId))
    }
    const expectedWrite = physicalTable(contract, task.writes[0] ?? "")
    if (parsed.write !== expectedWrite) {
      issues.push(blocker(DW_ERROR.CODE_DRIFT, `代码写入表漂移：${parsed.write} ≠ ${expectedWrite}`, file.taskId))
    }
    const expectedReads = new Set(task.reads.map((read) => physicalTable(contract, read)))
    const allowedReads = new Set([...expectedReads, ...contract.joins.filter((join) => join.status === "RESOLVED").map((join) => physicalTable(contract, join.right))])
    for (const read of parsed.reads) {
      if (!allowedReads.has(read)) {
        issues.push(blocker(DW_ERROR.CODE_EXTRA_REF, `代码读取 contract 之外的表：${read}`, file.taskId))
      }
      if (!knownPhysical.has(read)) {
        issues.push(blocker(DW_ERROR.CODE_EXTRA_REF, `代码读取未知表：${read}`, file.taskId))
      }
    }
    for (const read of expectedReads) {
      if (!parsed.reads.includes(read)) {
        issues.push(blocker(DW_ERROR.CODE_DRIFT, `代码缺少数据源：${read}`, file.taskId))
      }
    }
    const table = contract.targetTables.find((item) => item.tableId === task.writes[0])
    if (table) {
      const actual = new Map(parsed.columns.map((column) => [column.name, column.expr]))
      for (const column of table.columns) {
        if (!actual.has(column.name)) {
          issues.push(blocker(DW_ERROR.CODE_DRIFT, `代码缺少输出列：${column.name}`, file.taskId))
          continue
        }
        const mapping = contract.columnMappings.find(
          (item) => item.targetTable === table.tableId && item.targetColumn === column.name,
        )
        if (mapping && normalizeFormula(actual.get(column.name) ?? "") !== normalizeFormula(mapping.expr)) {
          issues.push(
            blocker(DW_ERROR.CODE_DRIFT, `代码列表达式与 contract 不一致：${column.name}`, file.taskId, {
              code: actual.get(column.name),
              contract: mapping.expr,
            }),
          )
        }
      }
      for (const name of actual.keys()) {
        if (!table.columns.some((column) => column.name === name)) {
          issues.push(blocker(DW_ERROR.CODE_EXTRA_REF, `代码出现 contract 未声明列：${name}`, file.taskId))
        }
      }
    }
    if (!taskByTable.has(task.writes[0])) {
      issues.push(blocker(DW_ERROR.CODE_DRIFT, `任务 ${task.taskId} 没有对应写入表`, file.taskId))
    }
  }
  for (const task of contract.tasks) {
    if (task.taskType !== "SPARK_SQL" && task.taskType !== "PYSPARK") continue
    if (!files.some((file) => file.taskId === task.taskId)) {
      issues.push(blocker(DW_ERROR.CODE_DRIFT, `任务 ${task.taskId} 缺少生成代码`, task.taskId))
    }
  }
  return issues
}
