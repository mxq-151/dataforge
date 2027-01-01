/** 工具定义辅助：业务 handler 返回 ToolResult → dsh ToolDefinition。
 *
 * output.schema 固定为 {ok, data, error} 信封；render 把结果序列化为
 * 模型可读 JSON 文本（dsh 负责预算截断）。
 */
import { ErrCodes, ToolFailure, type ToolResult } from "../shared/errors"
import type { DshContext, DshToolDefinition, ToolOutputDefinition, ToolRegistrationOptions, ToolRunContext } from "./types"
import { runWithAgent } from "./execution"
import { hasDataForgeRuntime, requireSession } from "./session-context"
import { isCodeAgent, isDataAgent, isDocsAgent, isReviewAgent } from "./mode"

export type ToolModePolicy = "docs" | "code" | "data" | "review" | "docs-or-code" | "docs-or-review" | "docs-or-code-or-review" | "non-data" | "local-only"

export interface ToolSpec<A = unknown> {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 业务实现：返回统一信封；抛错由壳层归一化。 */
  execute(args: A, exec: ToolRunContext): Promise<ToolResult> | ToolResult
  /** 可选：自定义模型可见渲染；缺省沿用 renderText(JSON.stringify(value))。
   * canonical 返回值仍按 OUTPUT_SCHEMA 校验并原样返回，本钩子仅影响模型/ACP 可见文本。 */
  render?: (args: A, value: unknown) => Array<{ type: string; text?: string }>
  /** 并发安全分类：默认排他（00 §10 单写者模型）。 */
  concurrencySafe?: boolean
  timeoutMs?: number
}

function modeAllowed(mode: ToolModePolicy, agent: ToolRunContext["agent"]): boolean {
  switch (mode) {
    case "docs": return isDocsAgent({ agent })
    case "code": return isCodeAgent({ agent })
    case "data": return isDataAgent({ agent })
    case "review": return isReviewAgent({ agent })
    case "docs-or-code": return isDocsAgent({ agent }) || isCodeAgent({ agent })
    case "docs-or-review": return isDocsAgent({ agent }) || isReviewAgent({ agent })
    case "docs-or-code-or-review": return isDocsAgent({ agent }) || isCodeAgent({ agent }) || isReviewAgent({ agent })
    // 仅 docs/code 业务轮次；review 只读会话不继承 docs/code 工具（workspace 只读工具走 docs-or-code-or-review）。
    case "non-data": return isDocsAgent({ agent }) || isCodeAgent({ agent })
    case "local-only": return false
  }
}

function enforceExecutionMode(name: string, mode: ToolModePolicy, exec: ToolRunContext): void {
  // 独立测试/CLI 没有 ACP 身份时保留本地宿主兼容；DataForge 运行时一律按绑定判定。
  if (!hasDataForgeRuntime() && !exec.agent?.session?.header?.id && !exec.agent?.session?.id && !exec.agent?.id) return
  // 缺失/损坏绑定先报确定性会话错误，不能被合并成“模式不匹配”。
  if (hasDataForgeRuntime()) requireSession(exec.agent)
  if (!modeAllowed(mode, exec.agent)) {
    throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN, `E_TOOL_FORBIDDEN: 当前会话模式无权执行 ${name}（需要 ${mode}）`)
  }
}

/** 可见性与执行层共用同一策略，避免 when 与 requiresMode 两处声明漂移。 */
export function whenMode(mode: ToolModePolicy): NonNullable<ToolRegistrationOptions["when"]> {
  return ({ agent }) => {
    const candidate = agent as ToolRunContext["agent"]
    if (!hasDataForgeRuntime() && !candidate?.session?.header?.id && !candidate?.session?.id && !candidate?.id) return true
    return modeAllowed(mode, candidate)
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

function renderText(_args: unknown, value: unknown): Array<{ type: string; text?: string }> {
  return [{ type: "text", text: JSON.stringify(value) }]
}

function warnRenderFallback(name: string, reason: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : error !== undefined ? String(error) : ""
  console.warn(`[define-tool] ${name} 自定义 render ${reason}，已回退默认 JSON 渲染${detail ? `：${detail}` : ""}`)
}

/** 校验自定义 render 结果结构，并要求 JSON 形态的 text 为合法 lossless JSON。 */
function validateRenderResult(result: unknown): Array<{ type: string; text?: string }> | undefined {
  if (!Array.isArray(result) || result.length === 0) return undefined
  const parts: Array<{ type: string; text?: string }> = []
  for (const item of result) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    if (typeof record.type !== "string" || !record.type.trim()) return undefined
    if (record.text !== undefined && typeof record.text !== "string") return undefined
    if (typeof record.text === "string") {
      const trimmed = record.text.trim()
      if (!trimmed) return undefined
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          JSON.parse(trimmed)
        } catch {
          return undefined
        }
      }
      parts.push({ type: record.type, text: record.text })
    } else {
      parts.push({ type: record.type })
    }
  }
  return parts
}

function buildRenderer<A>(spec: ToolSpec<A>): ToolOutputDefinition["render"] {
  if (!spec.render) return renderText
  const custom = spec.render
  return (args: unknown, value: unknown) => {
    try {
      const rendered = validateRenderResult(custom(args as A, value))
      if (!rendered) {
        warnRenderFallback(spec.name, "返回为空或结构非法")
        return renderText(args, value)
      }
      return rendered
    } catch (error) {
      warnRenderFallback(spec.name, "执行异常", error)
      return renderText(args, value)
    }
  }
}

export function defineTool<A>(spec: ToolSpec<A>): DshToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: { schema: OUTPUT_SCHEMA, render: buildRenderer(spec) },
    timeoutMs: spec.timeoutMs,
    isConcurrencySafe: spec.concurrencySafe ? () => true : undefined,
    async execute(rawArgs: unknown, exec: ToolRunContext): Promise<unknown> {
      try {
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
  options: {
    requiresMode: ToolModePolicy;
    /** 额外可见性/执行条件；与模式条件取 AND，用于受控实验隔离。 */
    when?: (agent: ToolRunContext["agent"], toolName: string) => boolean;
  },
): void {
  const mode = options.requiresMode
  const modeWhen = whenMode(mode)
  for (const tool of tools) {
    const when: NonNullable<ToolRegistrationOptions["when"]> = (context) =>
      modeWhen(context) && (options.when?.(context.agent, tool.name) ?? true)
    const execute = tool.execute
    const definition: DshToolDefinition = {
      ...tool,
      async execute(args: unknown, exec: ToolRunContext) {
        try {
          enforceExecutionMode(tool.name, mode, exec)
          if (!(options.when?.(exec.agent, tool.name) ?? true)) {
            throw new ToolFailure(ErrCodes.E_TOOL_FORBIDDEN,
              `E_TOOL_FORBIDDEN: 当前受控实验分组无权执行 ${tool.name}`)
          }
        } catch (error) {
          const failure = error as { code?: string; message?: string }
          return { ok: false, error: { code: failure.code ?? ErrCodes.E_TOOL_FORBIDDEN, message: failure.message ?? String(error) } }
        }
        return execute(args, exec)
      },
    }
    ctx.tools.register(definition, { when })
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
  description: "闭区间 [start, end]，1 基行号",
} as const
