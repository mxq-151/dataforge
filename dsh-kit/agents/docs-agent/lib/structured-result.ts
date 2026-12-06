/**
 * 子 agent 结构化 finalize 的解析。
 *
 * 权威来源优先使用 DSH result.structured（按 outputSchema 校验）；仅当 provider
 * 不支持 outputSchema 时才回退到会话日志配对 tool/call 与 tool/result。
 */
import type { DshAgentSpec } from "../../../shared/dsh-agent-spec"
import { parseWithZod, zodToDshJsonSchema } from "./schema"

export type ParsedStructuredFinalize =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: string; message: string }

/** 取 finalize 工具的 object-root JSON Schema；无法转换时返回 undefined 走回退。 */
export function finalizeOutputSchemaOf(spec: DshAgentSpec): Record<string, unknown> | undefined {
  const tool = spec.tools.find(item => item.finalize)
  if (!tool) return undefined
  try {
    const schema = zodToDshJsonSchema(tool.inputSchema)
    return schema.type === "object" ? schema : undefined
  } catch {
    // 包含 DSH 子集不支持的构造时不让派发直接失败，交由会话日志回退。
    return undefined
  }
}

/**
 * 解析 DSH 返回的结构化结果。
 * 返回 null 表示 provider 没有给出 structured；返回 ok:false 表示给了但业务
 * schema 不通过，此时不得回退（结果已权威，只是非法）。
 */
export function parseStructuredFinalize(
  value: unknown,
  spec: DshAgentSpec,
): ParsedStructuredFinalize | null {
  if (value === undefined || value === null) return null
  const tool = spec.tools.find(item => item.finalize)
  if (!tool) return null
  try {
    return { ok: true, result: parseWithZod(tool.inputSchema, value) as Record<string, unknown> }
  } catch (caught) {
    return {
      ok: false,
      code: "E_CHILD_FINALIZE_ARGS",
      message: caught instanceof Error ? caught.message : String(caught),
    }
  }
}
