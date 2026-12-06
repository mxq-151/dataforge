/** 工具输出契约的 Zod 构建器；仅插件/工具定义引入，避免宿主控制面包体积膨胀。 */
import { z } from "zod"

export const ToolIssueSchema = z.object({
  code: z.string().optional(),
  severity: z.string().optional(),
  chapter: z.number().optional(),
  path: z.string().optional(),
  message: z.string().optional(),
  repair: z.string().optional(),
  gate: z.string().optional(),
  ownerStage: z.string().optional(),
}).passthrough()

export const ToolFileSchema = z.object({
  path: z.string(),
  hash: z.string().optional(),
  bytes: z.number().optional(),
  status: z.string().optional(),
}).passthrough()

export const ErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  code: z.string(),
  message: z.string().optional(),
}).passthrough()

export function successObjectSchema<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object({ ok: z.literal(true).optional(), ...shape }).passthrough()
}

/**
 * DSH 展示/输出校验：保持 object-root，允许失败信封的 ok:false/code/message。
 * 原始 success schema 不放宽，guard 仍用它阻止异常成功结果推进状态。
 */
export function toolOutputSchema(success: z.ZodType) {
  if (success instanceof z.ZodObject) {
    // DSH 无法区分成功与失败调用；字段全部可选以容纳错误回执。
    // 成功结果的必填字段由 guard 使用原 success schema 严格校验。
    return success.partial().extend({
      ok: z.boolean().optional(),
      code: z.string().optional(),
      message: z.string().optional(),
    }).passthrough()
  }
  return z.object({
    ok: z.boolean().optional(),
    code: z.string().optional(),
    message: z.string().optional(),
  }).passthrough()
}

export { hasStrictSuccessSchema } from "./tool-output-schema"
