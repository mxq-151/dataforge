/**
 * 调度代码头 v2（块注释）解析与校验：
 * 字段顺序固定 备注 → 引擎 → 依赖 → 程序参数 → 数据源；禁止 @数仓。
 * 仅对块注释代码头做强制校验；旧行注释头（style=line）沿用兼容解析，不做门禁阻断。
 */
export const SCHEDULING_HEADER_FIELDS = ["备注", "引擎", "依赖", "程序参数", "数据源"] as const
export const SCHEDULING_HEADER_ENGINES = ["hive", "doris", "starrocks", "spark", "flink", "clickhouse", "mysql", "pg"] as const
export const FORBIDDEN_HEADER_FIELDS = ["数仓"] as const

export interface ParsedSchedulingHeader {
  present: boolean
  style: "block" | "line" | "none"
  fields: Record<string, string>
  order: string[]
  /** 解析到但未识别的字段名（含历史废弃字段）。 */
  unknownFields: string[]
}

export interface SchedulingHeaderIssue {
  code: string
  message: string
}

function normalizeKey(key: string): string {
  return key.trim()
}

/** 解析文件顶部代码头（块注释优先，其次旧式行注释）。 */
export function parseSchedulingHeader(content: string): ParsedSchedulingHeader {
  const result: ParsedSchedulingHeader = { present: false, style: "none", fields: {}, order: [], unknownFields: [] }
  const text = String(content ?? "").replace(/^\uFEFF/, "")
  const lines = text.split(/\r?\n/)
  let i = 0
  while (i < lines.length && !(lines[i] ?? "").trim()) i += 1
  if (i >= lines.length) return result
  const first = (lines[i] ?? "").trim()
  if (first.startsWith("/*")) {
    let closed = false
    for (; i < lines.length; i += 1) {
      let line = (lines[i] ?? "").trim()
      const closeIdx = line.indexOf("*/")
      const hadClose = closeIdx !== -1
      if (hadClose) line = line.slice(0, closeIdx)
      line = line.replace(/^\/\*+\s?/, "").replace(/^\*\s?/, "").trim()
      const match = /^@([^\s:：]+)\s*[:：]\s*(.*)$/.exec(line)
      if (match) {
        const key = normalizeKey(match[1] ?? "")
        if (key) {
          result.present = true
          result.style = "block"
          result.order.push(key)
          result.fields[key] = (match[2] ?? "").trim()
          if (!(SCHEDULING_HEADER_FIELDS as readonly string[]).includes(key) && !(FORBIDDEN_HEADER_FIELDS as readonly string[]).includes(key)) {
            result.unknownFields.push(key)
          }
        }
      }
      if (hadClose) { closed = true; break }
    }
    if (!closed && result.present) result.unknownFields.push("__unclosed_block__")
    return result
  }
  // 旧式行注释头（仅兼容识别；只认调度代码头字段，避免把 VDS 锚点 -- @publish/-- @entity 误判为旧代码头）
  const legacyKeys = new Set<string>([...SCHEDULING_HEADER_FIELDS, ...FORBIDDEN_HEADER_FIELDS])
  for (; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim()
    if (!trimmed) continue
    if (!/^(?:--|\/\/|#)/.test(trimmed)) break
    const match = /^(?:--|\/\/|#)\s*@([^\s:：]+)\s*[:：]\s*(.*)$/.exec(trimmed)
    if (!match) continue
    const key = normalizeKey(match[1] ?? "")
    if (!key || !legacyKeys.has(key)) continue
    result.present = true
    result.style = "line"
    result.order.push(key)
    result.fields[key] = (match[2] ?? "").trim()
  }
  return result
}

function declaredVariables(programArgs: string): Set<string> {
  const vars = new Set<string>()
  for (const match of programArgs.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const name = match[1]
    if (name) vars.add(name)
  }
  return vars
}

function referencedVariables(content: string): Set<string> {
  const vars = new Set<string>()
  for (const match of content.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const name = match[1]
    if (name) vars.add(name)
  }
  return vars
}

function bodyAfterBlockHeader(content: string): string {
  const text = String(content ?? "").replace(/^\uFEFF/, "")
  const leading = text.trimStart()
  if (!leading.startsWith("/*")) return text
  const close = leading.indexOf("*/")
  return close === -1 ? "" : leading.slice(close + 2)
}

export interface ValidateSchedulingHeaderOptions {
  /** true = 强制要求存在块注释代码头（ETL/quality SQL 与 JVM 源码）。 */
  requireBlock?: boolean
}

/**
 * 确定性补全代码头 @依赖：仅当块注释代码头存在且当前值为「无」/空时替换为给定依赖值；
 * 已有显式依赖或非块注释头保持不变。
 */
export function fillHeaderDependency(
  content: string,
  dependency: string,
): { content: string; changed: boolean; previous: string } {
  const value = String(dependency ?? "").trim()
  const parsed = parseSchedulingHeader(content)
  const previous = (parsed.fields["依赖"] ?? "").trim()
  if (!value || value === "无" || /\s/.test(value)) return { content, changed: false, previous }
  if (parsed.style !== "block") return { content, changed: false, previous }
  if (previous && previous !== "无") return { content, changed: false, previous }
  const lines = content.split("\n")
  const index = lines.findIndex((line, i) => i < 20 && /^\s*\*\s*@依赖\s*[:：]/.test(line))
  if (index < 0) return { content, changed: false, previous }
  const replaced = lines[index]!.replace(/^(\s*\*\s*@依赖\s*[:：]\s*).*$/, `$1${value}`)
  if (replaced === lines[index]) return { content, changed: false, previous }
  lines[index] = replaced
  return { content: lines.join("\n"), changed: true, previous }
}

/** 校验 v2 块代码头；非块注释头在 requireBlock 下报缺失，否则兼容旧文件不阻断。 */
export function validateSchedulingHeader(
  content: string,
  file?: string,
  options?: ValidateSchedulingHeaderOptions,
): SchedulingHeaderIssue[] {
  const parsed = parseSchedulingHeader(content)
  if (parsed.style !== "block") {
    if (options?.requireBlock) {
      if (parsed.style === "line") {
        return [{
          code: "VDS_GATE_HEADER_LEGACY",
          message: "检测到旧式行注释代码头，请迁移为顶部 /* ... */ 块代码头（v2 规范 5 字段：@备注/@引擎/@依赖/@程序参数/@数据源，禁止 @数仓）",
        }]
      }
      return [{
        code: "VDS_GATE_HEADER_MISSING",
        message: "缺少顶部 /* ... */ 块代码头（v2 规范 5 字段：@备注/@引擎/@依赖/@程序参数/@数据源，禁止 @数仓）",
      }]
    }
    return []
  }
  const issues: SchedulingHeaderIssue[] = []
  const add = (code: string, message: string) => issues.push({ code, message })
  const isSql = file ? file.toLowerCase().endsWith(".sql") : true

  if (!parsed.present) {
    add("VDS_GATE_HEADER_EMPTY", "文件顶部块注释未包含 @字段 声明")
    return issues
  }
  for (const forbidden of FORBIDDEN_HEADER_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(parsed.fields, forbidden)) {
      add("VDS_GATE_HEADER_FORBIDDEN_FIELD", `代码头禁止字段 @${forbidden}，请删除`)
    }
  }
  const missing = SCHEDULING_HEADER_FIELDS.filter((field) => !Object.prototype.hasOwnProperty.call(parsed.fields, field))
  if (missing.length > 0) {
    add("VDS_GATE_HEADER_MISSING_FIELD", `代码头缺少字段：${missing.map((field) => `@${field}`).join("、")}`)
  }
  const emptyFields = SCHEDULING_HEADER_FIELDS.filter((field) =>
    Object.prototype.hasOwnProperty.call(parsed.fields, field) && !(parsed.fields[field] ?? "").trim(),
  )
  if (emptyFields.length > 0) {
    add("VDS_GATE_HEADER_EMPTY_FIELD", `代码头字段不得为空（无值写「无」）：${emptyFields.map((field) => `@${field}`).join("、")}`)
  }
  const declaredOrder = SCHEDULING_HEADER_FIELDS.filter((field) => parsed.order.includes(field))
  const actualOrder = parsed.order.filter((field) => (SCHEDULING_HEADER_FIELDS as readonly string[]).includes(field))
  if (declaredOrder.join("|") !== actualOrder.join("|")) {
    add("VDS_GATE_HEADER_ORDER", `代码头字段顺序必须为：${SCHEDULING_HEADER_FIELDS.map((field) => `@${field}`).join(" → ")}`)
  }
  const engine = parsed.fields["引擎"] ?? ""
  if (engine && !(SCHEDULING_HEADER_ENGINES as readonly string[]).includes(engine)) {
    add("VDS_GATE_HEADER_ENGINE_INVALID", `@引擎=${engine} 非法（只允许 ${SCHEDULING_HEADER_ENGINES.join(" / ")}）`)
  }
  if (engine && file) {
    const normalized = file.replaceAll("\\", "/")
    let expected = ""
    if (normalized.startsWith("sql/")) expected = normalized.split("/")[1] ?? ""
    else if (normalized.startsWith("spark-app/")) expected = "spark"
    else if (normalized.startsWith("flink-app/")) expected = "flink"
    if (expected && engine !== expected) {
      add("VDS_GATE_HEADER_ENGINE_MISMATCH", `@引擎=${engine} 与落位文件 ${file} 期望引擎 ${expected} 不一致`)
    }
  }
  const dependency = parsed.fields["依赖"] ?? ""
  if (dependency && dependency !== "无" && /\s/.test(dependency)) {
    add("VDS_GATE_HEADER_DEPENDENCY_INVALID", "@依赖 不得包含空白字符（多个任务用英文逗号分隔，无依赖写「无」）")
  }
  const datasource = parsed.fields["数据源"] ?? ""
  if (/\s/.test(datasource)) {
    add("VDS_GATE_HEADER_DATASOURCE_INVALID", "@数据源 名称不得包含空白字符")
  }
  if (isSql && (datasource === "无" || datasource === "")) {
    add("VDS_GATE_HEADER_DATASOURCE_REQUIRED", "SQL 任务必须声明已注册的 @数据源 名称（不得写「无」）")
  }
  const programArgs = parsed.fields["程序参数"] ?? ""
  const declared = declaredVariables(programArgs)
  const referenced = referencedVariables(bodyAfterBlockHeader(content))
  const undeclared = [...referenced].filter((name) => !declared.has(name))
  if (undeclared.length > 0) {
    add("VDS_GATE_HEADER_VAR_UNDECLARED", `文件引用的变量未在 @程序参数 声明：${undeclared.map((name) => `\${${name}}`).join("、")}`)
  }
  // JVM 源码变量是在代码里解析的参数名，不要求 `${}` 字面量出现在正文，仅 SQL 检查未使用声明
  if (isSql) {
    const unused = [...declared].filter((name) => !referenced.has(name))
    if (unused.length > 0) {
      add("VDS_GATE_HEADER_VAR_UNUSED", `@程序参数 声明了未使用的变量：${unused.map((name) => `\${${name}}`).join("、")}`)
    }
  }
  return issues
}
