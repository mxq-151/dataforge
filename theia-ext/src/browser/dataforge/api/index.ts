// httpCore 是零依赖纯工具模块（不反向依赖本文件），可安全引入
import { buildQuery, createTimeout, statusMessage } from './httpCore';
import { ensureApiHostDetected, getApiHost, getAuthToken } from '../session';
import { trace } from '../../dataforge-tab-trace';

// 会话配置（后端地址、鉴权凭据）已迁至 src/session.ts——它比 api 层更底层，
// utils 等模块需要读取 host/token 时不应依赖整个 api 层。
// 这里原样 re-export，既有引用无需改动。
export { getApiHost, setApiHost, getAuthToken, setAuthToken } from '../session';

const API_CONFIG = {
  timeout: 30000
};

/** 传输层失败的 code：0 = 后端不可达/超时；-1 = 调用方主动取消（不是后端错误）。 */
const TRANSPORT_ERROR_CODE = 0;
const CLIENT_CANCELED_CODE = -1;

async function generateRequestSignature(method: string, path: string, timestamp: number, nonce: string, body?: string): Promise<string> {
  const token = await getAuthToken();
  const payload = `${method.toUpperCase()}${path}${timestamp}${nonce}${body || ''}${token || ''}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(payload);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function generateNonce(): string {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 接口错误：保留后端业务码，便于调用方按 403/409/410/503 等分支处理
 * （例如 Ranger 策略重复创建返回 409 时需改用 PUT）。
 */
export class ApiError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.data = data;
  }
}

let apiErrorHandler: ((message: string) => void) | null = null;

export const setApiErrorHandler = (handler: ((message: string) => void) | null) => {
  apiErrorHandler = handler;
};

export interface RequestOptions extends RequestInit {
  params?: Record<string, string>;
  /** 为 true 时即使请求失败也不触发全局错误提示（用于「后端接口尚未部署」时可安全降级的请求） */
  suppressError?: boolean;
  /** 调用方取消信号；与内部超时组合，任一触发都会中止请求。 */
  signal?: AbortSignal;
}

let requestSeq = 0;

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { params, suppressError, signal: callerSignal, ...init } = options;
  const requestId = ++requestSeq;
  const startedAt = performance.now();
  trace('http.begin', { requestId, path, method: init.method || 'GET' });

  // 等后端端口探测完成（8082 / 8083 自适应），避免首个请求打到不存在的端口
  await ensureApiHostDetected();
  const url = `${getApiHost()}${path}${buildQuery(params)}`;

  const timestamp = Date.now();
  const nonce = generateNonce();
  const method = init.method || 'GET';
  const bodyStr = init.body ? String(init.body) : undefined;
  const signature = await generateRequestSignature(method, path, timestamp, nonce, bodyStr);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Request-Timestamp': String(timestamp),
    'X-Request-Nonce': nonce,
    'X-Request-Signature': signature,
    ...(options.headers as Record<string, string>)
  };

  const token = await getAuthToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const { signal: timeoutSignal, dispose } = createTimeout(API_CONFIG.timeout);
  // 调用方取消与内部超时并存：任一触发都中止请求，并记录先触发的是哪一个，
  // 避免两者几乎同时发生时把「用户取消」误报成「请求超时」。
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  let abortSource: 'timeout' | 'caller' | null = null;
  const markCallerAbort = () => {
    if (!abortSource) abortSource = 'caller';
  };
  const markTimeoutAbort = () => {
    if (!abortSource) abortSource = 'timeout';
  };
  callerSignal?.addEventListener('abort', markCallerAbort, { once: true });
  timeoutSignal.addEventListener('abort', markTimeoutAbort, { once: true });

  try {
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers, signal });
    } catch (error) {
      // 传输层失败（端口未监听、地址错误、DNS 解析失败、超时、调用方取消）统一包装成 ApiError：
      // code=0 表示后端不可达/超时，code=-1 表示调用方主动取消。
      const err = error as Error;
      const aborted = err?.name === 'AbortError' || signal.aborted;
      // 先触发者优先；监听器没来得及挂上时（例如调用前 signal 已 aborted）按 aborted 状态兜底。
      const source = abortSource ?? (callerSignal?.aborted ? 'caller' : 'timeout');
      const detail = { url, cause: err?.message };
      if (aborted && source === 'caller') {
        throw new ApiError(`请求已取消：${url}`, CLIENT_CANCELED_CODE, { ...detail, reason: 'canceled' });
      }
      if (aborted) {
        throw new ApiError(
          `请求超时（${API_CONFIG.timeout / 1000}s）：${url}`,
          TRANSPORT_ERROR_CODE,
          { ...detail, reason: 'timeout' }
        );
      }
      throw new ApiError(`无法连接后端服务：${getApiHost()}`, TRANSPORT_ERROR_CODE, {
        ...detail,
        reason: 'network'
      });
    }
    if (!res.ok) {
      // L13 修复：不直接暴露 statusText（可能含服务器版本信息），映射为通用消息。
      // 响应体仍完整保留在 ApiError.data：发布门禁等场景需要渲染结构化 violations。
      let errMsg = statusMessage(res.status);
      let body: unknown;
      try {
        body = await res.json();
        const message = body && typeof body === 'object' ? (body as { message?: unknown }).message : undefined;
        if (message) {
          const backendMsg = String(message);
          // 过滤掉包含堆栈/SQL/路径的泄露信息
          if (/at\s+\w+\.\w+|java\.lang\.|SQLException|SELECT\s+|INSERT\s+|UPDATE\s+|DELETE\s+|\/[a-zA-Z]:\//.test(backendMsg)) {
            // 检测到敏感信息，使用通用消息
          } else if (backendMsg.length <= 200) {
            errMsg = backendMsg;
          }
        }
      } catch {
        /* 非 JSON 错误响应：保留 undefined data 与通用消息 */
      }
      if (!suppressError) apiErrorHandler?.(errMsg);
      const responseData = body && typeof body === 'object' && 'data' in body
        ? (body as { data?: unknown }).data
        : body;
      throw new ApiError(errMsg, res.status, responseData);
    }
    const data = (await res.json()) as T;
    if (data && typeof data === 'object' && 'code' in data && (data as Record<string, unknown>).code !== 200) {
      const code = (data as Record<string, unknown>).code as number;
      const msg = (data as Record<string, unknown>).message as string | undefined;
      if (msg && !suppressError) apiErrorHandler?.(msg);
      // 业务错误：HTTP 虽为 200，但后端返回非成功码。必须抛异常，
      // 否则调用方会把失败当成成功继续执行（例如指标保存仍提示"提交成功"）。
      throw new ApiError(msg || `业务处理失败 (code: ${code})`, code, data);
    }
    trace('http.end', {
      requestId,
      path,
      ok: true,
      ms: Math.round(performance.now() - startedAt)
    });
    return data;
  } catch (error) {
    trace('http.error', {
      requestId,
      path,
      ok: false,
      ms: Math.round(performance.now() - startedAt),
      message: error instanceof Error ? error.message : String(error)
    });
    throw error;
  } finally {
    callerSignal?.removeEventListener('abort', markCallerAbort);
    timeoutSignal.removeEventListener('abort', markTimeoutAbort);
    dispose();
  }
}

export default request;
