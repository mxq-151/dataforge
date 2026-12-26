/**
 * 语义规约接口统一信封解码。
 *
 * 后端所有 semspec 接口统一返回 `Result<T>`：
 * `{ code, message, data: T, meta?: SemspecMeta }`（2026-12-02 起不再有内层信封）。
 * 本模块把 `data` 与 `meta` 拆出来，向上层返回 `ApiResult<T>`。
 */

import { request } from './index';
import type { RequestOptions } from './index';

export interface SemspecError {
  code: string;
  message: string;
}

export interface SemspecMeta {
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
  meta?: SemspecMeta;
}

/** 请求统一 `Result<T>` 端点。 */
export async function resultRequest<T>(
  path: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const res = await request<{ code: number; message: string; data: T; meta?: SemspecMeta }>(path, options);
  return { code: res.code, message: res.message, data: res.data, meta: res.meta };
}
