/**
 * 本体接口统一信封解码。
 *
 * 后端所有 ontology 接口统一返回 `Result<T>`：
 * `{ code, message, data: T, meta?: OntologyMeta }`（2026-12-02 起不再有内层信封）。
 * 本模块把 `data` 与 `meta` 拆出来，向上层返回 `ApiResult<T>`。
 */

import { ApiError, request } from './index';
import type { RequestOptions } from './index';

export interface OntologyError {
  code: string;
  message: string;
}

export interface OntologyMeta {
  instanceVersion?: number;
  baselineVersion?: number | null;
  releaseVersion?: string | null;
  shapesGraph?: string | null;
  enforced?: boolean | null;
  closureEvaluated?: boolean | null;
  /** v2：本次请求实际读取/当前可用的发布版本。 */
  publishVersion?: number | null;
  currentPublishVersion?: number | null;
  /** 读到的发布版落后于当前发布版（不会静默换版本）。 */
  stale?: boolean;
  /** 依赖的图存储/推理降级（结果仍返回，但可能不完整）。 */
  degraded?: boolean;
  /** 本次返回被分页/上限截断。 */
  partial?: boolean;
  warnings?: Array<{ code: string; message: string }>;
  elapsedMs?: number;
}

/** 解码后的响应：data 直接是业务数据；meta 为可选的请求级信息。 */
export interface ApiResult<T> {
  code: number;
  message: string;
  data: T;
  meta?: OntologyMeta;
}

/** 兼容滚动升级期间的旧内层信封；新服务端不再输出。 */
interface LegacyEnvelope<T> {
  outcome: string;
  retryable?: boolean;
  data?: T | null;
  meta?: OntologyMeta | null;
  error?: OntologyError | null;
}

function isLegacyEnvelope<T>(value: unknown): value is LegacyEnvelope<T> {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as LegacyEnvelope<T>).outcome === 'string' &&
      'data' in (value as object)
  );
}

/** 请求统一 `Result<T>` 端点。 */
export async function resultRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const res = await request<{ code: number; message: string; data: T; meta?: OntologyMeta }>(path, options);
  return { code: res.code, message: res.message, data: res.data, meta: res.meta };
}

/** 历史命名；v2 接口现已统一为 `Result<T>`。 */
export async function envelopeRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const res = await resultRequest<T | LegacyEnvelope<T>>(path, options);
  const raw = res.data;
  if (!isLegacyEnvelope<T>(raw)) {
    return { code: res.code, message: res.message, data: raw as T, meta: res.meta };
  }
  if (raw.outcome === 'ok' && raw.data !== null && raw.data !== undefined) {
    return {
      code: res.code,
      message: res.message,
      data: raw.data,
      meta: raw.meta ?? res.meta
    };
  }
  const message = raw.error ? `${raw.error.code} ${raw.error.message}` : `HTTP ${res.code}`;
  const code = raw.outcome === 'not_implemented' ? 501 : raw.outcome === 'unavailable' ? 503 : 500;
  throw new ApiError(message, code, raw);
}
