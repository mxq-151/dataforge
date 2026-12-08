import type { LedgerRequirement } from "../doc-ledger"

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function identifierAnchor(content: string, token: string): boolean {
  const normalized = token.trim().replace(/^`|`$/g, "")
  if (!normalized) return false
  const escaped = escapeRegExp(normalized)
  // 编码/符号不能作为更长标识符的子串命中；中文/表名允许普通出现。
  if (/^[A-Za-z0-9_.:$-]+$/.test(normalized)) {
    return new RegExp(`(?<![A-Za-z0-9_.:-])${escaped}(?![A-Za-z0-9_.:-])`, "i").test(content)
  }
  return content.includes(normalized)
}

function designAnchors(item: LedgerRequirement): string[] {
  const fields = item.fields
  const values = [
    item.table,
    fields.table,
    fields["目标表"],
    fields["目标表名"],
    fields["表名"],
    fields["物理表名"],
    fields["结果表"],
    fields["输出表"],
    fields["表设计"],
    item.name && /[_.]/.test(item.name) ? item.name : "",
  ].filter((value): value is string => Boolean(value))
  return [...new Set(values)]
}

/** 无目标表时，来源/目标字段必须有真实映射表达式，而不是两个词分别出现。 */
function fieldMappingAnchor(content: string, item: LedgerRequirement): boolean {
  const fields = item.fields
  const source = fields.sourceField ?? fields["来源字段"] ?? fields["源字段"]
  const target = fields.targetField ?? fields["目标字段"] ?? fields["落库字段"]
  if (!source || !target || source === target) return false
  const sourceName = String(source).split(".").pop() ?? source
  const targetName = String(target).split(".").pop() ?? target
  if (!sourceName || !targetName) return false
  const sourcePattern = escapeRegExp(sourceName)
  const targetPattern = escapeRegExp(targetName)
  const mapping = new RegExp(
    `(?:` +
      `\\b${sourcePattern}\\b\\s*(?:AS|->|→)\\s*\\b${targetPattern}\\b|` +
      `\\b${targetPattern}\\b\\s*(?:=|:=)\\s*[^,;\\n]*\\b${sourcePattern}\\b|` +
      `\\b${sourcePattern}\\b\\s*->\\s*\\b${targetPattern}\\b` +
    `)`,
    "i",
  )
  return mapping.test(content)
}

/**
 * 生成与原文等长的“可执行代码掩码”：注释和字符串内容替换为空格。
 * 不追求完整 parser，但必须覆盖 SQL/Python `--`、`#`、块注释和常见引号，
 * 防止 `-- function foo()` 或 `'M001'` 冒充真实声明/编码引用。
 */
export function executableCodeMask(content: string): string {
  const chars = [...content]
  let state: "code" | "line-comment" | "block-comment" | "single" | "double" | "backtick" | "dollar" = "code"
  let blockDepth = 0
  let dollarTag = ""
  const blank = (index: number): void => {
    if (chars[index] !== "\n") chars[index] = " "
  }
  for (let index = 0; index < chars.length; index += 1) {
    const current = chars[index]
    const next = chars[index + 1]
    if (state === "code") {
      // PostgreSQL dollar quote：$$...$$ 或 $tag$...$tag$。普通 $param/$1
      // 因为没有第二个 $，不会进入该状态。
      if (current === "$") {
        const rest = chars.slice(index).join("")
        const open = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(rest)?.[0]
        if (open) {
          dollarTag = open
          for (let offset = 0; offset < open.length; offset += 1) blank(index + offset)
          index += open.length - 1
          state = "dollar"
          continue
        }
      }
      if (current === "-" && next === "-") {
        blank(index); blank(index + 1); index += 1; state = "line-comment"
      } else if (current === "/" && next === "*") {
        blank(index); blank(index + 1); index += 1; state = "block-comment"; blockDepth = 1
      } else if (current === "#") {
        blank(index); state = "line-comment"
      } else if (current === "'") {
        blank(index); state = "single"
      } else if (current === '"') {
        blank(index); state = "double"
      } else if (current === "`") {
        blank(index); state = "backtick"
      }
      continue
    }
    if (state === "line-comment") {
      if (current === "\n") state = "code"
      else blank(index)
      continue
    }
    if (state === "block-comment") {
      if (current === "/" && next === "*") {
        // PostgreSQL 允许嵌套块注释；其他语言即使不允许，按嵌套处理也只会
        // 更保守地掩码，不会把注释内容误当真实实现。
        blockDepth += 1
        blank(index); blank(index + 1); index += 1
      } else if (current === "*" && next === "/") {
        blockDepth -= 1
        blank(index); blank(index + 1); index += 1
        if (blockDepth === 0) state = "code"
      } else blank(index)
      continue
    }
    if (state === "dollar") {
      if (chars.slice(index, index + dollarTag.length).join("") === dollarTag) {
        for (let offset = 0; offset < dollarTag.length; offset += 1) blank(index + offset)
        index += dollarTag.length - 1
        state = "code"
      } else blank(index)
      continue
    }
    if (state === "single" || state === "double" || state === "backtick") {
      const quote = state === "single" ? "'" : state === "double" ? '"' : "`"
      if (current === "\\" && index + 1 < chars.length) {
        blank(index); blank(index + 1); index += 1
        continue
      }
      if (current === quote) {
        blank(index)
        state = "code"
      } else blank(index)
    }
  }
  return chars.join("")
}

const GENERIC_CODE_TOKENS = new Set([
  "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "group", "by",
  "order", "having", "limit", "union", "all", "distinct", "case", "when", "then", "else", "end",
  "count", "sum", "avg", "min", "max", "cast", "coalesce", "null", "is", "not", "and", "or",
  "as", "on", "in", "exists", "over", "partition", "row_number", "rank", "dense_rank",
  "id", "code", "name", "type", "status", "date", "dt", "value", "amount", "table", "field",
])

const CONTROL_STRUCTURE_TOKENS = new Set([
  "if", "else", "for", "foreach", "while", "do", "switch", "case", "catch",
  "finally", "with", "return", "throw", "try", "match", "loop", "unless",
])

/** 模型自报符号必须是真实声明，而不是 SELECT/switch/id 等通用或控制子串。 */
function declaredSymbolAnchor(content: string, rawSymbol: string): boolean {
  const symbol = rawSymbol.trim().replace(/^`|`$/g, "")
  if (
    symbol.length < 3 ||
    GENERIC_CODE_TOKENS.has(symbol.toLowerCase()) ||
    CONTROL_STRUCTURE_TOKENS.has(symbol.toLowerCase())
  ) return false
  if (!/^[A-Za-z_$][A-Za-z0-9_$.:-]*$/.test(symbol)) return false
  const escaped = escapeRegExp(symbol)
  // 不使用“任意 identifier(...) {”：它会把 switch/for/catch 等控制结构
  // 误判为函数。只接受显式声明关键字、Python def 或有返回类型的函数声明。
  const declaration = new RegExp(
    `(?:` +
      `\\b(?:function|class|interface|enum|object|def|val|var|let|const)\\s+${escaped}\\b|` +
      // 无 def 的 Java/Scala 方法必须带至少一个显式修饰符；不接受任意
      // “类型/单词 + name(...) {”，避免 if ready(...)、switch classify(...)
      // 等控制前缀或普通调用被当成方法声明。
      `\\b(?:private|public|protected|static|final|abstract|suspend|override)\\s+` +
      `(?:(?:private|public|protected|static|final|abstract|suspend|override)\\s+)*` +
      `(?:[A-Za-z_$][\\w$<>,\\[\\]?]*(?:\\s*\\.[A-Za-z_$][\\w$]*)*\\s+)?` +
      `${escaped}\\s*\\([^)]*\\)\\s*(?::[^={;]+)?\\{` +
    `)`,
    "i",
  )
  return declaration.test(content)
}

export function requirementAnchorPresent(
  item: LedgerRequirement,
  rawContent: string,
  symbols: readonly string[] = [],
): boolean {
  const content = executableCodeMask(rawContent)
  for (const symbol of symbols) {
    // 稳定编码/目标表仍可直接出现；普通实现符号必须有声明。
    const stable = [item.id, item.fields.code, item.table, item.fields.table]
      .filter((value): value is string => Boolean(value))
    if (stable.some((value) => value === symbol || value.endsWith(`:${symbol}`))) {
      if (identifierAnchor(content, symbol)) return true
    } else if (declaredSymbolAnchor(content, symbol)) {
      return true
    }
  }
  const code = item.fields.code
  if (code && !/^D\d{3,}$/i.test(code) && identifierAnchor(content, code)) return true
  if (item.type !== "design" && identifierAnchor(content, item.id)) return true
  if (item.type === "design") {
    const anchors = designAnchors(item)
    for (const anchor of anchors) {
      if (identifierAnchor(content, anchor)) return true
    }
    if (fieldMappingAnchor(content, item)) return true
  }
  return false
}
