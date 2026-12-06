/**
 * OpenCode 2.4.x 兼容层：业务工具继续使用旧的 `{description, args: zodRawShape, execute}`，
 * 只在插件注册边界转换成 v2 的 `{name, description, input: JSON Schema, execute}`。
 *
 * 这里不依赖运行时扫描源码：kit 的构建入口静态 import 各工具，再调用 registerKitTools。
 * 除 node:* 外全部由 esbuild 内联，用户工作区不需要安装 zod 或 @opencode/plugin。
 */
import { z } from "zod"
import { Plugin } from "@opencode/plugin"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext as V2ToolContext, Result as V2ToolResult } from "@opencode/plugin/promise/tool"

export type ToolResult =
  | string
  | {
      output?: unknown
      content?: string | ReadonlyArray<{ type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }>
      metadata?: Record<string, unknown>
    }
  | undefined
  | null

/** 旧 execute 上下文的最小超集；业务代码实际只使用 directory/session/message/agent。 */
export type ToolContext = {
  sessionID: string
  messageID: string
  agent?: string
  callID?: string
  id?: string
  directory: string
  worktree: string
  /** 本轮 run 的原始输入；工具可用它读取调用方交接的上下文（如 expectedTables）。 */
  input?: unknown
  /** guard 已加载的当前 facts（只读快照）；供工具计算确定性指纹，不信任模型回传 hash。 */
  guardFacts?: Record<string, unknown>
  signal?: AbortSignal
  abort?: AbortSignal
  metadata?: (update: Record<string, unknown>) => void | Promise<void>
  progress?: (update: Record<string, unknown>) => void | Promise<void>
  ask?: (input?: unknown) => Promise<void>
  [key: string]: unknown
}

export type LegacyToolDefinition<Args extends z.ZodRawShape = z.ZodRawShape> = {
  description: string
  args: Args
  execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult> | ToolResult
}

/** 与旧 `tool()` 不同，这里只做身份函数；真正的 v2 转换在 registerKitTools。 */
export function tool<Args extends z.ZodRawShape>(definition: LegacyToolDefinition<Args>): LegacyToolDefinition<Args> {
  return definition
}

export type RegisteredToolEntry = {
  name: string
  definition: LegacyToolDefinition
}

const sessionDirectories = new Map<string, string>()

function infoDirectory(info: unknown): string | null {
  if (!info || typeof info !== "object") return null
  const record = info as Record<string, unknown>
  const location = record.location as Record<string, unknown> | undefined
  const data = record.data as Record<string, unknown> | undefined
  const dataLocation = data?.location as Record<string, unknown> | undefined
  const candidates = [
    location?.directory,
    dataLocation?.directory,
    data && (data as Record<string, unknown>).directory,
    record.directory,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate
  }
  return null
}

/**
 * v2 工具 context 不再带 directory/worktree。SessionInfo.location.directory 是权威来源；
 * 查询失败时退回插件 setup 的 location.directory，保证工具仍在原工作区执行。
 */
export async function resolveSessionDirectory(
  ctx: PluginContext,
  sessionID: string | null | undefined,
): Promise<string> {
  const fallback = ctx.location?.directory ?? process.cwd()
  if (!sessionID) return fallback
  const cached = sessionDirectories.get(sessionID)
  if (cached) return cached
  try {
    const info = await ctx.session.get({ sessionID })
    const directory = infoDirectory(info)
    if (directory) {
      sessionDirectories.set(sessionID, directory)
      return directory
    }
  } catch {
    // 某些加载/测试环境没有 session.get；退回 location，不阻断工具。
  }
  return fallback
}

async function askPermission(ctx: PluginContext, sessionID: string, agent: string | undefined, input: unknown): Promise<void> {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
  const action = typeof record.permission === "string" ? record.permission : typeof record.action === "string" ? record.action : "ask"
  const rawPatterns = record.resources ?? record.patterns ?? record.pattern
  const resources = Array.isArray(rawPatterns)
    ? rawPatterns.filter((item): item is string => typeof item === "string")
    : typeof rawPatterns === "string"
      ? [rawPatterns]
      : [action]
  await ctx.permission.assert({ sessionID: sessionID as never, agent: agent as never, action, resources })
}

async function legacyContext(
  ctx: PluginContext,
  call: V2ToolContext,
): Promise<ToolContext> {
  const sessionID = String(call.sessionID ?? "")
  const directory = await resolveSessionDirectory(ctx, sessionID)
  const signal = call.signal
  const progress = async (update: Record<string, unknown>): Promise<void> => {
    if (typeof call.progress === "function") await call.progress(update)
  }
  return {
    sessionID,
    messageID: String(call.messageID ?? ""),
    agent: call.agent ? String(call.agent) : undefined,
    callID: call.id ? String(call.id) : undefined,
    id: call.id ? String(call.id) : undefined,
    directory,
    // v2 没有独立 worktree 字段；这些 kit 的所有写盘语义本来就以 directory 为根。
    worktree: directory,
    signal,
    abort: signal,
    metadata: progress,
    progress,
    ask: (input?: unknown) => askPermission(ctx, sessionID, call.agent ? String(call.agent) : undefined, input),
  }
}

function resultText(result: ToolResult): string {
  if (typeof result === "string") return result
  if (result && typeof result === "object") {
    if (typeof result.output === "string") return result.output
    if (typeof result.content === "string") return result.content
    if (Array.isArray(result.content)) {
      return result.content
        .map((part) => (part && part.type === "text" ? part.text : ""))
        .join("\n")
    }
    if (result.output !== undefined) {
      try {
        return JSON.stringify(result.output)
      } catch {
        return String(result.output)
      }
    }
  }
  return ""
}

/**
 * 旧工具返回字符串或 { output }。v2 未声明 output schema 时禁止返回 output 字段，
 * 因此统一转成 text content；metadata 仍可用于宿主 UI/日志。
 */
export function toV2ToolResult(result: ToolResult): V2ToolResult {
  const text = resultText(result)
  const metadata =
    result && typeof result === "object" && result.metadata && typeof result.metadata === "object"
      ? result.metadata
      : {}
  return {
    content: [{ type: "text", text }],
    metadata,
  } as V2ToolResult
}

export function zodInputSchema(args: z.ZodRawShape): Record<string, unknown> {
  const schema = z.toJSONSchema(z.object(args), {
    target: "draft-07",
    io: "input",
    reused: "inline",
  }) as Record<string, unknown>
  delete schema.$schema
  // 与 execute.before 的 E_ARG_UNKNOWN 双重对齐；模型请求里就不应出现 schema 外字段。
  schema.additionalProperties = false
  return schema
}

/** 在一个 kit 插件内集中注册全部工具；name 仍取旧文件名，业务契约不变。 */
export function defineKitToolsPlugin(id: string, entries: readonly RegisteredToolEntry[]) {
  return Plugin.define({
    id,
    async setup(ctx) {
      return registerKitTools(ctx, entries)
    },
  })
}

export async function registerKitTools(ctx: PluginContext, entries: readonly RegisteredToolEntry[]) {
  const registration = await ctx.tool.transform((editor) => {
    for (const entry of entries) {
      const definition = entry.definition
      editor.add({
        name: entry.name,
        description: definition.description,
        input: zodInputSchema(definition.args) as never,
        execute: async (input, call) => {
          const context = await legacyContext(ctx, call)
          const result = await definition.execute(input as never, context)
          return toV2ToolResult(result) as never
        },
      } as never)
    }
  })
  return async (): Promise<void> => {
    await registration.dispose()
  }
}
