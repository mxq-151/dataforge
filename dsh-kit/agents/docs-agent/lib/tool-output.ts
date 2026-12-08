/**
 * 工具输出规范化：业务工具仍返回 JSON 字符串，DSH 只接受 JSON 值。
 *
 * - 有 outputSchema 的工具用业务 schema 校验；
 * - 未声明的用宽松 object schema，避免把任意文本伪装成结构化字段；
 * - 纯文本与数组分别包成 { text } / { data }，保证输出始终是 object。
 */
import { zodToDshJsonSchema } from "./schema"
import { hasStrictSuccessSchema, toolOutputSchema } from "../../../shared/lib/tool-output-contract"
import { sanitizeForLlm } from "../../../shared/lib/backend"

/** 未声明 outputSchema 的工具仍返回对象；DSH 统一按 object 校验。 */
export const UNTYPED_OUTPUT = {
  schema: { type: "object", additionalProperties: true },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
}

/** 有严格业务 outputSchema 的工具用失败信封 + 成功契约；转换失败时保留宽松 object。 */
export function outputOf(tool) {
  if (!hasStrictSuccessSchema(tool.raw?.outputSchema)) return UNTYPED_OUTPUT
  try {
    return {
      schema: zodToDshJsonSchema(toolOutputSchema(tool.raw.outputSchema)),
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
    }
  } catch {
    return UNTYPED_OUTPUT
  }
}

/** 业务工具返回 JSON 字符串；规范成 object，供 DSH 输出 schema 校验。 */
export function canonicalToolValue(result) {
  let value
  if (result && typeof result === "object" && !Array.isArray(result)) value = result
  else if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result)
      value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { data: parsed }
    } catch {
      value = { text: result }
    }
  } else value = { data: result }
  // 唯一模型可见出口：事件与最终输出也复用此递归脱敏结果。
  return sanitizeForLlm(value)
}
