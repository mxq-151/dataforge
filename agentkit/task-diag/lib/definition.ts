/**
 * DS 任务定义回显解析（纯函数，可单测）。
 *
 * 背景：DolphinScheduler 在执行任务前会把任务实际执行内容打印到任务日志：
 * - `[LOG-PATH]: ... [HOST]: ...`：任务日志在 worker 上的真实路径与主机；
 * - `Initialize <TYPE> task params { ... }`：任务参数 JSON（SPARK 的 mainClass /
 *   mainJar / programParameters，SQL 的 sql，SHELL 的 rawScript 都在这里）；
 * - `Final Script Content:` + `====` 包裹的块：DS 最终交给 worker 执行的脚本。
 *
 * diag-collect-logs 出于「源码注释里的异常类名会污染指纹」的原因会丢弃这些行，
 * 但也因此丢掉了「执行代码/作业入口」。这里单独解析它们，并在返回前做脱敏。
 */

export type TaskDefinition = {
  /** 是否在日志中找到了任意一段定义回显。 */
  found: boolean
  taskType?: string
  logPath?: string
  logHost?: string
  /** 任务参数 JSON（已脱敏）。SQL / SPARK 任务的关键字段都在这里。 */
  params?: Record<string, unknown>
  /** 参数 JSON 里的 rawScript 字段（已脱敏）。 */
  rawScript?: string
  /** Final Script Content 中的最终执行脚本（已脱敏）。 */
  finalScript?: string
  /** 执行入口字段：mainClass / mainJar / programParameters / sql 等。 */
  entry: Record<string, string>
}

const LOG_PATH_RE = /\[LOG-PATH\]:\s*(.+?),\s*\[HOST\]:\s*(\S+)/
const PARAM_START_RE = /Initialize\s+([A-Za-z][\w-]*)\s+task params\s*(\{)?/
const SCRIPT_HEADER = /Final Script Content:/
const DELIMITER_RE = /^={10,}$/

const ENTRY_KEYS = [
  "mainClass",
  "mainJar",
  "programParameters",
  "deployMode",
  "master",
  "sql",
  "type",
  "rawScript",
] as const

const SENSITIVE_KEY = /(pass(word|wd)?|token|secret|access[_-]?key|secret[_-]?key|credential|authorization)/i

/** 去掉行首的 DS 时间戳/级别前缀，便于匹配定义回显。 */
function stripPrefix(line: string): string {
  return line
    .replace(/^\s*\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\s+(?:INFO|WARN|ERROR|DEBUG|FATAL)\s+-\s*/i, "")
    .replace(/^\s*[-:]\s*/, "")
}

/** 把 JSON 文本里的敏感字段值替换成 ***。 */
export function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJson)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "***" : redactJson(item)
    }
    return out
  }
  return value
}

/**
 * 脚本脱敏：既处理 shell 赋值/参数，也处理 JSON 内嵌字符串。
 * 只遮蔽值，保留键名，避免把「有没有配置密码」这个事实一起抹掉。
 */
export function redactSecrets(text: string): string {
  return text
    // --password=xxx / --token xxx / -p xxx（仅敏感键）
    .replace(/(--?(?:password|passwd|token|secret|access-key|secret-key)[=\s]+)(\S+)/gi, "$1***")
    // KEY=xxx / export KEY=xxx
    .replace(
      /\b([A-Za-z_][\w]*(?:PASSWORD|PASSWD|TOKEN|SECRET|ACCESS_KEY|SECRET_KEY|CREDENTIAL)[A-Za-z_]*)\s*=\s*("[^"]*"|'[^']*'|\S+)/gi,
      "$1=***",
    )
    // JSON: "password" : "xxx"
    .replace(/("(?:pass(word|wd)?|token|secret|access[_-]?key|secret[_-]?key|credential|authorization)"\s*:\s*)("[^"]*"|'[^']*'|\S+)/gi, "$1\"***\"")
}

function collectJson(lines: string[], startIndex: number, firstLine: string): { text: string; endIndex: number } | null {
  let depth = 0
  let started = false
  const parts: string[] = []
  for (let i = startIndex; i < lines.length; i++) {
    const raw = i === startIndex ? firstLine : stripPrefix(lines[i])
    if (i === startIndex) {
      const brace = raw.indexOf("{")
      if (brace < 0) return null
      const fragment = raw.slice(brace)
      parts.push(fragment)
      for (const ch of fragment) {
        if (ch === "{") {
          depth += 1
          started = true
        } else if (ch === "}") depth -= 1
      }
    } else {
      parts.push(raw)
      for (const ch of raw) {
        if (ch === "{") depth += 1
        else if (ch === "}") depth -= 1
      }
    }
    if (started && depth <= 0) {
      return { text: parts.join("\n"), endIndex: i }
    }
  }
  return null
}

function collectScript(lines: string[], startIndex: number): { text: string; endIndex: number } | null {
  let seenDelimiter = false
  const parts: string[] = []
  for (let i = startIndex; i < lines.length; i++) {
    const raw = lines[i]
    if (DELIMITER_RE.test(raw.trim())) {
      if (!seenDelimiter) {
        seenDelimiter = true
        continue
      }
      return { text: parts.join("\n"), endIndex: i }
    }
    if (seenDelimiter) parts.push(raw)
  }
  return null
}

function entryOf(params: Record<string, unknown>): Record<string, string> {
  const entry: Record<string, string> = {}
  for (const key of ENTRY_KEYS) {
    const value = params[key]
    if (typeof value === "string" && value.trim()) entry[key] = redactSecrets(value)
  }
  return entry
}

export function parseTaskDefinition(lines: string[]): TaskDefinition {
  const result: TaskDefinition = { found: false, entry: {} }
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const pathMatch = LOG_PATH_RE.exec(line)
    if (pathMatch) {
      result.found = true
      result.logPath = pathMatch[1].trim()
      result.logHost = pathMatch[2].trim()
      i += 1
      continue
    }

    const paramMatch = PARAM_START_RE.exec(line)
    if (paramMatch) {
      const collected = collectJson(lines, i, line)
      if (collected) {
        try {
          const parsed = redactJson(JSON.parse(collected.text)) as Record<string, unknown>
          result.found = true
          result.taskType = (paramMatch[1] ?? "").toUpperCase()
          result.params = parsed
          if (typeof parsed.rawScript === "string") result.rawScript = redactSecrets(parsed.rawScript)
          result.entry = { ...result.entry, ...entryOf(parsed) }
        } catch {
          // 回显被截断或不是合法 JSON：保留 found=false 的语义，交给调用方按缺口处理。
        }
        i = collected.endIndex + 1
        continue
      }
    }

    if (SCRIPT_HEADER.test(line)) {
      const collected = collectScript(lines, i + 1)
      if (collected && collected.text.trim()) {
        result.found = true
        result.finalScript = redactSecrets(collected.text)
        i = collected.endIndex + 1
        continue
      }
    }
    i += 1
  }
  return result
}
