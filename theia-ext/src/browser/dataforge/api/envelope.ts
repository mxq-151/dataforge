/**
 * 本体接口统一信封解码。
 *
 * 后端所有 ontology 接口统一返回 `Result<OntologyEnvelope<T>>`：
 * `{ code, message, data: { outcome, retryable, data, error, meta } }`。
 * 本模块把内层信封拆掉，向上层返回 `{ code, message, data: T }`，
 * 页面因此只需要关心业务数据本身。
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
  warnings?: string[];
  elapsedMs?: number;
}

/** 本体接口四态外壳：ok | unavailable | not_implemented | failed。 */
export interface OntologyEnvelope<T> {
  outcome: 'ok' | 'unavailable' | 'not_implemented' | 'failed';
  retryable: boolean;
  data: T | null;
  error: OntologyError | null;
  meta: OntologyMeta | null;
}

/** 解码后的响应：data 直接是业务数据（非 ok/空数据在解码阶段已抛错）。 */
export interface ApiResult<T> {
  code: number;
  message: string;
  data: T;
}

/** 非 ok 态映射成页面可读的 HTTP 语义码。 */
function failureCode(outcome: OntologyEnvelope<unknown>['outcome']): number {
  if (outcome === 'not_implemented') {
    return 501;
  }
  if (outcome === 'unavailable') {
    return 503;
  }
  return 500;
}

/**
 * 请求只有外层 `Result` 的端点（v2 `/state/current`、`/publish/**`）。
 * `request` 已对业务码非 200 抛 ApiError，这里只把 body 的 data 取出来。
 */
export async function resultRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const res = await request<{ code: number; message: string; data: T }>(path, options);
  return { code: res.code, message: res.message, data: res.data };
}

/** 请求统一信封接口并拆出内层 data；非 ok 或空数据抛 ApiError，由页面 catch 统一提示。 */
export async function envelopeRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const res = await request<{ code: number; message: string; data: OntologyEnvelope<T> | null }>(path, options);
  const envelope = res.data;
  if (res.code !== 200) {
    throw new ApiError(res.message || `HTTP ${res.code}`, res.code, envelope);
  }
  if (!envelope || envelope.outcome !== 'ok' || envelope.data === null || envelope.data === undefined) {
    const message = envelope?.error
      ? `${envelope.error.code} ${envelope.error.message}`
      : `HTTP ${res.code}`;
    throw new ApiError(message, envelope ? failureCode(envelope.outcome) : res.code, envelope);
  }
  return { code: res.code, message: res.message, data: envelope.data };
}
