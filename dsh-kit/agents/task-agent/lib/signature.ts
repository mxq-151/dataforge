/**
 * 日志归一化与指纹抽取（纯函数，可单测）。
 *
 * 这是「成本与问题量成正比」的核心：4MB / 4 万行日志在进入模型之前就被折叠成
 * ≤20 条指纹 × ≤3 行样本。任何提高召回率的改动都必须同时跑单测，并递增版本号——
 * 报告里会记录 `fingerprintVersion`，版本变了历史结论不可直接比较。
 *
 * 注意：本文件只做字符串处理，不访问网络、不读写文件。
 */

/** 指纹算法版本：改变归一化/排序/尾部规则必须递增。 */
export const FINGERPRINT_VERSION = "sig-5"

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g
const ISO_TS = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?/g
const TIME_ONLY = /\b\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?\b/g
const DATE_ONLY = /\b\d{4}-?\d{2}-?\d{2}\b/g
const UUID = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g
const HEX_LONG = /\b(?:0x)?[0-9a-fA-F]{8,}\b/g
const IP_PORT = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g
const LONG_NUM = /\b\d{5,}\b/g
const UNIX_PATH = /(?:[A-Za-z]:)?(?:\/[\w.@+-]+){2,}/g
const THREAD_PREFIX = /^\s*\[[^\]]{1,60}\]\s*/
const BRACKET_TS = /^\s*[\[(]\d{4}-\d{2}-\d{2}[^\])]*[\])]\s*/
const BRACKET_GROUP = /\[\s*([^\]\n]{1,60}?)\s*\]/g
const LEVEL_WORD = /^(FATAL|ERROR|SEVERE|WARN|WARNING|INFO|DEBUG|TRACE)$/i
const LOG_LEVEL_TOKEN = /\b(FATAL|ERROR|SEVERE|WARN|WARNING|INFO|DEBUG|TRACE)\b/gi

export type LogLevel = "FATAL" | "ERROR" | "WARN" | "INFO" | "DEBUG" | "UNKNOWN"

/** 指纹排序的严重级别顺序：失败诊断优先看 FATAL/ERROR。 */
const LOG_LEVEL_RANK: Record<LogLevel, number> = {
  FATAL: 0,
  ERROR: 1,
  WARN: 2,
  INFO: 3,
  DEBUG: 4,
  UNKNOWN: 5,
}

/** 去掉 ANSI 颜色与回车。 */
export function stripAnsi(line: string): string {
  return line.replace(ANSI, "").replace(/\r/g, "")
}

/** 日志级别：FATAL/ERROR/SEVERE 归 ERROR 档，WARNING 归 WARN。 */
export function levelOf(line: string): LogLevel {
  const upper = line.toUpperCase()
  if (/\b(FATAL|SEVERE)\b/.test(upper)) return "FATAL"
  if (/\bERROR\b/.test(upper)) return "ERROR"
  if (/\bWARN(ING)?\b/.test(upper)) return "WARN"
  if (/\bINFO\b/.test(upper)) return "INFO"
  if (/\b(DEBUG|TRACE)\b/.test(upper)) return "DEBUG"
  return "UNKNOWN"
}

/** 从一行里抓第一个时间戳（用于 firstSeen / lastSeen），抓不到返回 null。 */
export function timestampOf(line: string): string | null {
  const match = ISO_TS.exec(line)
  ISO_TS.lastIndex = 0
  if (!match) return null
  return match[0].replace(" ", "T")
}

/** 归一化：抹掉易变部分，保留异常类名与消息骨架。 */
export function normalizeLine(line: string): string {
  let text = stripAnsi(line).trim()
  text = text.replace(THREAD_PREFIX, "")
  text = text.replace(BRACKET_TS, "")
  text = text.replace(ISO_TS, "<ts>")
  text = text.replace(DATE_ONLY, "<date>")
  text = text.replace(TIME_ONLY, "<time>")
  text = text.replace(UUID, "<uuid>")
  // 线程名（[main] / [pool-2-thread-1] / [Thread-3] …）归一化，但保留 [ERROR] 这类级别标记，
  // 否则不同级别的相同文案会被合并成同一个指纹。
  text = text.replace(BRACKET_GROUP, (match, inner: string) => (LEVEL_WORD.test(inner) ? match : "<thread>"))
  text = text.replace(IP_PORT, "<ip>")
  text = text.replace(UNIX_PATH, "<path>")
  text = text.replace(HEX_LONG, "<hex>")
  text = text.replace(LONG_NUM, "<num>")
  text = text.replace(/\s+/g, " ")
  return text.trim()
}

/**
 * 去掉 DS 任务日志开头的「任务定义回显」。
 *
 * DS 在真正执行前会把任务参数 JSON（含 rawScript 源码）和最终启动脚本完整打印到日志，
 * 它们不是运行期日志：源码注释里的 `java.lang.OutOfMemoryError` 会被指纹误判成异常，
 * 启动脚本里的明文密码也会被样本带出。只保留执行期日志。
 */
export function dropTaskDefinitionEcho(lines: string[]): string[] {
  const kept: string[] = []
  let skipJson = false
  let skipScript = false
  let scriptDelimiterSeen = false
  for (const line of lines) {
    const trimmed = line.trim()
    // DS 行首可能带自己的时间戳/级别前缀，只认尾部特征。
    if (!skipJson && /Initialize\b.*task params\s*\{\s*$/.test(trimmed)) {
      skipJson = true
      continue
    }
    if (skipJson) {
      if (trimmed === "}") skipJson = false
      continue
    }
    if (!skipScript && /Final Script Content:\s*$/.test(trimmed)) {
      skipScript = true
      scriptDelimiterSeen = false
      continue
    }
    if (skipScript) {
      if (/^={10,}$/.test(trimmed)) {
        // 启动脚本被一对 ==== 包住：先遇到开头，第二个才是结尾。
        if (scriptDelimiterSeen) skipScript = false
        else scriptDelimiterSeen = true
      }
      continue
    }
    kept.push(line)
  }
  return kept
}

/** 异常类名抽取（Java/Scala 栈首行常见形态）。 */
export function exceptionClassOf(line: string): string | null {
  const match = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\.(?:[A-Z][\w$]*(?:Exception|Error|Throwable)))/.exec(line)
  return match ? match[1] : null
}

export type SignatureSample = { line: number; text: string; context: string[] }

export type Signature = {
  id: string
  signature: string
  level: LogLevel
  count: number
  firstSeen: string | null
  lastSeen: string | null
  firstLine: number
  lastLine: number
  exceptionClass: string | null
  samples: SignatureSample[]
}

export type FingerprintOptions = {
  maxSignatures?: number
  samplesPerSignature?: number
  contextLines?: number
  /** 只保留这些级别；为空表示全部级别参与指纹 */
  levels?: LogLevel[]
  /**
   * 异常指纹额外保留的栈上下文行数。
   * OOM 的根因常在栈中部（如 DirectTaskResult.writeExternal / SerializerHelper），
   * 默认 2 行会把关键帧截掉。
   */
  exceptionContextLines?: number
  /**
   * 强制保留日志末尾 N 行为一条独立指纹（SIG-TAIL）。
   * 失败诊断的收尾行常被高频 INFO 淹没；保留原文尾部比按频次排序更可靠。
   */
  tailLines?: number
}

export type FingerprintResult = {
  version: string
  signatures: Signature[]
  scannedLines: number
  keptLines: number
  droppedSignatures: number
  levelCounts: Record<string, number>
}

/**
 * 指纹抽取。
 *
 * - 相同归一化文本归为一条；排序为「严重级别 → 是否异常 → 出现次数」，
 *   避免高频 INFO 把只出现一次的失败行挤掉；
 * - 栈帧不单独成指纹；异常头自动提升为 ERROR；
 * - 超过 `maxSignatures` 的尾部折叠为 `droppedSignatures` 计数，不丢"错误种类很多"这个事实；
 * - `tailLines` 强制保留末尾原文（SIG-TAIL），保证失败收尾行可见；
 * - 每条样本最多 `samplesPerSignature` 条，每条样本最多 `contextLines` 行上下文。
 */
export function fingerprint(lines: string[], options: FingerprintOptions = {}): FingerprintResult {
  const maxSignatures = options.maxSignatures ?? 20
  const samplesPerSignature = options.samplesPerSignature ?? 3
  const contextLines = options.contextLines ?? 2
  const exceptionContextLines = options.exceptionContextLines ?? contextLines
  const levelFilter = options.levels && options.levels.length > 0 ? new Set(options.levels) : null

  type Bucket = {
    signature: string
    level: LogLevel
    count: number
    firstSeen: string | null
    lastSeen: string | null
    firstLine: number
    lastLine: number
    exceptionClass: string | null
    samples: SignatureSample[]
  }

  const buckets = new Map<string, Bucket>()
  const levelCounts: Record<string, number> = {}
  let keptLines = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = stripAnsi(lines[i])
    if (!raw.trim()) continue
    // 栈帧本身不构成独立指纹：否则一条 OOM 会产出几十条 `at ...`，把异常头挤出 maxSignatures。
    if (/^\s*at\s+/.test(raw) || /^\s*\.\.\. \d+ more\s*$/.test(raw)) continue
    const exceptionClass = exceptionClassOf(raw)
    const baseLevel = levelOf(raw)
    // 异常头（java.lang.OutOfMemoryError: ...）通常不带日志级别；按 ERROR 处理，
    // 否则会在“级别优先”的排序里被普通 INFO 挤掉。
    const level: LogLevel =
      exceptionClass && (baseLevel === "INFO" || baseLevel === "DEBUG" || baseLevel === "UNKNOWN")
        ? "ERROR"
        : baseLevel
    const sampleContextLines = exceptionClass ? exceptionContextLines : contextLines
    levelCounts[level] = (levelCounts[level] ?? 0) + 1
    if (levelFilter && !levelFilter.has(level)) continue

    const normalized = normalizeLine(raw)
    if (!normalized) continue
    keptLines += 1

    const ts = timestampOf(raw)
    const bucket = buckets.get(normalized)
    if (!bucket) {
      buckets.set(normalized, {
        signature: normalized,
        level,
        count: 1,
        firstSeen: ts,
        lastSeen: ts,
        firstLine: i + 1,
        lastLine: i + 1,
        exceptionClass,
        samples:
          samplesPerSignature > 0
            ? [
                {
                  line: i + 1,
                  text: clipText(raw, 500),
                  context: sampleContextLines > 0
                    ? lines.slice(i + 1, i + 1 + sampleContextLines).map((x) => clipText(stripAnsi(x), 300))
                    : [],
                },
              ]
            : [],
      })
      continue
    }

    bucket.count += 1
    bucket.lastLine = i + 1
    if (ts) {
      if (!bucket.firstSeen) bucket.firstSeen = ts
      bucket.lastSeen = ts
    }
    if (bucket.samples.length < samplesPerSignature) {
      const bucketContextLines = bucket.exceptionClass ? exceptionContextLines : contextLines
      bucket.samples.push({
        line: i + 1,
        text: clipText(raw, 500),
        context: bucketContextLines > 0
          ? lines.slice(i + 1, i + 1 + bucketContextLines).map((x) => clipText(stripAnsi(x), 300))
          : [],
      })
    }
  }

  // 严重级别优先于出现次数：诊断日志里高频 INFO 很容易把只出现一次的失败行挤掉。
  const ordered = [...buckets.values()].sort((a, b) => {
    const severity = LOG_LEVEL_RANK[a.level] - LOG_LEVEL_RANK[b.level]
    if (severity !== 0) return severity
    const exception = Number(Boolean(b.exceptionClass)) - Number(Boolean(a.exceptionClass))
    if (exception !== 0) return exception
    return b.count - a.count || a.firstLine - b.firstLine
  })
  const kept = ordered.slice(0, maxSignatures)
  const dropped = ordered.length - kept.length

  const signatures: Signature[] = kept.map((bucket, index) => ({
    id: `SIG-${String(index + 1).padStart(3, "0")}`,
    signature: bucket.signature,
    level: bucket.level,
    count: bucket.count,
    firstSeen: bucket.firstSeen,
    lastSeen: bucket.lastSeen,
    firstLine: bucket.firstLine,
    lastLine: bucket.lastLine,
    exceptionClass: bucket.exceptionClass,
    samples: bucket.samples,
  }))

  // 末尾原文：失败收尾（Job aborted / exitStatusCode）常常只出现一次且级别不高，
  // 用一条显式的 SIG-TAIL 保证它不会被 maxSignatures 丢掉。
  const tailCount = Math.max(0, options.tailLines ?? 0)
  if (tailCount > 0 && lines.length > 0) {
    const start = Math.max(0, lines.length - tailCount)
    const tail = lines
      .slice(start)
      .map((line, index) => ({ line: start + index + 1, text: clipText(stripAnsi(line), 500) }))
      .filter((item) => item.text.trim().length > 0 && !item.text.startsWith("===="))
    if (tail.length > 0) {
      signatures.unshift({
        id: "SIG-TAIL",
        signature: `日志尾部（末 ${tail.length} 行，保留原始文本，用于确认失败收尾）`,
        level: "INFO",
        count: 1,
        firstSeen: null,
        lastSeen: null,
        firstLine: tail[0].line,
        lastLine: tail[tail.length - 1].line,
        exceptionClass: null,
        samples: tail.map((item) => ({ line: item.line, text: item.text, context: [] })),
      })
    }
  }

  return {
    version: FINGERPRINT_VERSION,
    signatures,
    scannedLines: lines.length,
    keptLines,
    droppedSignatures: dropped,
    levelCounts,
  }
}

/** 按 UTF-8 字节截断，附截断标记。 */
export function clipText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let end = text.length
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) end -= 1
  return `${text.slice(0, end)}…`
}

export function bytesOf(value: unknown): number {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8")
}
