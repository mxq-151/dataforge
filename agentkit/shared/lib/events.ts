/**
 * 跨 kit 的工具调用事件（L1 运行协议）。
 *
 * 目标：每次工具调用都留下一条可事后分析的结构化记录，而不是「日志里好像有」。
 * - 唯一实现放在 shared：三个套件只调用 `instrumentTool`，不各写一份；
 * - 事件落 `<procs>/runs/<runId>/events.jsonl`；拿不到 runId（例如 dataset 工具
 *   在创建 run 之前就失败）时落 `<procs>/events.jsonl`，runId 记为 null；
 * - 追加复用 `io.updateText` 的跨进程写锁与原子写，并在锁内计算 attempt；
 * - 无论成功、toolFail 还是抛异常都会落一条；抛异常时落完再原样抛出。
 *
 * `attempt` 语义：同一 run、同一工具、同一入参指纹的第几次调用，从 1 开始。
 * 等价于「同入参重试序号」，不同入参的各域调用各自从 1 开始。
 */
import crypto from "node:crypto"
import path from "node:path"
import type { ToolContext, ToolResult } from "@opencode-ai/plugin"
import type { z } from "zod"
import { nowIso, updateText } from "./io"
import { procsRoot, runRoot } from "./procs"
import { collectRunUsage } from "./usage"
import { recordToolCall, runstoreEnabled } from "./runstore"

export type KitName = "req-doc" | "dw-dev" | "data-analysis"

export type ToolEvent = {
  schemaVersion: 1
  at: string
  kit: KitName
  tool: string
  runId: string | null
  sessionId: string | null
  messageId: string | null
  agent: string | null
  attempt: number
  argsHash: string
  argBytes: number
  args: unknown
  resultCode: string
  ok: boolean
  resultBytes: number
  startedAt: string
  endedAt: string
  durationMs: number
}

const SECRET_KEY = /(?:token|secret|password|passwd|authorization|api[_-]?key|credential)/i
const MAX_STRING = 120
const MAX_ARRAY = 5
const MAX_DEPTH = 3

function digestValue(value: unknown, depth: number, key?: string): unknown {
  if (key && SECRET_KEY.test(key)) return "***"
  if (depth > MAX_DEPTH) return "[depth-limit]"
  if (typeof value === "string") {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…(${value.length})` : value
  }
  if (Array.isArray(value)) {
    const head = value.slice(0, MAX_ARRAY).map((item) => digestValue(item, depth + 1))
    return value.length > MAX_ARRAY ? [...head, `…(${value.length} items)`] : head
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = digestValue(entryValue, depth + 1, entryKey)
    }
    return out
  }
  return value
}

/** 入参摘要：脱敏 + 截断，保留足够定位调用但不把长文本/凭据写进事件。 */
export function digestArgs(args: unknown): unknown {
  return digestValue(args, 0)
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return Object.keys(record)
      .sort()
      .reduce<Record<string, unknown>>((out, key) => {
        out[key] = stable(record[key])
        return out
      }, {})
  }
  return value
}

/** 入参指纹：键顺序无关，用于 attempt 计数与重试识别。 */
export function hashArgs(args: unknown): string {
  return crypto.createHash("sha1").update(JSON.stringify(stable(args ?? {}))).digest("hex").slice(0, 16)
}

export function eventsPath(root: string, runId: string | null): string {
  return runId ? path.join(runRoot(root, runId), "events.jsonl") : path.join(procsRoot(root), "events.jsonl")
}

function textOf(result: ToolResult | undefined): string {
  if (typeof result === "string") return result
  if (result && typeof result === "object" && typeof (result as { output?: unknown }).output === "string") {
    return (result as { output: string }).output
  }
  return result === undefined ? "" : JSON.stringify(result)
}

type ResultInfo = { ok: boolean; resultCode: string; text: string }

function inspectResult(result: ToolResult | undefined): ResultInfo {
  const text = textOf(result)
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const ok = record.ok === true
      return { ok, resultCode: ok ? "OK" : String(record.code ?? "FAILED"), text }
    }
  } catch {
    /* 非 JSON 输出按未解析处理 */
  }
  return { ok: false, resultCode: "UNPARSED", text }
}

function runIdFromArgs(args: unknown): string | null {
  if (args && typeof args === "object") {
    const value = (args as Record<string, unknown>).runId
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return null
}

function runIdFromOutput(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null
    const value = parsed?.runId
    if (typeof value === "string" && value.trim()) return value.trim()
  } catch {
    /* 结果不是 JSON 时没有 runId 可提取 */
  }
  return null
}

function appendEvent(root: string, event: Omit<ToolEvent, "attempt">): number {
  const file = eventsPath(root, event.runId)
  let attempt = 1
  updateText(file, (current) => {
    const existing = current ? current.split("\n").filter((line) => line.trim() !== "") : []
    attempt =
      1 +
      existing.filter((line) => {
        try {
          const item = JSON.parse(line) as Partial<ToolEvent>
          return item.tool === event.tool && item.argsHash === event.argsHash && (item.runId ?? null) === event.runId
        } catch {
          return false
        }
      }).length
    const prefix = current && !current.endsWith("\n") ? `${current}\n` : (current ?? "")
    return `${prefix}${JSON.stringify({ ...event, attempt })}\n`
  })
  return attempt
}

export type ToolLike<Args extends z.ZodRawShape> = {
  description: string
  args: Args
  execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult>
}

export type InstrumentOptions = {
  /** 工具执行结束后顺带采集宿主 usage（仅 finalize 使用）。 */
  collectUsage?: boolean
}

/**
 * 给工具套一层运行记录。返回形状与入参一致，opencode 加载器无需感知。
 * 记录失败只告警，不影响工具本身的返回值/异常。
 */
export function instrumentTool<Args extends z.ZodRawShape>(
  kit: KitName,
  toolName: string,
  def: ToolLike<Args>,
  options: InstrumentOptions = {},
): ToolLike<Args> {
  return {
    description: def.description,
    args: def.args,
    async execute(args, context): Promise<ToolResult> {
      const startedMs = Date.now()
      const startedAt = new Date(startedMs).toISOString()
      let info: ResultInfo = { ok: false, resultCode: "THROWN", text: "" }
      try {
        const result = await def.execute(args, context)
        info = inspectResult(result)
        return result
      } catch (error) {
        info = { ok: false, resultCode: "THROWN", text: error instanceof Error ? error.message : String(error) }
        throw error
      } finally {
        const endedMs = Date.now()
        const runId = runIdFromArgs(args) ?? runIdFromOutput(info.text)
        const event = {
          schemaVersion: 1 as const,
          at: nowIso(),
          kit,
          tool: toolName,
          runId,
          sessionId: context.sessionID ?? null,
          messageId: context.messageID ?? null,
          agent: context.agent ?? null,
          attempt: 1,
          argsHash: hashArgs(args),
          argBytes: Buffer.byteLength(JSON.stringify(args ?? {}), "utf8"),
          args: digestArgs(args),
          resultCode: info.resultCode,
          ok: info.ok,
          resultBytes: Buffer.byteLength(info.text, "utf8"),
          startedAt,
          endedAt: new Date(endedMs).toISOString(),
          durationMs: endedMs - startedMs,
        }
        try {
          // jsonl 计数仍是 attempt 的权威来源（语义不变），DB 复用同一值
          event.attempt = appendEvent(context.directory, event)
        } catch (error) {
          console.warn(`[agentkit] events.jsonl 写入失败（${toolName}）：${error instanceof Error ? error.message : String(error)}`)
        }
        if (runstoreEnabled(kit)) {
          try {
            recordToolCall(context.directory, {
              runId: event.runId,
              kit: event.kit,
              tool: event.tool,
              agent: event.agent,
              sessionId: event.sessionId,
              messageId: event.messageId,
              attempt: event.attempt,
              argsHash: event.argsHash,
              argBytes: event.argBytes,
              args: event.args,
              resultCode: event.resultCode,
              ok: event.ok,
              resultBytes: event.resultBytes,
              error: event.resultCode === "THROWN" ? info.text.slice(0, 500) : null,
              startedAt: event.startedAt,
              endedAt: event.endedAt,
              durationMs: event.durationMs,
            })
          } catch (error) {
            console.warn(`[agentkit] tool_calls 写入失败（${toolName}）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (options.collectUsage && runId) {
          try {
            await collectRunUsage({ root: context.directory, runId, kit, context })
          } catch (error) {
            console.warn(`[agentkit] usage 采集失败（${toolName}）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    },
  }
}
