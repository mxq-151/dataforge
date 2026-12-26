/** docs 目标表 DDL 落盘前确定性规范校验（路径/单表/锚点/文件名/引擎约束/跨文件去重）。
 *
 * 规则对齐后端语料解析器（DesignDocContractParser / DDL 扫描）：
 * - 路径固定为 ddl/{engine}/{db}/<表名>.sql，db 目录必须与 @entity/CREATE TABLE 库名一致；
 * - 一文件只允许一条 CREATE TABLE；
 * - 文件头必须有 `-- @entity: <db>.<table>` 与 `-- @layer: <layer>`；
 * - @entity 必须是 db.table，DDL 文件名必须与表名一致；
 * - 同一张表不得在多个 DDL 文件中重复定义；
 * - 按存储引擎校验建表结构、主键、table_type 与 business_domains。
 */
import path from "node:path"
import { parseEngineConstraints } from "./ddl-constraints"

export const TARGET_DDL_ENGINES = ["hive", "doris", "starrocks", "clickhouse", "mysql", "pg"] as const
export type TargetDdlEngine = (typeof TARGET_DDL_ENGINES)[number]

export const TARGET_DDL_ENGINE_ALIASES: Record<string, string> = { postgresql: "pg", postgres: "pg" }

const TARGET_DDL_PATH = /^ddl\/([A-Za-z0-9_-]+)\/([A-Za-z_][A-Za-z0-9_]*)\/([A-Za-z0-9_.-]+)\.sql$/i

export interface TargetDdlPathInfo {
  engineSegment: string
  db: string
  tableFile: string
}

/** 解析目标表 DDL 路径 ddl/{engine}/{db}/<表名>.sql；不符合目录规范返回 undefined。 */
export function parseTargetDdlPath(file: string): TargetDdlPathInfo | undefined {
  const normalized = String(file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
  const match = TARGET_DDL_PATH.exec(normalized)
  if (!match) return undefined
  return {
    engineSegment: match[1]!,
    db: match[2]!.toLowerCase(),
    tableFile: match[3]!,
  }
}

const ALLOWED_LAYERS = new Set(["ods", "dim", "dwd", "dws", "ads", "dqc", "tmp"])

export interface DdlSpecIssue {
  code: string
  message: string
  line?: number
}

export interface TargetDdlOtherFile {
  file: string
  content: string
}

export interface ValidateTargetDdlInput {
  file: string
  engine: TargetDdlEngine
  content: string
  /** 工作区中其它 DDL 文件（用于跨文件重复建表检测）。 */
  otherFiles?: TargetDdlOtherFile[]
}

const PRIMARY_KEY_HINT: Record<TargetDdlEngine, string> = {
  hive: "TBLPROPERTIES 'primary_key'",
  doris: "UNIQUE KEY / PRIMARY KEY",
  starrocks: "PRIMARY KEY (...)",
  clickhouse: "ORDER BY (...) / PRIMARY KEY (...)",
  mysql: "PRIMARY KEY (...)",
  pg: "PRIMARY KEY (...)",
}

const ATTRIBUTE_HINT: Record<TargetDdlEngine, string> = {
  hive: "TBLPROPERTIES 'table_type' / 'business_domains'",
  doris: 'PROPERTIES "table_type" / "business_domains"',
  starrocks: 'PROPERTIES "table_type" / "business_domains"',
  clickhouse: 'COMMENT \'{"business_domains":...,"table_type":...}\'',
  mysql: '表 COMMENT=\'{"business_domains":...,"table_type":...}\'',
  pg: 'COMMENT ON TABLE ... IS \'{"business_domains":...,"table_type":...}\'',
}

const QUALIFIED_CREATE = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?\s*\.\s*[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/i
const ANY_CREATE = /CREATE\s+(?:EXTERNAL\s+)?TABLE\b/gi
const ENTITY_ANCHOR = /^\s*--\s*@entity\s*:\s*(.+?)\s*$/i
const LAYER_ANCHOR = /^\s*--\s*@layer\s*:\s*(.+?)\s*$/i

/** 用等长空白替换 SQL 注释（保留换行与行号），避免注释中的 CREATE 干扰计数。 */
export function maskSqlComments(content: string): string {
  const chars = content.split("")
  let i = 0
  let inLineComment = false
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]
    if (inLineComment) {
      if (ch === "\n") inLineComment = false
      else chars[i] = " "
      i += 1
      continue
    }
    if (ch === "-" && next === "-") {
      chars[i] = " "
      chars[i + 1] = " "
      inLineComment = true
      i += 2
      continue
    }
    if (ch === "/" && next === "*") {
      chars[i] = " "
      chars[i + 1] = " "
      i += 2
      while (i < content.length) {
        if (content[i] === "*" && content[i + 1] === "/") {
          chars[i] = " "
          chars[i + 1] = " "
          i += 2
          break
        }
        if (content[i] !== "\n") chars[i] = " "
        i += 1
      }
      continue
    }
    i += 1
  }
  return chars.join("")
}

function lineOfIndex(content: string, index: number): number {
  return content.slice(0, Math.max(0, index)).split("\n").length
}

function parseCreateTargets(content: string): Array<{ db: string; table: string; index: number }> {
  const masked = maskSqlComments(content)
  const targets: Array<{ db: string; table: string; index: number }> = []
  const re = new RegExp(QUALIFIED_CREATE.source, "gi")
  for (const match of masked.matchAll(re)) {
    targets.push({
      db: String(match[1] ?? "").toLowerCase(),
      table: String(match[2] ?? "").toLowerCase(),
      index: match.index ?? 0,
    })
  }
  return targets
}

/** 从其它 DDL 文件提取定义的表名（归一化 db.table），用于重复建表检测。 */
function definedTablesOf(content: string): string[] {
  const tables = new Set<string>()
  for (const target of parseCreateTargets(content)) {
    if (target.db && target.table) tables.add(`${target.db}.${target.table}`)
  }
  for (const line of content.split("\n")) {
    const raw = ENTITY_ANCHOR.exec(line)?.[1] ?? ""
    if (!raw) continue
    const value = raw.replace(/\s*（[^）]*）\s*$/, "").trim().toLowerCase()
    if (/^[a-z_][\w]*\.[a-z_][\w]*$/.test(value)) tables.add(value)
  }
  return [...tables]
}

function headerAnchor(content: string, pattern: RegExp): { value: string; line: number } | undefined {
  const lines = content.split("\n")
  for (let i = 0; i < lines.length; i += 1) {
    const match = pattern.exec(lines[i] ?? "")
    if (match) return { value: String(match[1] ?? "").trim(), line: i + 1 }
  }
  return undefined
}

/** 各存储引擎建表结构校验（主键/业务域/表类型由 parseEngineConstraints 统一校验）。 */
function engineStructureMissing(engine: TargetDdlEngine, ddl: string): string[] {
  const missing: string[] = []
  switch (engine) {
    case "hive":
      if (!/PARTITIONED\s+BY\s*\(\s*`?dt`?\s+STRING\s*\)/i.test(ddl)) missing.push("PARTITIONED BY (dt STRING)")
      if (!/STORED\s+AS\s+PARQUET/i.test(ddl)) missing.push("STORED AS PARQUET")
      if (!/TBLPROPERTIES\s*\(/i.test(ddl)) missing.push("TBLPROPERTIES (...)")
      break
    case "doris":
    case "starrocks":
      if (!/ENGINE\s*=\s*OLAP/i.test(ddl)) missing.push("ENGINE=OLAP")
      if (!/DISTRIBUTED\s+BY\s+HASH\s*\(/i.test(ddl)) missing.push("DISTRIBUTED BY HASH(...)")
      if (!/PROPERTIES\s*\(/i.test(ddl)) missing.push("PROPERTIES (...)")
      break
    case "clickhouse":
      if (!/ENGINE\s*=\s*\w*MergeTree/i.test(ddl)) missing.push("ENGINE = MergeTree()")
      break
    case "mysql":
    case "pg":
      break
  }
  return missing
}

/** 目标表 DDL 规范校验：返回全部问题（空数组表示通过）。 */
export function validateTargetDdl(input: ValidateTargetDdlInput): DdlSpecIssue[] {
  const { engine, content } = input
  const file = String(input.file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
  const issues: DdlSpecIssue[] = []
  if (!content.trim()) return [{ code: "SQL_SYNTAX_ERROR", message: "DDL 内容为空" }]

  const pathInfo = parseTargetDdlPath(file)
  if (!pathInfo) {
    issues.push({
      code: "DDL_PATH_INVALID",
      message: "DDL 路径必须为 ddl/<engine>/<库名>/<表名>.sql（库名目录与 @entity/CREATE TABLE 库名一致）",
    })
  }

  const masked = maskSqlComments(content)
  const createMatches = [...masked.matchAll(ANY_CREATE)]
  if (createMatches.length === 0) {
    issues.push({ code: "SQL_SYNTAX_ERROR", message: "无法解析 CREATE TABLE 语句" })
  } else if (createMatches.length > 1) {
    issues.push({
      code: "SQL_UNSUPPORTED_CONSTRUCT",
      message: `DDL 一文件只允许一条 CREATE TABLE 语句（当前 ${createMatches.length} 条；请拆分为每表一份 <表名>.sql）`,
      line: lineOfIndex(content, createMatches[1]!.index ?? 0),
    })
  }
  // masked 已把注释替换为空白：首个非空行即首条 SQL 语句所在行（0 基）。
  const firstSqlLine = masked.split("\n").findIndex((line) => line.trim() !== "")

  const entity = headerAnchor(content, ENTITY_ANCHOR)
  let entityDb = ""
  let entityTable = ""
  if (!entity || (firstSqlLine >= 0 && entity.line > firstSqlLine)) {
    issues.push({ code: "ANCHOR_REQUIRED_MISSING", message: "文件头缺少 @entity" })
  } else {
    const normalized = entity.value.replace(/\s*（[^）]*）\s*$/, "").trim()
    const parsed = /^([A-Za-z_][\w]*)\.([A-Za-z_][\w]*)$/.exec(normalized)
    if (!parsed) {
      issues.push({
        code: "ANCHOR_FORMAT_INVALID",
        message: `@entity 必须为 db.table（允许尾随全角括注）: ${entity.value}`,
        line: entity.line,
      })
    } else {
      entityDb = parsed[1]!.toLowerCase()
      entityTable = parsed[2]!.toLowerCase()
    }
  }

  const layer = headerAnchor(content, LAYER_ANCHOR)
  if (!layer || (firstSqlLine >= 0 && layer.line > firstSqlLine)) {
    issues.push({ code: "ANCHOR_REQUIRED_MISSING", message: "文件头缺少 @layer" })
  } else if (!ALLOWED_LAYERS.has(layer.value.toLowerCase())) {
    issues.push({
      code: "ANCHOR_FORMAT_INVALID",
      message: `@layer 非法（只允许 ${[...ALLOWED_LAYERS].join("/")}）: ${layer.value}`,
      line: layer.line,
    })
  }

  // 定位唯一（或首条）CREATE TABLE 语句
  const statementStart = createMatches[0]?.index ?? 0
  const statementText = content.slice(statementStart)
  const qualified = QUALIFIED_CREATE.exec(statementText)
  if (!qualified) {
    issues.push({
      code: "SQL_UNSUPPORTED_CONSTRUCT",
      message: "所有 CREATE TABLE 均需使用 CREATE TABLE IF NOT EXISTS <库>.<表> 全限定表名",
      line: lineOfIndex(content, statementStart),
    })
    return issues
  }
  const db = String(qualified[1] ?? "").toLowerCase()
  const table = String(qualified[2] ?? "").toLowerCase()
  const baseName = path.basename(file).replace(/\.sql$/i, "")
  if (table && baseName.toLowerCase() !== table) {
    issues.push({
      code: "DDL_ENTITY_MISMATCH",
      message: `DDL 文件名 ${baseName} 与表名 ${table} 不一致（一表一文件，文件名必须等于表名）`,
    })
  }
  if (pathInfo && db && pathInfo.db !== db) {
    issues.push({
      code: "DDL_ENTITY_MISMATCH",
      message: `DDL 所在库目录 ${pathInfo.db} 与建表语句数据库 ${db} 不一致（路径必须为 ddl/<engine>/<库名>/<表名>.sql）`,
    })
  }
  if (entityDb && entityTable && (entityDb !== db || entityTable !== table)) {
    issues.push({
      code: "DDL_ENTITY_MISMATCH",
      message: `@entity ${entityDb}.${entityTable} 与建表语句 ${db}.${table} 不一致`,
    })
  }
  const tablePrefixLayer = table.split("_")[0] ?? ""
  if (layer && ALLOWED_LAYERS.has(tablePrefixLayer) && layer.value.toLowerCase() !== tablePrefixLayer) {
    issues.push({
      code: "DDL_ENTITY_MISMATCH",
      message: `DDL 表名 ${table} 的层前缀（${tablePrefixLayer}）与 @layer=${layer.value} 不一致`,
      line: layer.line,
    })
  }

  if (createMatches.length === 1) {
    const constraints = parseEngineConstraints(engine, statementText)
    if (constraints.primaryKey.length === 0) issues.push({ code: "DDL_PRIMARY_KEY_MISSING", message: `缺少主键声明（${PRIMARY_KEY_HINT[engine]}）` })
    if (!constraints.tableType) issues.push({ code: "DDL_TABLE_TYPE_MISSING", message: `缺少 table_type 声明（${ATTRIBUTE_HINT[engine]}）` })
    if (constraints.businessDomains.length === 0) issues.push({ code: "DDL_BUSINESS_DOMAIN_MISSING", message: `缺少 business_domains 声明（${ATTRIBUTE_HINT[engine]}）` })
    for (const missing of engineStructureMissing(engine, statementText)) {
      issues.push({ code: "DDL_STRUCTURE_INVALID", message: `建表结构缺少 ${missing}` })
    }
  }

  // 跨文件重复建表检测（同库同名表只允许一个 DDL 文件）
  if (db && table) {
    const target = `${db}.${table}`
    const current = file
    for (const other of input.otherFiles ?? []) {
      const otherPath = other.file.replaceAll("\\", "/").replace(/^\.\//, "")
      if (otherPath === current) continue
      if (definedTablesOf(other.content).includes(target)) {
        issues.push({
          code: "DDL_TABLE_DUPLICATE",
          message: `多个 DDL 定义同一张表: ${target}（已定义于 ${otherPath}）`,
        })
      }
    }
  }
  // 按 code + message 去重，避免多语句场景重复报同一结构问题
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.code}\u0000${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 将校验结果压缩成工具错误信息（供 docs_writeTargetDdl 抛错）。 */
export function formatTargetDdlIssues(engine: string, issues: DdlSpecIssue[]): string {
  return `目标表 DDL（${engine}）规范校验未通过（${issues.length} 项）：${issues
    .slice(0, 8)
    .map((issue) => `${issue.code}: ${issue.message}`)
    .join("；")}${issues.length > 8 ? `；另有 ${issues.length - 8} 项` : ""}`
}
