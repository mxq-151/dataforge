/**
 * req-doc 工具返回信封适配层。
 *
 * Phase 2：与 task-diag / data-analysis / dw-dev 共用 `ok/code/message/requirements/truncated`，
 * 同时保留 req-doc 已有的 `expected` 扩展位（字段契约错误时必须给出期望字段）。
 * 本文件不引入领域逻辑，只做信封拼装与收窄。
 */
import {
  toolFail as sharedToolFail,
  toolOk as sharedToolOk,
  toolResult as sharedToolResult,
  toolError as sharedToolError,
  type ToolResultOptions,
} from "../../shared/lib/http"

export type { ToolResultOptions }

export function toolOk(data: Record<string, unknown>, options?: ToolResultOptions): string {
  return sharedToolOk(data, options)
}

/** 自带 ok 的返回体（如 partial 标记），仍享受统一收窄。 */
export function toolResult(payload: Record<string, unknown>, options?: ToolResultOptions): string {
  return sharedToolResult(payload, options)
}

/**
 * 失败信封：`expected` 与 `requirements` 都走扩展位，不改变顶层键。
 * 调用方不再直接拼 `JSON.stringify({ ok:false, ... })`。
 */
export function toolFail(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  options?: ToolResultOptions,
): string {
  return sharedToolFail(code, message, extra, options)
}

export function toolError(error: unknown, options?: ToolResultOptions): string {
  return sharedToolError(error, options)
}

/** 把“还缺什么”统一放进 requirements，便于模型据此继续，而不是猜。 */
export function withRequirements(items: string[]): { requirements: string[] } {
  return { requirements: items }
}
