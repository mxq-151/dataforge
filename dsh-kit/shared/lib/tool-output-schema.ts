/**
 * 状态推进前的工具结果校验（无 Zod 运行时依赖）。
 *
 * 失败回执（ok:false）可能携带任意诊断字段，不参与成功契约校验；
 * ok !== false 的已执行结果必须满足工具声明的 outputSchema，
 * 否则 guard 不得更新 facts、invalidate 旧证据或推进阶段。
 */
import type { ParsedToolResult } from "../tools/state-guard"

/** z.any()/z.unknown()/未声明 schema 表示尚未声明严格成功契约，保持兼容。 */
export function hasStrictSuccessSchema(schema: unknown): boolean {
  if (!schema || typeof (schema as { safeParse?: unknown }).safeParse !== "function") return false
  const type = (schema as { _def?: { type?: string } })._def?.type
  return type !== "any" && type !== "unknown"
}

export function validateStatefulToolOutput(
  schema: unknown,
  result: ParsedToolResult,
  toolName: string,
): string | undefined {
  if (!hasStrictSuccessSchema(schema) || result.ok === false) return undefined
  const parsed = (schema as { safeParse: (value: unknown) => {
    success: boolean
    error?: { issues: Array<{ path: Array<string | number>; message: string }> }
  } }).safeParse(result)
  if (parsed.success) return undefined
  const issues = (parsed.error?.issues ?? [])
    .slice(0, 12)
    .map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ")
  return `工具 ${toolName} 的成功结果不符合输出契约，已阻止状态推进：${issues}`
}
