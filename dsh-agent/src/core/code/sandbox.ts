/** 沙箱（02 §3.3/§10）：SQL dry-run / 样例执行 / DQ 规则样例。
 * 方言按文件所属引擎目录解析（sql/{engine}/…）；引擎 CLI 缺失时降级静态 lint
 * 并显式标注 verified=false + SB_UNAVAILABLE（02 §10 预案）。
 * 质检规则样例解析 sql/{engine}/quality/*.sql 的 -- @quality 锚点。
 */
import fs from "node:fs"
import { spawnSync } from "node:child_process"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { resolveInsideWorkspace } from "../../shared/workspace-paths"

/** 真实引擎执行命令（部署环境注入，如 spark-sql / hive / beeline 包装脚本）；未配置时降级为静态 lint。 */
const ENGINE_CMD_ENV = "DATAFORGE_SANDBOX_ENGINE_CMD"
const ENGINE_TIMEOUT_MS = 60_000
/** 确定性样例评估支持的 DQ 规则类型；其余类型没有确定性评估器，不能给出 verified=true。 */
const SUPPORTED_DQ_TYPES = ["NOT_NULL", "VALUE_RANGE", "PRIMARY_KEY_UNIQUE"] as const

export interface SandboxIssue {
  docLine?: number
  message: string
}

export interface SandboxResult {
  ok: boolean
  verified: boolean
  warning?: string
  errors: SandboxIssue[]
  metrics?: { rows?: number; violations?: number; elapsedMs?: number }
}

export interface QualityRuleAnchor {
  ruleCode: string
  type?: string
  target?: string
  fields?: string[]
  metricRef?: string
  /** 锚点后的完整检查 SQL（统计异常行数；PRIMARY_KEY_UNIQUE 为重复键检查组）。 */
  sql: string
  line: number
}

/** 解析 sql/{engine}/quality/*.sql 中的 -- @quality: <ruleCode> type=<ruleType> target=<db.table> [fields=<col,...>] [metricRef=<metricCode>] 锚点。 */
export function parseQualityAnchors(content: string): QualityRuleAnchor[] {
  const lines = content.split("\n")
  const anchors: QualityRuleAnchor[] = []
  const anchorLine = /^\s*--\s*@quality\s*:?\s*(.*)$/i
  const nextAnchor = /^\s*--\s*@(?:quality|segment|metric|metric-time|metric-drillable|metric-use|metric-binding|cleaning|rule|entity|layer|publish|note)\b/i
  for (let i = 0; i < lines.length; i += 1) {
    const match = anchorLine.exec(lines[i] ?? "")
    if (!match) continue
    const parsed = parseQualityAnchorValue((match[1] ?? "").trim())
    if (!parsed.ruleCode) continue
    const sqlLines: string[] = []
    let j = i + 1
    for (; j < lines.length; j += 1) {
      const next = lines[j] ?? ""
      if (nextAnchor.test(next)) break
      sqlLines.push(next)
    }
    const sql = sqlLines.join("\n").trim().replace(/;\s*$/, "")
    anchors.push({ ...parsed, ruleCode: parsed.ruleCode, sql, line: i + 1 })
    i = j - 1
  }
  return anchors
}

function parseQualityAnchorValue(restRaw: string): { ruleCode: string; type?: string; target?: string; fields?: string[]; metricRef?: string } {
  const rest = restRaw.replace(/^:\s*/, "").trim()
  if (rest.startsWith("{")) {
    try {
      const json = JSON.parse(rest) as Record<string, unknown>
      const code = typeof json.code === "string" ? json.code : typeof json.ruleCode === "string" ? json.ruleCode : ""
      const fields = typeof json.fields === "string"
        ? json.fields.split(",").map((item) => item.trim()).filter(Boolean)
        : Array.isArray(json.fields) ? json.fields.map(String).map((item) => item.trim()).filter(Boolean) : undefined
      return {
        ruleCode: code.trim(),
        ...(typeof json.type === "string" && json.type.trim() ? { type: json.type.trim().toUpperCase() } : {}),
        ...(typeof json.target === "string" && json.target.trim() ? { target: json.target.trim() } : {}),
        ...(fields && fields.length > 0 ? { fields } : {}),
        ...(typeof json.metricRef === "string" && json.metricRef.trim() ? { metricRef: json.metricRef.trim() } : {}),
      }
    } catch {
      return { ruleCode: "" }
    }
  }
  const positional: string[] = []
  const options: Record<string, string> = {}
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    const kv = /^([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(token)
    if (kv) options[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, "")
    else positional.push(token.replace(/^[:：,]+|[:：,]+$/g, ""))
  }
  const ruleCode = (options["code"] ?? positional[0] ?? "").trim()
  const fields = options["fields"] ? options["fields"].split(",").map((item) => item.trim()).filter(Boolean) : undefined
  return {
    ruleCode,
    ...(options["type"] ? { type: options["type"].toUpperCase() } : {}),
    ...(options["target"] ? { target: options["target"] } : {}),
    ...(fields && fields.length > 0 ? { fields } : {}),
    ...(options["metricref"] ? { metricRef: options["metricref"] } : {}),
  }
}

/** 引擎归属解析：sql/{engine}/… → engine；其余按扩展名猜测。 */
export function engineOf(file: string): string {
  const parts = file.split("/")
  if (parts[0] === "sql" || parts[0] === "ddl") return parts[1] ?? "hive"
  if (parts[0] === "spark-app") return "spark"
  if (parts[0] === "flink-app") return "flink"
  return "hive"
}

/** 将块注释内容替换为等长空白（保留换行与行号），避免代码头/块注释中的括号、引号、关键词参与 lint。 */
function maskBlockComments(content: string): { masked: string; unclosedLine?: number } {
  const chars = content.split("")
  let i = 0
  let line = 1
  while (i < content.length) {
    const ch = content[i]
    const next = content[i + 1]
    if (ch === "/" && next === "*") {
      const startLine = line
      chars[i] = " "
      chars[i + 1] = " "
      i += 2
      let closed = false
      while (i < content.length) {
        if (content[i] === "*" && content[i + 1] === "/") {
          chars[i] = " "
          chars[i + 1] = " "
          i += 2
          closed = true
          break
        }
        if (content[i] === "\n") {
          line += 1
        } else {
          chars[i] = " "
        }
        i += 1
      }
      if (!closed) return { masked: chars.join(""), unclosedLine: startLine }
      continue
    }
    if (ch === "\n") line += 1
    i += 1
  }
  return { masked: chars.join("") }
}

function stripLineComment(line: string): string {
  return line.replace(/(?:--|\/\/|#).*$/, "")
}

const SUPPORTED_JOIN_HINTS = new Set([
  "BROADCAST",
  "BROADCASTJOIN",
  "MAPJOIN",
  "MERGE",
  "SHUFFLE_MERGE",
  "SHUFFLE_HASH",
  "SHUFFLE_REPLICATE_NL",
  "SKEWJOIN",
  "STREAMTABLE",
  "INDEX",
  "NO_INDEX",
  "MERGEJOIN",
  "COALESCE",
  "REPARTITION",
  "REPARTITION_BY_RANGE",
  "REBALANCE",
])

/** 引擎方言静态 lint：引号/括号配平、模板变量、语句完整性（无引擎 CLI 时的确定性降级）。 */
export function staticLint(content: string): SandboxIssue[] {
  const errors: SandboxIssue[] = []
  // Join/广播 hint 语法：只允许受支持的关键词，避免写出引擎不识别的 hint
  for (const match of content.matchAll(/\/\*\+\s*([A-Za-z_][\w]*)\s*\(/g)) {
    const keyword = (match[1] ?? "").toUpperCase()
    if (!SUPPORTED_JOIN_HINTS.has(keyword)) {
      const docLine = content.slice(0, match.index ?? 0).split("\n").length
      errors.push({ docLine, message: `不支持的 Join/广播 hint 关键词：/*+ ${match[1]}(` })
    }
  }
  const { masked, unclosedLine } = maskBlockComments(content)
  if (unclosedLine !== undefined) errors.push({ docLine: unclosedLine, message: "块注释未闭合（缺少 */）" })
  const lines = masked.split("\n")
  let inSingle = false
  let parenDepth = 0
  let parenStartLine = 0
  let statementStart = 1
  let statementText = ""
  const checkStatement = (line: number, text: string): void => {
    const trimmed = text.trim()
    if (/^(?:UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(trimmed)) {
      errors.push({
        docLine: line,
        message: "ETL/质检 SQL 禁止写操作：禁止 UPDATE/DELETE/MERGE/TRUNCATE；ETL 仅允许 INSERT OVERWRITE / INSERT INTO ... SELECT",
      })
    }
    if (/\bORDER\s+BY\b/i.test(text) && !/\bLIMIT\b/i.test(text)) {
      errors.push({
        docLine: line,
        message: "大表禁止无序上限的 ORDER BY（全局单 reducer）；请使用 SORT BY ... LIMIT 或补充 LIMIT",
      })
    }
  }
  const METRIC_TIME_GRAINS = new Set(["minute", "hour", "day", "week", "month", "quarter", "year"])
  let hasSegmentHeader = false
  let hasQualityAnchor = false
  let hasEntityAnchor = false
  let hasLayerAnchor = false
  // 多语句 ETL：允许单文件多条 INSERT OVERWRITE / INSERT INTO ... SELECT；收集写入模式与目标用于校验。
  const entityTargets = new Set<string>()
  const insertStatements: Array<{ line: number; mode: "OVERWRITE" | "INTO"; target: string }> = []
  // 指标锚点位置协议（与后端 DefaultAnchorScanner 对齐）：
  // 列形式 @metric / @metric-use 必须紧邻最终 SELECT 输出项；块内子锚点必须紧跟 @metric 行。
  const isBlankOrSqlComment = (line: string | undefined): boolean => {
    const trimmed = (line ?? "").trim()
    return trimmed === "" || trimmed.startsWith("--")
  }
  const METRIC_BLOCK_MEMBER = /^\s*--\s*@(?:metric-time|metric-drillable|metric-drill-paths)\s*:/i
  const CLAUSE_LIKE = /^\s*(?:INSERT|SELECT|FROM|WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|LIMIT|UNION|WITH|JOIN|LEFT\b|RIGHT\b|INNER\b|OUTER\b|FULL\b|CROSS\b|ON\b|PARTITION\b|DISTRIBUTE\b|SORT\b|CLUSTER\b|SET\b|USE\b|VALUES\b|CREATE\b|ALTER\b|DROP\b|SET\b)/i
  const hasComponentKeys = (rest: string): boolean => /\b(?:numerator|denominator)\s*=/.test(rest)
  const outputAliasOf = (line: string | undefined): string | undefined => {
    if (!line) return undefined
    const match = /(?:^|\s)AS\s+[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?\s*,?\s*$/i.exec(line)
    return match?.[1]
  }
  const metricDefinedAliases = new Set<string>()
  const firstSqlLine = lines.findIndex((line) => !isBlankOrSqlComment(line))
  let metricBlockOpen = false
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? ""
    const metricAnchorRest = /^\s*--\s*@metric\s*:\s*(.*)$/i.exec(raw)?.[1] ?? null
    const metricUseRest = /^\s*--\s*@metric-use\s*:\s*(.*)$/i.exec(raw)?.[1] ?? null
    const isMetricMember = METRIC_BLOCK_MEMBER.test(raw)
    if (metricAnchorRest !== null) {
      metricBlockOpen = true
    } else if (isMetricMember) {
      if (!metricBlockOpen) {
        errors.push({
          docLine: i + 1,
          message: "@metric-time / @metric-drillable / @metric-drill-paths 必须位于 @metric 锚点块内：紧跟 -- @metric: 行，中间不能有空行或注释",
        })
      }
    } else {
      metricBlockOpen = false
    }
    let metricBlockEnd = i + 1
    let hasMetricTime = false
    if (metricAnchorRest !== null) {
      // @metric 块成员：紧跟在 @metric 之后的子锚点行，中间不得有空行/注释。
      let j = i + 1
      while (j < lines.length && METRIC_BLOCK_MEMBER.test(lines[j] ?? "")) {
        if (/^\s*--\s*@metric-time\s*:/i.test(lines[j] ?? "")) hasMetricTime = true
        j += 1
      }
      metricBlockEnd = j
      if (!hasMetricTime) {
        errors.push({ docLine: i + 1, message: "@metric 缺少 @metric-time 时间语义声明（METRIC_TIME_MISSING）：每个 @metric 块必须紧跟 -- @metric-time: 6 键齐全" })
      }
    }
    if (metricAnchorRest !== null && !hasComponentKeys(metricAnchorRest)) {
      // @metric 列形式：跳过紧随的块内子锚点后，下一行必须直接是 SELECT 输出项。
      const j = metricBlockEnd
      const itemLine = lines[j]
      if (firstSqlLine >= 0 && i < firstSqlLine) {
        errors.push({ docLine: i + 1, message: "@metric 列形式必须紧邻最终 SELECT 输出项（不得位于文件头/首个 SQL 语句之前）" })
      } else if (j >= lines.length || isBlankOrSqlComment(itemLine)) {
        errors.push({ docLine: i + 1, message: "@metric 列形式必须紧邻 SELECT 输出项（@metric 块后必须直接是输出列，中间不能有空行、注释或其他锚点）" })
      } else if (CLAUSE_LIKE.test(itemLine ?? "")) {
        errors.push({ docLine: i + 1, message: "@metric 列形式必须紧邻最终 SELECT 输出项（块后一行不能是子句）" })
      } else {
        const alias = outputAliasOf(itemLine)
        if (alias) metricDefinedAliases.add(alias.toLowerCase())
      }
    }
    if (metricUseRest !== null && !hasComponentKeys(metricUseRest)) {
      // @metric-use 列形式：不是 @metric 块成员，下一行必须直接是所绑定的 SELECT 输出项。
      const itemLine = lines[i + 1]
      if (firstSqlLine >= 0 && i < firstSqlLine) {
        errors.push({ docLine: i + 1, message: "@metric-use 列形式必须紧邻最终 SELECT 输出项（不得位于文件头/首个 SQL 语句之前）" })
      } else if (i + 1 >= lines.length || isBlankOrSqlComment(itemLine)) {
        errors.push({ docLine: i + 1, message: "@metric-use 列形式必须紧邻 SELECT 输出项（下一行必须直接是输出列，不能有空行、注释、其他锚点或 @metric 块）" })
      } else if (CLAUSE_LIKE.test(itemLine ?? "")) {
        errors.push({ docLine: i + 1, message: "@metric-use 列形式必须紧邻 SELECT 输出项（下一行不能是子句）" })
      } else {
        const actualAlias = outputAliasOf(itemLine)
        const declaredColumn = /\bcolumn\s*=\s*[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?/i.exec(metricUseRest)?.[1]
        if (declaredColumn && actualAlias && declaredColumn.toLowerCase() !== actualAlias.toLowerCase()) {
          errors.push({
            docLine: i + 1,
            message: `@metric-use column=${declaredColumn} 必须等于所紧邻输出列的别名 ${actualAlias}`,
          })
        }
        const boundAlias = (declaredColumn ?? actualAlias ?? "").toLowerCase()
        if (boundAlias && metricDefinedAliases.has(boundAlias)) {
          errors.push({
            docLine: i + 1,
            message: `同列已有 @metric 定义时不得再写 @metric-use column=${declaredColumn ?? actualAlias}：直通列由 @metric 自动继承物化`,
          })
        }
      }
    }
    if (/^\s*--\s*@rule\s*:/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "旧 @rule 锚点已废弃：质检 SQL 请下沉 sql/hive/quality/*.sql 并使用 -- @quality: <ruleCode> type=<ruleType> target=<db.table>",
      })
    }
    if (/^\s*--\s*@segment\s+dq\b/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "旧 @segment dq 已移除：质检 SQL 请下沉 sql/hive/quality/*.sql 并使用 -- @quality 锚点",
      })
    }
    if (/^\s*--\s*@metric-binding\s*:/i.test(raw)) {
      errors.push({
        docLine: i + 1,
        message: "旧 -- @metric-binding: 锚点已标记 legacy：请迁移为 -- @metric: <metricCode> + -- @metric-time: + -- @metric-drillable: + -- @metric-use: <metricCode> column=<outputAlias>",
      })
    }
    if (/^\s*--\s*@segment\s+header\b/i.test(raw)) hasSegmentHeader = true
    if (/^\s*--\s*@quality\s*:/i.test(raw)) {
      hasQualityAnchor = true
      const rest = raw.replace(/^\s*--\s*@quality\s*:\s*/i, "").trim()
      const tokens = rest.split(/\s+/).filter(Boolean)
      const options: Record<string, string> = {}
      for (const token of tokens) {
        const kv = /^([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(token)
        if (kv) options[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, "")
      }
      for (const key of Object.keys(options)) {
        if (!["type", "target", "fields", "metricref"].includes(key)) {
          errors.push({ docLine: i + 1, message: `@quality 锚点不允许键 ${key}（只允许 type/target/fields/metricRef）` })
        }
      }
      if (!options["target"]) {
        errors.push({ docLine: i + 1, message: "@quality 锚点缺少 target=<db.table>（必须为 库.表 且出现在 FROM/JOIN）" })
      } else if (!/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/.test(options["target"]!)) {
        errors.push({ docLine: i + 1, message: `@quality target=${options["target"]} 必须是 库.表（真实数据库名）` })
      }
      const ruleType = (options["type"] ?? "").toUpperCase()
      const metricRef = options["metricref"]
      if (metricRef && !/^[a-z][a-z0-9_]*$/.test(metricRef)) {
        errors.push({ docLine: i + 1, message: `@quality metricRef=${metricRef} 非法（必须是 2.2 指标编码 ^[a-z][a-z0-9_]*$）` })
      }
      if (ruleType === "METRIC_CONSISTENCY" && !metricRef) {
        errors.push({ docLine: i + 1, message: "@quality METRIC_CONSISTENCY 必须填写 metricRef=<metricCode>" })
      }
      if (metricRef && ruleType && ruleType !== "METRIC_CONSISTENCY" && ruleType !== "UPSTREAM_DOWNSTREAM_RECON") {
        errors.push({ docLine: i + 1, message: `@quality 类型 ${ruleType} 不允许填写 metricRef（仅 METRIC_CONSISTENCY 必填 / UPSTREAM_DOWNSTREAM_RECON 可选）` })
      }
    }
    if (/^\s*--\s*@metric-time\s*:/i.test(raw)) {
      const rest = raw.replace(/^\s*--\s*@metric-time\s*:\s*/i, "").trim()
      const keys: Record<string, string> = {}
      for (const part of rest.split(/[,，]\s*/)) {
        const eq = part.indexOf("=")
        if (eq > 0) keys[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim()
      }
      const missing = ["field", "grain", "role", "timezone", "alignment", "required_filter"].filter(key => !keys[key])
      if (missing.length > 0) {
        errors.push({ docLine: i + 1, message: `@metric-time 缺少键 ${missing.join("/")}（6 键齐全：field/grain/role/timezone/alignment/required_filter）` })
      }
      if (keys["grain"] && !METRIC_TIME_GRAINS.has(keys["grain"]!)) {
        errors.push({ docLine: i + 1, message: `@metric-time grain=${keys["grain"]} 非法（只允许 minute/hour/day/week/month/quarter/year）` })
      }
    }
    if (/^\s*--\s*@cleaning\s*:/i.test(raw)) {
      const rest = raw.replace(/^\s*--\s*@cleaning\s*:\s*/i, "").trim()
      const tokens = rest.split(/\s+/).filter(Boolean)
      const options: Record<string, string> = {}
      for (const token of tokens.slice(1)) {
        const kv = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.*)$/.exec(token)
        if (kv) options[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, "")
      }
      if (!options["action"]) errors.push({ docLine: i + 1, message: "@cleaning 锚点缺少 action=<封闭动作>" })
      if (!options["version"]) {
        errors.push({ docLine: i + 1, message: "@cleaning 锚点缺少 version=<vN|vN.M>" })
      } else if (!/^v\d+(\.\d+)?$/.test(options["version"]!)) {
        errors.push({ docLine: i + 1, message: `@cleaning version=${options["version"]} 非法（格式 vN / vN.M，如 v1、v2.1）` })
      }
      if (!options["target"]) {
        errors.push({ docLine: i + 1, message: "@cleaning 锚点缺少 target=<outputAlias|row>" })
      }
      if ((options["action"] === "filter-rows" || options["action"] === "dedupe") && options["target"] && options["target"] !== "row") {
        errors.push({ docLine: i + 1, message: `@cleaning action=${options["action"]} 的 target 必须为 row` })
      }
    }
    if (/^\s*--\s*@entity\s*:/i.test(raw)) {
      hasEntityAnchor = true
      const entityRest = raw.replace(/^\s*--\s*@entity\s*:\s*/i, "").trim()
      const entityToken = (entityRest.split(/[\s（(]/)[0] ?? "").replace(/[`"']/g, "").toLowerCase()
      if (entityToken) entityTargets.add(entityToken)
    }
    if (/^\s*--\s*@layer\s*:/i.test(raw)) hasLayerAnchor = true
    const codePart = stripLineComment(raw)
    if (/(?:^|;)\s*(?:CREATE(?:\s+OR\s+REPLACE)?|ALTER|DROP)\s+(?:EXTERNAL\s+)?(?:TABLE|DATABASE|SCHEMA)\b/i.test(codePart)) {
      errors.push({
        docLine: i + 1,
        message: "code-agent 不生成 DDL：禁止 CREATE/ALTER/DROP TABLE/DATABASE/SCHEMA 语句",
      })
    }
    for (const match of codePart.matchAll(/\bINSERT\s+(OVERWRITE|INTO)\s+(?:TABLE\s+)?([A-Za-z_`][A-Za-z0-9_.$`]*)/gi)) {
      const mode = (match[1] ?? "").toUpperCase() === "OVERWRITE" ? "OVERWRITE" : "INTO"
      const target = (match[2] ?? "").replace(/[`"']/g, "")
      if (target) insertStatements.push({ line: i + 1, mode, target })
    }
    // SELECT * / t.* 由后端按 DDL 业务列顺序展开，不再静态禁止；列顺序/列名仍由语料解析校验。
    // 语句切分（用于 ORDER BY 无 LIMIT 检查）
    if (!statementText.trim() && codePart.trim()) statementStart = i + 1
    statementText += `${codePart}\n`
    if (codePart.includes(";")) {
      const parts = statementText.split(";")
      for (let k = 0; k < parts.length - 1; k += 1) {
        checkStatement(statementStart, parts[k] ?? "")
      }
      statementText = parts[parts.length - 1] ?? ""
      if (statementText.trim()) statementStart = i + 1
    }
    let inComment = false
    for (let j = 0; j < raw.length; j += 1) {
      const two = raw.slice(j, j + 2)
      if (!inSingle && (two === "--" || two === "//" || two === "#")) {
        inComment = true
        break
      }
      const ch = raw[j]
      if (ch === "'" && !inComment) {
        inSingle = !inSingle
        continue
      }
      if (inSingle) continue
      if (ch === "(") {
        if (parenDepth === 0) parenStartLine = i + 1
        parenDepth += 1
      } else if (ch === ")") {
        parenDepth -= 1
        if (parenDepth < 0) errors.push({ docLine: i + 1, message: "多余的右括号" })
      }
    }
    // 模板变量形态
    const badVar = !inSingle ? /(?<!\$\{)\$\{[^}]*$/.exec(raw) : null
    if (badVar && i === lines.length - 1) errors.push({ docLine: i + 1, message: "模板变量未闭合" })
  }
  if (statementText.trim()) checkStatement(statementStart, statementText)
  if (hasSegmentHeader && !hasQualityAnchor && !hasEntityAnchor) {
    errors.push({ message: "ETL 文件头缺少 -- @entity: <db.table> 锚点" })
  }
  if (hasEntityAnchor && !hasLayerAnchor) {
    errors.push({ message: "ETL 文件头缺少独立 -- @layer: <ods|dim|dwd|dws|ads|dqc|tmp> 锚点（@entity 尾随括号（<layer>）会被扫描器丢弃，不能替代 @layer）" })
  }
  // 多语句 ETL 写模式校验（对齐后端）：INSERT OVERWRITE→OVERWRITE，INSERT INTO→APPEND；
  // 同目标多 APPEND 允许；多条 OVERWRITE 或 OVERWRITE/APPEND 混用报 DEPENDENCY_MULTIPLE_PRODUCERS；
  // 多语句目标须在 @entity 主目标表集合内，否则报 ETL_ENTITY_TARGET_MISMATCH。
  const tableRefKey = (value: string): string => value.trim().replace(/[`"']/g, "").toLowerCase()
  const sameTargetTable = (left: string, right: string): boolean => {
    if (left === right) return true
    const bare = (value: string): string => (value.includes(".") ? value.slice(value.lastIndexOf(".") + 1) : value)
    return bare(left) === bare(right)
  }
  const insertTargets = new Map<string, { target: string; overwriteLines: number[]; appendLines: number[] }>()
  for (const insert of insertStatements) {
    const key = tableRefKey(insert.target)
    if (!key) continue
    const entry = insertTargets.get(key) ?? { target: insert.target, overwriteLines: [], appendLines: [] }
    if (insert.mode === "OVERWRITE") entry.overwriteLines.push(insert.line)
    else entry.appendLines.push(insert.line)
    insertTargets.set(key, entry)
  }
  for (const entry of insertTargets.values()) {
    if (entry.overwriteLines.length > 1) {
      errors.push({
        docLine: entry.overwriteLines[1],
        message: `DEPENDENCY_MULTIPLE_PRODUCERS: 同一目标表 ${entry.target} 存在多条 INSERT OVERWRITE（第 ${entry.overwriteLines.join("、")} 行）；同目标允许多条 INSERT INTO（APPEND），但多条 OVERWRITE 或 OVERWRITE/INSERT INTO 混用会被拒绝`,
      })
    } else if (entry.overwriteLines.length === 1 && entry.appendLines.length > 0) {
      errors.push({
        docLine: entry.appendLines[0],
        message: `DEPENDENCY_MULTIPLE_PRODUCERS: 同一目标表 ${entry.target} 混用 INSERT OVERWRITE（第 ${entry.overwriteLines[0]} 行）与 INSERT INTO（第 ${entry.appendLines.join("、")} 行）；同目标只允许多条 INSERT INTO（APPEND）`,
      })
    }
  }
  if (insertStatements.length > 1 && entityTargets.size > 0) {
    for (const insert of insertStatements) {
      const key = tableRefKey(insert.target)
      if (!key) continue
      const matched = [...entityTargets].some(entity => sameTargetTable(entity, key))
      if (matched) continue
      errors.push({
        docLine: insert.line,
        message: `ETL_ENTITY_TARGET_MISMATCH: 多语句 ETL 目标表 ${insert.target} 不在 @entity 主目标表集合（${[...entityTargets].join("、")}）内`,
      })
    }
  }
  if (inSingle) errors.push({ message: "存在未闭合的单引号字符串" })
  if (parenDepth > 0) errors.push({ docLine: parenStartLine, message: `括号未闭合（起点行 ${parenStartLine}，嵌套差 ${parenDepth}）` })
  return errors
}

function readSandboxFile(root: string, file: string): string {
  const abs = resolveInsideWorkspace(root, file)
  if (!fs.existsSync(abs)) throw new ToolFailure(ErrCodes.VDS_NOT_FOUND, `文件不存在: ${file}`)
  return fs.readFileSync(abs, "utf8")
}

function engineCommand(): string | undefined {
  const cmd = process.env[ENGINE_CMD_ENV]?.trim()
  return cmd ? cmd : undefined
}

interface EngineRun {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
  elapsedMs: number
  error?: string
}

/** 调用外部引擎命令：`.js/.cjs/.mjs` 走当前 node 执行，其余直接 spawn；超时/非零退出均视为失败。 */
function runEngine(cmd: string, args: string[]): EngineRun {
  const started = Date.now()
  const isNodeScript = /\.(?:c|m)?js$/i.test(cmd)
  const result = isNodeScript
    ? spawnSync(process.execPath, [cmd, ...args], { encoding: "utf8", timeout: ENGINE_TIMEOUT_MS, windowsHide: true })
    : spawnSync(cmd, args, { encoding: "utf8", timeout: ENGINE_TIMEOUT_MS, windowsHide: true })
  const elapsedMs = Date.now() - started
  const stdout = typeof result.stdout === "string" ? result.stdout : ""
  const stderr = typeof result.stderr === "string" ? result.stderr : ""
  if (result.error) {
    return { ok: false, status: result.status, stdout, stderr, elapsedMs, error: result.error.message }
  }
  return { ok: result.status === 0, status: result.status, stdout, stderr, elapsedMs }
}

/** 引擎 stderr → 带行号（识别 `line N` / `行 N`）的沙箱错误清单。 */
function engineFailureIssues(stderr: string, fallback: string): SandboxIssue[] {
  const text = stderr.trim() || fallback
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const match = /(?:line|行)\s*[:#]?\s*(\d+)/i.exec(line)
      const docLine = match ? Number(match[1]) : undefined
      return docLine !== undefined ? { docLine, message: line } : { message: line }
    })
}

/**
 * sandbox_sqlDryrun：静态 lint 必过；配置了 DATAFORGE_SANDBOX_ENGINE_CMD 时真实执行并通过才 verified=true。
 * 未配置引擎（或仅静态 lint 通过）时 verified=false 并显式标注「未验证」，不满足三绿门。
 */
export function sqlDryrun(root: string, file: string): SandboxResult {
  const content = readSandboxFile(root, file)
  const engine = engineOf(file)
  const lintErrors = staticLint(content)
  if (lintErrors.length > 0) {
    return {
      ok: false,
      verified: false,
      errors: lintErrors,
      warning: `静态 lint 未通过（${engine}）；dry-run 未通过，不满足三绿门`,
    }
  }
  const cmd = engineCommand()
  if (!cmd) {
    return {
      ok: true,
      verified: false,
      errors: [],
      warning: `沙箱引擎（${engine}）的真实 dry-run 尚未接入（未配置 ${ENGINE_CMD_ENV}）；结果仅为静态 lint（未验证），不满足三绿门`,
    }
  }
  const run = runEngine(cmd, [resolveInsideWorkspace(root, file)])
  if (!run.ok) {
    return {
      ok: false,
      verified: false,
      errors: engineFailureIssues(run.stderr, run.error ?? `引擎 dry-run 失败（exit ${run.status}）`),
      metrics: { elapsedMs: run.elapsedMs },
      warning: `引擎 dry-run 失败（${engine}，${run.elapsedMs}ms）`,
    }
  }
  return { ok: true, verified: true, errors: [], metrics: { elapsedMs: run.elapsedMs } }
}

export interface RunTestOptions {
  expectedRows?: number
  tolerance?: number
}

/** sandbox_runTest：静态 lint + 引擎样例执行；期望行数断言仅在真实执行后生效（±tolerance）。 */
export function runTest(root: string, file: string, fixtureId: string, options?: RunTestOptions): SandboxResult {
  const fixture = resolveInsideWorkspace(root, `sandbox/fixtures/${fixtureId}.csv`)
  if (!fs.existsSync(fixture)) {
    return { ok: false, verified: false, warning: `fixture 不存在: sandbox/fixtures/${fixtureId}.csv`, errors: [] }
  }
  const content = readSandboxFile(root, file)
  const engine = engineOf(file)
  const lintErrors = staticLint(content)
  const declaredRows = Math.max(0, fs.readFileSync(fixture, "utf8").split("\n").filter((l) => l.trim() !== "").length - 1)
  if (lintErrors.length > 0) {
    return {
      ok: false,
      verified: false,
      errors: lintErrors,
      metrics: { rows: declaredRows },
      warning: `静态 lint 未通过（${engine}）；样例执行未运行，不满足三绿门`,
    }
  }
  const cmd = engineCommand()
  if (!cmd) {
    const expected = options?.expectedRows
    return {
      ok: expected === undefined,
      verified: false,
      errors: expected === undefined
        ? []
        : [{ message: `未接入引擎运行时，无法核对样例执行行数（fixture 声明 ${declaredRows} 行，预期 ${expected} 行）` }],
      metrics: { rows: declaredRows },
      warning: `沙箱引擎（${engine}）尚未接入（未配置 ${ENGINE_CMD_ENV}）；样例未真实执行（未验证），行数为 fixture 声明值`,
    }
  }
  const run = runEngine(cmd, [resolveInsideWorkspace(root, file), fixture])
  if (!run.ok) {
    return {
      ok: false,
      verified: false,
      errors: engineFailureIssues(run.stderr, run.error ?? `样例执行失败（exit ${run.status}）`),
      metrics: { rows: declaredRows, elapsedMs: run.elapsedMs },
      warning: `样例执行失败（${engine}，${run.elapsedMs}ms）`,
    }
  }
  const tolerance = Math.max(0, options?.tolerance ?? 0)
  const expectedRows = options?.expectedRows
  const rowsOk = expectedRows === undefined || Math.abs(declaredRows - expectedRows) <= tolerance
  return {
    ok: rowsOk,
    verified: true,
    errors: rowsOk
      ? []
      : [{ message: `样例执行行数 ${declaredRows} 与预期 ${expectedRows} 不一致（容差 ±${tolerance}）` }],
    metrics: { rows: declaredRows, elapsedMs: run.elapsedMs },
    ...(rowsOk ? {} : { warning: `样例执行行数核对未通过：实际 ${declaredRows}，预期 ${expectedRows}（容差 ±${tolerance}）` }),
  }
}

interface FixtureTable {
  header: string[]
  rows: string[][]
}

function readFixture(path: string): FixtureTable {
  const lines = fs.readFileSync(path, "utf8").split("\n").filter((l) => l.trim() !== "")
  const header = (lines[0] ?? "").replace(/^\uFEFF/, "").split(",").map((h) => h.trim().toLowerCase())
  const rows = lines.slice(1).map((line) => line.split(",").map((c) => c.trim()))
  return { header, rows }
}

function cellIsNull(cell: string | undefined): boolean {
  const value = (cell ?? "").trim()
  return value === "" || /^null$/i.test(value)
}

function cellNumber(cell: string | undefined): number | undefined {
  if (cellIsNull(cell)) return undefined
  const value = Number(cell)
  return Number.isFinite(value) ? value : undefined
}

interface Comparison {
  column: string
  operator: string
  literal: number
}

function nullCheckColumns(sql: string): string[] {
  const cols = new Set<string>()
  const patterns = [
    /([A-Za-z_][\w]*)\s+IS\s+NULL/gi,
    /TRIM\(\s*([A-Za-z_][\w]*)\s*\)\s*=\s*''/gi,
    /([A-Za-z_][\w]*)\s*=\s*''/gi,
  ]
  for (const pattern of patterns) {
    let match: RegExpExecArray | null
    while ((match = pattern.exec(sql)) !== null) {
      const col = match[1]?.toLowerCase()
      if (col && !["select", "where", "and", "or"].includes(col)) cols.add(col)
    }
  }
  return [...cols]
}

function numericComparisons(sql: string): Comparison[] {
  const out: Comparison[] = []
  const pattern = /([A-Za-z_][\w]*)\s*(<=|>=|<>|!=|=|<|>)\s*(-?\d+(?:\.\d+)?)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(sql)) !== null) {
    const column = match[1]!.toLowerCase()
    if (column === "select") continue
    out.push({ column, operator: match[2]!, literal: Number(match[3]) })
  }
  return out
}

function groupByColumns(sql: string): string[] {
  const match = /GROUP\s+BY\s+([\s\S]+?)(?:\s+HAVING\b|;|$)/i.exec(sql)
  if (!match) return []
  return match[1]!
    .split(",")
    .map((token) => token.trim().replace(/[`"]/g, "").toLowerCase())
    .map((token) => {
      const parts = token.split(/\s+/)[0] ?? ""
      return parts.includes(".") ? parts.slice(parts.lastIndexOf(".") + 1) : parts
    })
    .filter(Boolean)
}

function evaluateComparisons(value: number, comparisons: Comparison[]): boolean {
  return comparisons.some(({ operator, literal }) => {
    switch (operator) {
      case "<": return value < literal
      case "<=": return value <= literal
      case ">": return value > literal
      case ">=": return value >= literal
      case "=": return value === literal
      case "!=":
      case "<>": return value !== literal
      default: return false
    }
  })
}

/** 基于 fixture 的确定性规则评估（NOT_NULL / VALUE_RANGE / PRIMARY_KEY_UNIQUE）。 */
function evaluateQualityFixture(
  anchor: QualityRuleAnchor,
  table: FixtureTable,
): number {
  const type = (anchor.type ?? "").toUpperCase()
  const sql = anchor.sql
  if (type === "NOT_NULL" || (type === "VALUE_RANGE" && nullCheckColumns(sql).length > 0)) {
    const nullCols = nullCheckColumns(sql)
    const comparisons = type === "VALUE_RANGE" ? numericComparisons(sql) : []
    let violations = 0
    for (const row of table.rows) {
      let bad = false
      for (const col of nullCols) {
        const idx = table.header.indexOf(col)
        if (idx >= 0 && cellIsNull(row[idx])) bad = true
      }
      for (const comparison of comparisons) {
        const idx = table.header.indexOf(comparison.column)
        if (idx < 0) continue
        const value = cellNumber(row[idx])
        if (value !== undefined && evaluateComparisons(value, [comparison])) bad = true
      }
      if (bad) violations += 1
    }
    return violations
  }
  if (type === "VALUE_RANGE") {
    const comparisons = numericComparisons(sql)
    let violations = 0
    for (const row of table.rows) {
      let bad = false
      for (const comparison of comparisons) {
        const idx = table.header.indexOf(comparison.column)
        if (idx < 0) continue
        const value = cellNumber(row[idx])
        if (value !== undefined && evaluateComparisons(value, [comparison])) bad = true
      }
      if (bad) violations += 1
    }
    return violations
  }
  if (type === "PRIMARY_KEY_UNIQUE") {
    const keys = groupByColumns(sql)
    if (keys.length === 0) return 0
    const indexes = keys.map((key) => table.header.indexOf(key))
    if (indexes.some((idx) => idx < 0)) return 0
    const counts = new Map<string, number>()
    for (const row of table.rows) {
      const groupKey = indexes.map((idx) => row[idx] ?? "").join("\u0001")
      counts.set(groupKey, (counts.get(groupKey) ?? 0) + 1)
    }
    let duplicates = 0
    for (const count of counts.values()) {
      if (count > 1) duplicates += count - 1
    }
    return duplicates
  }
  return 0
}

export interface RunDqRuleOptions {
  /** 预期违规数（显式断言）；仅当断言通过时才给出 ok=true + verified=true。 */
  expectedViolations?: number
}

/** sandbox_runDqRule：解析 sql/{engine}/quality/*.sql 的 @quality 锚点；fixture 可用时做确定性规则评估。
 * 不支持的 ruleType 或缺 fixture 时 verified=false；提供 expectedViolations 且断言通过才 verified=true。 */
export function runDqRule(root: string, dqFile: string, ruleId: string, fixtureId?: string, options?: RunDqRuleOptions): SandboxResult {
  const content = readSandboxFile(root, dqFile)
  const anchors = parseQualityAnchors(content)
  const anchor = anchors.find((item) => item.ruleCode === ruleId)
    ?? anchors.find((item) => item.ruleCode.includes(ruleId))
  if (!anchor) {
    const legacy = /^\s*--\s*@rule\s*:/im.test(content)
    return {
      ok: false,
      verified: false,
      warning: legacy
        ? `未找到 @quality 锚点 ${ruleId}（检测到旧 @rule 锚点，请迁移到 sql/hive/quality/*.sql 并改写为 -- @quality: <ruleCode> type=<ruleType>）`
        : `DQ 规则 @quality 锚点未找到: ${ruleId}`,
      errors: [],
    }
  }
  const type = (anchor.type ?? "").toUpperCase()
  if (!(SUPPORTED_DQ_TYPES as readonly string[]).includes(type)) {
    return {
      ok: false,
      verified: false,
      errors: [],
      warning: `DQ 规则 ${ruleId} 的 ruleType=${type || "<缺失>"} 不在确定性样例评估支持范围（${SUPPORTED_DQ_TYPES.join(" / ")}），无法验证，不满足三绿门`,
    }
  }
  const fixturePath = resolveInsideWorkspace(root, `sandbox/fixtures/${fixtureId ?? "default"}.csv`)
  if (!fs.existsSync(fixturePath)) {
    return {
      ok: true,
      verified: false,
      warning: `DQ 规则 ${ruleId}（${type}）已静态解析；无 fixture，未执行样例（未验证）`,
      errors: [],
    }
  }
  const table = readFixture(fixturePath)
  const violations = evaluateQualityFixture(anchor, table)
  const expected = options?.expectedViolations
  if (expected === undefined) {
    return {
      ok: true,
      verified: false,
      errors: [],
      metrics: { violations },
      warning: `DQ 规则 ${ruleId} 样例违规数 ${violations}；未提供 expectedViolations 预期断言（未验证），不满足三绿门`,
    }
  }
  const passed = violations === expected
  return {
    ok: passed,
    verified: passed,
    errors: passed ? [] : [{ message: `DQ 规则 ${ruleId} 样例违规数 ${violations} 与预期 ${expected} 不一致` }],
    metrics: { violations },
    ...(passed ? {} : { warning: `DQ 规则 ${ruleId} 预期断言未通过：实际违规 ${violations}，预期 ${expected}` }),
  }
}
