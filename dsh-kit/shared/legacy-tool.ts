/**
 * 业务工具的历史形态：`{ description, args: zodRawShape, execute }`。
 *
 * 该类型原定义在 opencode 兼容层；coded agent 全部迁到 DSH 后，只保留业务
 * 需要的类型与身份函数，不再依赖任何 opencode 运行时。
 */
import { z } from "zod"

export type ToolResult =
  | string
  | {
      output?: unknown
      content?: string | ReadonlyArray<{ type: "text"; text: string }>
      metadata?: Record<string, unknown>
    }
  | undefined
  | null

/** 旧 execute 上下文的最小超集；业务代码实际只使用 directory/session/agent。 */
export type ToolContext = {
  sessionID: string
  messageID: string
  agent?: string
  callID?: string
  id?: string
  directory: string
  worktree: string
  input?: unknown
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
  /** 大结果工具的字符预算；结果序列化时使用，缺省 8,000。 */
  maxResultChars?: number
  /** 原始业务输出 schema；guard 在 observe/advance 前用它校验成功结果。 */
  outputSchema?: unknown
  execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult> | ToolResult
}

/** 身份函数：保留业务定义形态，由各引擎适配层负责转换。 */
export function tool<Args extends z.ZodRawShape>(definition: LegacyToolDefinition<Args>): LegacyToolDefinition<Args> {
  return definition
}
