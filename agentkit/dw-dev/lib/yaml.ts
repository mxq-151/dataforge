/**
 * 最小 YAML 解析器（无外部依赖）。
 *
 * 只覆盖本套件产出/消费的 YAML 子集：缩进映射、序列、行内数组/映射、引号字符串、
 * 数字/布尔/null。不支持的语法直接抛错，避免“静默解析成字符串”导致门禁误判。
 * 设计文档 3.3 / 3.7 的示例均在此子集内。
 */

export class YamlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "YamlError"
  }
}

type Line = { indent: number; text: string; raw: string }

function stripComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (quote) {
      if (char === quote && line[i - 1] !== "\\") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function splitInline(text: string, separator: string): string[] {
  const parts: string[] = []
  let current = ""
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote) {
      current += char
      if (char === quote && text[i - 1] !== "\\") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === "[" || char === "{") depth += 1
    if (char === "]" || char === "}") depth -= 1
    if (char === separator && depth === 0) {
      parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current.trim() !== "" || parts.length > 0) parts.push(current)
  return parts.map((part) => part.trim()).filter((part, index, all) => part !== "" || index < all.length)
}

function unquote(text: string): string {
  const trimmed = text.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1)
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
    }
    return inner.replace(/''/g, "'")
  }
  return trimmed
}

export function parseScalar(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === "") return null
  if (trimmed === "null" || trimmed === "~") return null
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed)
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return splitInline(inner, ",").map((part) => parseScalar(part))
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim()
    const result: Record<string, unknown> = {}
    if (!inner) return result
    for (const entry of splitInline(inner, ",")) {
      const colon = findTopLevelColon(entry)
      if (colon < 0) throw new YamlError(`行内映射缺少冒号：${entry}`)
      const key = unquote(entry.slice(0, colon))
      result[key] = parseScalar(entry.slice(colon + 1))
    }
    return result
  }
  return unquote(trimmed)
}

function findTopLevelColon(text: string): number {
  let quote: string | null = null
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote) {
      if (char === quote && text[i - 1] !== "\\") quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === "[" || char === "{") depth += 1
    if (char === "]" || char === "}") depth -= 1
    if (char === ":" && depth === 0) return i
  }
  return -1
}

function toLines(text: string): Line[] {
  const output: Line[] = []
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const withoutComment = stripComment(raw)
    if (withoutComment.trim() === "" || withoutComment.trim() === "---" || withoutComment.trim() === "...") continue
    const indentMatch = /^(\s*)/.exec(withoutComment)
    const indent = indentMatch ? indentMatch[1].length : 0
    if (indentMatch && indentMatch[1].includes("\t")) throw new YamlError("YAML 不允许用 tab 缩进")
    output.push({ indent, text: withoutComment.slice(indent).trimEnd(), raw })
  }
  return output
}

function childIndent(lines: Line[], index: number, parentIndent: number): number | null {
  const next = lines[index]
  if (!next || next.indent <= parentIndent) return null
  return next.indent
}

function parseBlock(lines: Line[], start: number, indent: number): { value: unknown; next: number } {
  if (start >= lines.length) return { value: null, next: start }
  const first = lines[start]
  if (first.indent < indent) return { value: null, next: start }
  const sequence = first.text.startsWith("- ") || first.text === "-"

  if (sequence) {
    const items: unknown[] = []
    let index = start
    while (index < lines.length) {
      const line = lines[index]
      if (line.indent !== indent || !(line.text.startsWith("- ") || line.text === "-")) break
      const rest = line.text === "-" ? "" : line.text.slice(2)
      if (rest === "") {
        const nestedIndent = childIndent(lines, index + 1, indent)
        if (nestedIndent === null) {
          items.push(null)
          index += 1
          continue
        }
        const nested = parseBlock(lines, index + 1, nestedIndent)
        items.push(nested.value)
        index = nested.next
        continue
      }
      const colon = findTopLevelColon(rest)
      if (colon >= 0 && !rest.trim().startsWith('"') && !rest.trim().startsWith("'")) {
        // 序列项是行内映射的起始（- key: value），后续同缩进映射行并入同一对象
        const itemIndent = line.indent + 2
        const inlineKey = unquote(rest.slice(0, colon))
        const inlineValue = rest.slice(colon + 1).trim()
        const object: Record<string, unknown> = {}
        if (inlineValue !== "") {
          object[inlineKey] = parseScalar(inlineValue)
          index += 1
        } else {
          const nestedIndent = childIndent(lines, index + 1, itemIndent)
          if (nestedIndent === null) {
            object[inlineKey] = null
            index += 1
          } else {
            const nested = parseBlock(lines, index + 1, nestedIndent)
            object[inlineKey] = nested.value
            index = nested.next
          }
        }
        while (index < lines.length && lines[index].indent === itemIndent) {
          const pair = splitKeyValue(lines[index].text)
          if (!pair) throw new YamlError(`序列项映射行无法解析：${lines[index].raw}`)
          if (pair.value !== "") {
            object[pair.key] = parseScalar(pair.value)
            index += 1
          } else {
            const nestedIndent = childIndent(lines, index + 1, itemIndent)
            if (nestedIndent === null) {
              object[pair.key] = null
              index += 1
            } else {
              const nested = parseBlock(lines, index + 1, nestedIndent)
              object[pair.key] = nested.value
              index = nested.next
            }
          }
        }
        items.push(object)
        continue
      }
      items.push(parseScalar(rest))
      index += 1
    }
    return { value: items, next: index }
  }

  const object: Record<string, unknown> = {}
  let index = start
  while (index < lines.length) {
    const line = lines[index]
    if (line.indent !== indent || line.text.startsWith("- ")) break
    const pair = splitKeyValue(line.text)
    if (!pair) throw new YamlError(`无法解析映射行：${line.raw}`)
    if (pair.value !== "") {
      object[pair.key] = parseScalar(pair.value)
      index += 1
      continue
    }
    const nestedIndent = childIndent(lines, index + 1, indent)
    if (nestedIndent === null) {
      object[pair.key] = null
      index += 1
      continue
    }
    const nested = parseBlock(lines, index + 1, nestedIndent)
    object[pair.key] = nested.value
    index = nested.next
  }
  return { value: object, next: index }
}

function splitKeyValue(text: string): { key: string; value: string } | null {
  const colon = findTopLevelColon(text)
  if (colon < 0) return null
  const key = unquote(text.slice(0, colon))
  const value = text.slice(colon + 1).trim()
  if (!key) return null
  return { key, value }
}

export function parseYaml(text: string): unknown {
  const lines = toLines(text)
  if (lines.length === 0) return null
  const topIndent = Math.min(...lines.map((line) => line.indent))
  const parsed = parseBlock(lines, 0, topIndent)
  if (parsed.next < lines.length) {
    throw new YamlError(`无法解析的 YAML 内容：${lines[parsed.next].raw}`)
  }
  return parsed.value
}

export function isYamlLike(path: string): boolean {
  return /\.(ya?ml)$/i.test(path)
}

/**
 * 最小 YAML 序列化（回填 metrics/req_spec 用）。输出落在 parseYaml 支持的子集里，
 * 不做锚点/多行块字符串等高级语法。
 */
export function stringifyYaml(value: unknown): string {
  return `${emit(value, 0)}\n`
}

function needsQuote(text: string): boolean {
  if (text === "") return true
  if (/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(text)) return true
  if (/^[\s\-?:,\[\]{}#&*!|>'"%@`]/.test(text) || /[:#]\s|[\n\t]/.test(text)) return true
  return false
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  const text = String(value)
  return needsQuote(text) ? JSON.stringify(text) : text
}

function isScalarValue(value: unknown): boolean {
  return value === null || value === undefined || typeof value !== "object"
}

function isScalarArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.every(isScalarValue)
}

function inlineScalarArray(value: unknown[]): string {
  return `[${value.map(scalar).join(", ")}]`
}

function emit(value: unknown, indent: number): string {
  const pad = " ".repeat(indent)
  if (isScalarValue(value)) return `${pad}${scalar(value)}`
  if (Array.isArray(value)) return emitArray(value, indent)
  return emitMapping(value as Record<string, unknown>, indent)
}

function emitMapping(value: Record<string, unknown>, indent: number): string {
  const pad = " ".repeat(indent)
  const entries = Object.entries(value)
  if (entries.length === 0) return "{}"
  return entries
    .map(([key, child]) => {
      if (isScalarValue(child)) return `${pad}${key}: ${scalar(child)}`
      if (isScalarArray(child)) return `${pad}${key}: ${inlineScalarArray(child)}`
      return `${pad}${key}:\n${emit(child, indent + 2)}`
    })
    .join("\n")
}

function emitArray(value: unknown[], indent: number): string {
  const pad = " ".repeat(indent)
  if (value.length === 0) return "[]"
  return value
    .map((item) => {
      if (isScalarValue(item)) return `${pad}- ${scalar(item)}`
      if (Array.isArray(item)) return `${pad}-\n${emitArray(item, indent + 2)}`
      const entries = Object.entries(item as Record<string, unknown>)
      if (entries.length === 0) return `${pad}- {}`
      const [firstKey, firstValue] = entries[0]
      const first = isScalarValue(firstValue)
        ? `${pad}- ${firstKey}: ${scalar(firstValue)}`
        : isScalarArray(firstValue)
          ? `${pad}- ${firstKey}: ${inlineScalarArray(firstValue)}`
          : `${pad}- ${firstKey}:\n${emit(firstValue, indent + 4)}`
      const rest = entries.slice(1).map(([key, child]) => {
        const childPad = " ".repeat(indent + 2)
        if (isScalarValue(child)) return `${childPad}${key}: ${scalar(child)}`
        if (isScalarArray(child)) return `${childPad}${key}: ${inlineScalarArray(child)}`
        return `${childPad}${key}:\n${emit(child, indent + 4)}`
      })
      return [first, ...rest].join("\n")
    })
    .join("\n")
}
