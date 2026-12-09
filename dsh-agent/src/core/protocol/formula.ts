/** formula 微型语法递归下降解析器（00 §7.4，约 50 行，非正则）。
 *
 * formula := term (('+'|'-'|'*'|'/') term)*
 * term    := factor (('*'|'/') factor)*
 * factor  := NUMBER | IDENT | '(' formula ')' | '-' factor
 * IDENT   := [A-Z][A-Za-z0-9_]*
 */
export interface FormulaIssue {
  rule: string
  level: "error" | "warn"
  message: string
  pos?: number
}

export function parseFormula(input: string): { ok: boolean; identifiers: string[]; issues: FormulaIssue[] } {
  const identifiers: string[] = []
  const issues: FormulaIssue[] = []
  let i = 0

  const peek = () => input[i]
  const skip = () => {
    while (i < input.length && /\s/.test(input[i]!)) i += 1
  }

  function formula(depth: number): boolean {
    if (depth > 32) {
      issues.push({ rule: "R-M2", level: "error", message: "formula 嵌套过深", pos: i })
      return false
    }
    if (!term(depth)) return false
    for (;;) {
      skip()
      const op = peek()
      if (op === "+" || op === "-") {
        i += 1
        if (!term(depth)) return false
      } else return true
    }
  }

  function term(depth: number): boolean {
    if (!factor(depth)) return false
    for (;;) {
      skip()
      const op = peek()
      if (op === "*" || op === "/") {
        i += 1
        if (!factor(depth)) return false
      } else return true
    }
  }

  function factor(depth: number): boolean {
    skip()
    const ch = peek()
    if (ch === undefined) {
      issues.push({ rule: "R-M2", level: "error", message: "formula 意外结束", pos: i })
      return false
    }
    if (ch === "(") {
      i += 1
      if (!formula(depth + 1)) return false
      skip()
      if (peek() !== ")") {
        issues.push({ rule: "R-M2", level: "error", message: `缺少右括号 @${i}`, pos: i })
        return false
      }
      i += 1
      return true
    }
    if (ch === "-") {
      i += 1
      return factor(depth + 1)
    }
    if (/[0-9]/.test(ch)) {
      while (i < input.length && /[0-9.]/.test(input[i]!)) i += 1
      return true
    }
    if (/[A-Z]/.test(ch)) {
      const start = i
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i]!)) i += 1
      identifiers.push(input.slice(start, i))
      return true
    }
    issues.push({ rule: "R-M2", level: "error", message: `非法字符 '${ch}' @${i}`, pos: i })
    return false
  }

  const ok = formula(0)
  if (ok) {
    skip()
    if (i < input.length) {
      issues.push({ rule: "R-M2", level: "error", message: `formula 末尾存在未消费内容 @${i}`, pos: i })
    }
  }
  return { ok: ok && issues.every((x) => x.level !== "error"), identifiers, issues }
}

/** computation 本地语义校验（与后端 MetricComputationValidator 同构，00 §7.4 规则表）。 */
export function validateComputation(computation: Record<string, unknown>): FormulaIssue[] {
  const issues: FormulaIssue[] = []
  const kind = computation["kind"]
  if (kind === "expr") {
    const formula = String(computation["formula"] ?? "")
    const operands = (computation["operands"] ?? {}) as Record<string, unknown>
    const parsed = parseFormula(formula)
    issues.push(...parsed.issues)
    const keys = new Set(Object.keys(operands))
    for (const id of parsed.identifiers) {
      if (!keys.has(id)) {
        issues.push({ rule: "R-M2", level: "error", message: `formula 标识符 ${id} 不在 operands 键中` })
      }
    }
    if (parsed.identifiers.length === 0 && Object.keys(operands).length > 0) {
      issues.push({ rule: "R-M2", level: "warn", message: "operands 已声明但 formula 未引用任何操作数" })
    }
    if (formula.includes("/") && computation["nullHandling"] === undefined) {
      issues.push({ rule: "R-M2", level: "error", message: "formula 含除法，nullHandling 必填" })
    }
    // R-M3：operands 叶子 fromField 父表 > 1 → joinPath 必填
    const parentTables = new Set<string>()
    for (const op of Object.values(operands)) {
      if (op && typeof op === "object") {
        for (const f of (op as Record<string, unknown>)["fromField"] as string[] | undefined ?? []) {
          const table = f.split("/")[0]
          if (table) parentTables.add(table)
        }
      }
    }
    if (parentTables.size > 1 && computation["joinPath"] === undefined) {
      issues.push({ rule: "R-M3", level: "error", message: `跨表运算（${[...parentTables].join(", ")}）需声明 joinPath` })
    }
    // R-M9：joinPath 结构化时 cardinality/keys 完整性
    const joinPath = computation["joinPath"] as { joins?: Array<Record<string, unknown>> } | undefined
    for (const join of joinPath?.joins ?? []) {
      const hasKeys = Array.isArray(join["leftKeys"]) && Array.isArray(join["rightKeys"]) && (join["leftKeys"] as unknown[]).length > 0
      const hasCardinality = typeof join["cardinality"] === "string" && join["cardinality"] !== ""
      if (!hasKeys || !hasCardinality) {
        issues.push({ rule: "R-M9", level: "warn", message: "joinPath.joins 缺 keys/cardinality，扇出未验证（fanoutUnverified）" })
        break
      }
    }
  }
  return issues
}
