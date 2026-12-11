/** 工具定义辅助：业务 handler 返回 ToolResult → dsh ToolDefinition。
 *
 * output.schema 固定为 {ok, data, error} 信封；render 把结果序列化为
 * 模型可读 JSON 文本（dsh 负责预算截断）。
 */
import { ErrCodes, ToolFailure, type ToolResult } from "../shared/errors"
import type { DshContext, DshToolDefinition, ToolRegistrationOptions, ToolRunContext } from "./types"
import { runWithAgent } from "./execution"
import { hasDataForgeRuntime, requireSession } from "./session-context"
import { isCodeAgent, isDataAgent, isDocsAgent, isOntoAgent } from "./mode"

export interface ToolSpec<A = unknown> {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 业务实现：返回统一信封；抛错由壳层归一化。 */
  execute(args: A, exec: ToolRunContext): Promise<ToolResult> | ToolResult
  /** 执行层权限：when 只控制可见性，这里防止绕过 when 直接 dispatch。 */
  requiresMode?: "docs" | "code" | "onto" | "data" | "docs-or-code"
  /** 并发安全分类：默认排他（00 §10 单写者模型）。 */
  concurrencySafe?: boolean
  timeoutMs?: number
}

function enforceExecutionMode(name: string, mode: ToolSpec["requiresMode"], exec: ToolRunContext): void {
  if (!mode) return
  // 独立测试/CLI 没有 ACP 身份时保留本地宿主兼容；DataForge 运行时一律按绑定判定。
  if (!hasDataForgeRuntime() && !exec.agent?.session?.header?.id && !exec.agent?.session?.id && !exec.agent?.id) return
  // 缺失/损坏绑定先报确定性会话错误，不能被合并成“模式不匹配”。
  if (hasDataForgeRuntime()) requireSession(exec.agent)
  const allowed = mode === "docs"
    ? isDocsAgent({ agent: exec.agent })
    : mode === "code"
      ? isCodeAgent({ agent: exec.agent })
      : mode === "onto"
        ? isOntoAgent({ agent: exec.agent })
        : mode === "data"
          ? isDataAgent({ agent: exec.agent })
          : isDocsAgent({ agent: exec.agent }) || isCodeAgent({ agent: exec.agent })
  if (!allowed) {
    throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: 当前会话模式无权执行 ${name}（需要 ${mode}）`)
  }
}

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    data: {},
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        docLine: { type: "number" },
        details: {},
      },
      required: ["code", "message"],
    },
  },
  required: ["ok"],
} as const

/**
 * dsh 要求工具返回值本身是 lossless JSON，而不只是 render 后的文本合法。
 * 后端 VO 常有可选字段 undefined；直接返回会在 dsh 边界触发
 * INVALID_TOOL_OUTPUT。这里与 renderText 的 JSON 序列化语义保持一致，
 * 一次性清洗 undefined / NaN / Infinity / -0 等非 lossless 值。
 */
function toLosslessJson(value: unknown): unknown {
  const text = JSON.stringify(value)
  return text === undefined ? null : JSON.parse(text)
}

function renderText(args: unknown, value: unknown): Array<{ type: string; text?: string }> {
  return [{ type: "text", text: JSON.stringify(value) }]
}

export function defineTool<A>(spec: ToolSpec<A>): DshToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: { schema: OUTPUT_SCHEMA, render: renderText },
    timeoutMs: spec.timeoutMs,
    isConcurrencySafe: spec.concurrencySafe ? () => true : undefined,
    async execute(rawArgs: unknown, exec: ToolRunContext): Promise<unknown> {
      try {
        enforceExecutionMode(spec.name, spec.requiresMode, exec)
        const output = await runWithAgent(exec.agent, async () => spec.execute(rawArgs as never, exec))
        return toLosslessJson(output)
      } catch (error) {
        const err = error as { code?: string; message?: string; docLine?: number; details?: unknown }
        if (err && typeof err === "object" && err.code && err.message) {
          return toLosslessJson({ ok: false, error: { code: err.code, message: err.message, docLine: err.docLine, details: err.details } })
        }
        return toLosslessJson({
          ok: false,
          error: { code: "E_INTERNAL", message: error instanceof Error ? error.message : String(error) },
        })
      }
    },
  }
}

/** 把一组工具注册进宿主，统一叠加可见性条件和执行层模式门禁。 */
export function registerTools(
  ctx: DshContext,
  tools: DshToolDefinition[],
  options?: { when?: ToolRegistrationOptions["when"]; requiresMode?: ToolSpec<unknown>["requiresMode"] },
): void {
  for (const tool of tools) {
    let definition = tool
    if (options?.requiresMode) {
      const execute = tool.execute
      const mode = options.requiresMode
      definition = {
        ...tool,
        async execute(args: unknown, exec: ToolRunContext) {
          try {
            enforceExecutionMode(tool.name, mode, exec)
          } catch (error) {
            const failure = error as { code?: string; message?: string }
            return { ok: false, error: { code: failure.code ?? ErrCodes.E_TOOL_FORBIDDEN, message: failure.message ?? String(error) } }
          }
          return execute(args, exec)
        },
      }
    }
    ctx.tools.register(definition, options?.when ? { when: options.when } : undefined)
  }
}

/** JSON Schema 简写构造器。 */
export function objSchema(properties: Record<string, unknown>, required: string[] = [], additionalProperties = false): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties }
}

export const str = { type: "string" } as const
export const num = { type: "number" } as const
export const bool = { type: "boolean" } as const
export function arrayOf(items: unknown): Record<string, unknown> {
  return { type: "array", items }
}
export const lineRange = {
  type: "array",
  items: { type: "number" },
  minItems: 2,
  maxItems: 2,
  description: "闭区间 [lineStart, lineEnd]，1 基绝对行号",
} as const
