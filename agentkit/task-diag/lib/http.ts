/**
 * task-diag 的 HTTP 兼容层。
 *
 * 传输实现已上移到 `agentkit/shared/lib/http.ts`；本文件只保留 D 段错误语义，
 * 避免 task-diag 的工具与测试感知迁移：
 * - 共享层抛出带 `kind` 的 HttpError；
 * - 这里把 bad_request 映射到 D07，其余映射到 D09（保持原有行为）；
 * - DiagError 仍是 task-diag 的领域错误类型，供工具与预算使用。
 */
import { CODES } from "./constants"
import {
  HttpError,
  apiHost as sharedApiHost,
  requestJson as sharedRequestJson,
  toolFail as sharedToolFail,
  type HttpFailureKind,
  type RequestOptions,
} from "../../shared/lib/http"

export {
  SUCCESS_CODE,
  authToken,
  buildQuery,
  hasApiAccess,
  toolFail,
  toolOk,
  type QueryValue,
  type RequestOptions,
} from "../../shared/lib/http"

export class DiagError extends Error {
  readonly code: string
  readonly detail?: unknown

  constructor(code: string, message: string, detail?: unknown) {
    super(`[${code}] ${message}`)
    this.name = "DiagError"
    this.code = code
    this.detail = detail
  }
}

export function diagError(code: string, message: string, detail?: unknown): DiagError {
  return new DiagError(code, message, detail)
}

function codeOfKind(kind: HttpFailureKind): string {
  return kind === "bad_request" ? CODES.SCHEMA : CODES.API_UNAVAILABLE
}

/** 保留旧行为：apiHost 缺失时抛 DiagError，而不是共享层的 HttpError。 */
export function apiHost(): string {
  try {
    return sharedApiHost()
  } catch (error) {
    if (error instanceof HttpError) throw new DiagError(CODES.API_UNAVAILABLE, error.message)
    throw error
  }
}

export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  try {
    return await sharedRequestJson<T>(path, options)
  } catch (error) {
    if (error instanceof HttpError) {
      throw new DiagError(codeOfKind(error.kind), error.message, {
        status: error.status,
        businessCode: error.businessCode,
        kind: error.kind,
      })
    }
    throw error
  }
}

/** 工具统一异常出口：DiagError 原样透出，HttpError 映射 D 段，未知异常归入 D09。 */
export function toolError(error: unknown): string {
  if (error instanceof DiagError) return sharedToolFail(error.code, error.message, { detail: error.detail })
  if (error instanceof HttpError) {
    return sharedToolFail(codeOfKind(error.kind), error.message, { detail: error.detail })
  }
  return sharedToolFail(CODES.API_UNAVAILABLE, error instanceof Error ? error.message : String(error))
}
