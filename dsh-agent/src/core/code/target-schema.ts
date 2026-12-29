/**
 * 工作区目标表 DDL schema 读取（供 code 任务包/骨架消费）：
 * 从 ddl/{engine}/{db}/{table}.sql 提取列清单、主键、分区列与外键，作为 SQL 输出列对齐的权威来源。
 * 设计文档模型（tableMappings）只承载库/表/粒度/引擎/物化/来源，不含列清单。
 */
import fs from "node:fs"
import path from "node:path"
import { parseEngineConstraints } from "../protocol/ddl-constraints"

export interface TargetTableSchema {
  table: string
  database?: string
  engine?: string
  columns: string[]
  primaryKey: string[]
  partitionKeys: string[]
  foreignKeys: string[]
}

function createTableBody(ddl: string): string {
  const header = /CREATE\s+(?:EXTERNAL\s+)?TABLE\b[^(]*\(/i.exec(ddl)
  if (!header) return ""
  const start = (header.index ?? 0) + header[0].length
  let depth = 1
  let quote = ""
  for (let i = start; i < ddl.length; i += 1) {
    const ch = ddl[i]!
    if (quote) {
      if (ch === quote) {
        if (ddl[i + 1] === quote) {
          i += 1
          continue
        }
        quote = ""
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch
      continue
    }
    if (ch === "(") depth += 1
    else if (ch === ")") {
      depth -= 1
      if (depth === 0) return ddl.slice(start, i)
    }
  }
  return ""
}

const DDL_CONSTRAINT_LINE = /^(?:PRIMARY\s+KEY|UNIQUE(?:\s+(?:KEY|INDEX))?|FOREIGN\s+KEY|CONSTRAINT|KEY\s*\(|INDEX\s*\(|FULLTEXT\s+KEY|SPATIAL\s+KEY|CHECK\s*\(|WATERMARK\s+FOR|PERIOD\s+FOR)\b/i

/** 提取 CREATE TABLE 的列名（含 PARTITIONED BY 分区列，列名统一小写）。 */
export function targetDdlColumns(ddl: string): string[] {
  const columns = new Set<string>()
  const body = createTableBody(ddl)
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim().replace(/,$/, "")
    if (!line || line.startsWith("--") || line.startsWith("/*")) continue
    if (DDL_CONSTRAINT_LINE.test(line)) continue
    const name = line.match(/^[`"\[]?([a-z_][a-z0-9_]*)[`"\]]?\s+[A-Za-z]/i)?.[1]
    if (name) columns.add(name.toLowerCase())
  }
  const partition = /PARTITIONED\s+BY\s*\(([^)]*)\)/i.exec(ddl)?.[1] ?? ""
  for (const part of partition.split(",")) {
    const name = part.trim().match(/^[`"\[]?([a-z_][a-z0-9_]*)/i)?.[1]
    if (name) columns.add(name.toLowerCase())
  }
  return [...columns]
}

function partitionKeysOf(ddl: string): string[] {
  const keys = new Set<string>()
  for (const regex of [/PARTITIONED\s+BY\s*\(([^)]*)\)/gi, /\bPARTITION\s+BY\s*\(([^)]*)\)/gi]) {
    for (const match of ddl.matchAll(regex)) {
      for (const part of String(match[1] ?? "").split(",")) {
        const name = part.trim().replace(/^`|`$/g, "").match(/^([A-Za-z_][A-Za-z0-9_]*)/)?.[1]
        if (name) keys.add(name.toLowerCase())
      }
    }
  }
  return [...keys]
}

/** 扫描工作区 ddl/ 目录，返回 bare table name（小写）→ schema。 */
export function readWorkspaceTableSchemas(root: string): Record<string, TargetTableSchema> {
  const schemas: Record<string, TargetTableSchema> = {}
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(absolute, depth + 1)
        continue
      }
      if (!/\.sql$/i.test(entry.name)) continue
      let text = ""
      try {
        text = fs.readFileSync(absolute, "utf8")
      } catch {
        continue
      }
      const relative = path.relative(root, absolute).split(path.sep)
      const engine = relative[0] === "ddl" && relative.length >= 3 ? String(relative[1] ?? "").toLowerCase() : ""
      const createRe = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?\.[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/gi
      const matches = [...text.matchAll(createRe)]
      if (matches.length === 0) continue
      for (let index = 0; index < matches.length; index += 1) {
        const match = matches[index]!
        const start = match.index ?? 0
        const end = matches[index + 1]?.index ?? text.length
        const statement = text.slice(start, end)
        const database = String(match[1] ?? "").toLowerCase()
        const table = String(match[2] ?? "").toLowerCase()
        if (!table) continue
        const constraints = parseEngineConstraints(engine, statement)
        schemas[table] = {
          table,
          ...(database ? { database } : {}),
          ...(engine ? { engine } : {}),
          columns: targetDdlColumns(statement),
          primaryKey: constraints.primaryKey,
          partitionKeys: partitionKeysOf(statement),
          foreignKeys: constraints.foreignKeys.map(ref => `${ref.column} -> ${ref.refDb ? `${ref.refDb}.` : ""}${ref.refTable}(${ref.refColumn})`),
        }
      }
    }
  }
  walk(path.join(root, "ddl"), 0)
  return schemas
}
