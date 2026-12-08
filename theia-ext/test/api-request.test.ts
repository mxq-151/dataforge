/**
 * api/index request() 单测（fetch / localStorage / window 全部使用最小桩）。
 *
 * 覆盖：URL 拼装（host + path + query）、请求头（Content-Type / Bearer / 自定义头合并 / 签名头）、
 * 成功解析 {code,data,message}、业务 code !== 200、HTTP 状态码错误映射与后端 message 透传、
 * 敏感 message 过滤、suppressError 不触发全局提示，以及传输层失败统一包装为 ApiError
 * （内部超时 code=0 / 调用方取消 code=-1 / 网络不可达 code=0）。
 *
 * 说明：后端端口探测（session.ensureApiHostDetected）也走 fetch，桩里把探测路径固定返回 401，
 * 从而让探测判定为「可达」并使用预置的 host。
 */
import { after, afterEach, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

interface FetchCall {
  url: string;
  init: RequestInit;
}

const PROBE_HOST = 'http://localhost:9393';
const PROBE_PATH = '/api/system/auth/info';

let calls: FetchCall[] = [];
let responder: (url: string, init: RequestInit) => Promise<Response>;

let request: (path: string, options?: Record<string, unknown>) => Promise<unknown>;
let setApiErrorHandler: (handler: ((message: string) => void) | null) => void;

/** request() 的统一错误类型：业务码/HTTP 状态码放在 code，传输层失败固定 0。 */
type ApiErrorInstance = Error & { code: number; data?: unknown };
let ApiError: new (message: string, code: number, data?: unknown) => ApiErrorInstance;

/**
 * 断言抛出的是 ApiError，并核对类型、name、code、message 与 data。
 * 不用 `Error:` 字符串匹配，避免实现把异常换成别的类型后测试仍然误绿。
 */
async function rejectsWithApiError(
  action: () => Promise<unknown>,
  expected: { code: number; message: string | RegExp; data?: unknown }
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof ApiError, `应抛 ApiError，实际为 ${(error as Error)?.name ?? typeof error}`);
    assert.equal(error.name, 'ApiError');
    assert.equal(error.code, expected.code);
    if (expected.message instanceof RegExp) {
      assert.match(error.message, expected.message);
    } else {
      assert.equal(error.message, expected.message);
    }
    if ('data' in expected) assert.deepEqual(error.data, expected.data);
    return true;
  });
}

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, String(value));
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => storage.clear(),
  key: (index: number) => Array.from(storage.keys())[index] ?? null,
  get length() {
    return storage.size;
  }
};

const json = (body: unknown, status = 200, statusText = 'OK'): Response => new Response(JSON.stringify(body), { status, statusText });

const nonJson = (status: number, statusText: string, body = '<html>error</html>'): Response => new Response(body, { status, statusText });

/** 非探测请求（探测请求固定按 401 处理，视为后端可达） */
const apiCalls = (): FetchCall[] => calls.filter(call => !call.url.endsWith(PROBE_PATH));

describe('request()', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  before(async () => {
    storage.set('dataforge_api_host', PROBE_HOST);
    storage.set('auth_token', 'tok-abc');

    responder = async () => json({ code: 200, data: null, message: 'ok' });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init: init ?? {} });
      if (url.endsWith(PROBE_PATH)) {
        return new Response(null, { status: 401, statusText: 'Unauthorized' });
      }
      return responder(url, init ?? {});
    }) as typeof fetch;

    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      location: { search: '' }
    };

    const api = await import('../src/browser/dataforge/api/index');
    request = api.request as typeof request;
    setApiErrorHandler = api.setApiErrorHandler;
    ApiError = api.ApiError;
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  afterEach(() => {
    calls = [];
    storage.set('auth_token', 'tok-abc');
    setApiErrorHandler(null);
  });

  test('成功解析 {code,data,message}，URL 带 host 与有效 query', async () => {
    responder = async () => json({ code: 200, data: { list: [1, 2] }, message: 'ok' });
    const data = await request('/api/demo', { params: { a: '1', b: '', c: undefined } });

    assert.deepEqual(data, { code: 200, data: { list: [1, 2] }, message: 'ok' });
    assert.equal(apiCalls().length, 1);
    assert.equal(apiCalls()[0].url, `${PROBE_HOST}/api/demo?a=1`);
  });

  test('请求头：Content-Type、Bearer、自定义头与签名头', async () => {
    responder = async () => json({ code: 200, data: null });
    await request('/api/demo', { headers: { 'X-Custom': 'c1' } });

    const headers = apiCalls()[0].init.headers as Record<string, string>;
    assert.equal(headers['Content-Type'], 'application/json');
    assert.equal(headers['Authorization'], 'Bearer tok-abc');
    assert.equal(headers['X-Custom'], 'c1');
    assert.match(headers['X-Request-Timestamp'], /^\d+$/);
    assert.match(headers['X-Request-Nonce'], /^[0-9a-f]{32}$/);
    assert.match(headers['X-Request-Signature'], /^[0-9a-f]{64}$/);
  });

  test('无 token 时不带 Authorization 头', async () => {
    storage.delete('auth_token');
    responder = async () => json({ code: 200, data: null });
    await request('/api/demo');

    const headers = apiCalls()[0].init.headers as Record<string, string>;
    assert.equal('Authorization' in headers, false);
    assert.equal(headers['Content-Type'], 'application/json');
  });

  test('code !== 200 抛后端 message，并触发全局错误提示', async () => {
    const body = { code: 5001, data: null, message: '指标编码已存在' };
    responder = async () => json(body);
    const seen: string[] = [];
    setApiErrorHandler(message => seen.push(message));

    await rejectsWithApiError(() => request('/api/demo'), {
      code: 5001,
      message: '指标编码已存在',
      data: body
    });
    assert.deepEqual(seen, ['指标编码已存在']);
  });

  test('code !== 200 且无 message 时使用兜底文案', async () => {
    const body = { code: 5001, data: null };
    responder = async () => json(body);
    await rejectsWithApiError(() => request('/api/demo'), {
      code: 5001,
      message: '业务处理失败 (code: 5001)',
      data: body
    });
  });

  test('suppressError 仍抛错，但不触发全局提示', async () => {
    responder = async () => json({ code: 404, message: 'not deployed' });
    const seen: string[] = [];
    setApiErrorHandler(message => seen.push(message));

    await rejectsWithApiError(() => request('/api/demo', { suppressError: true }), {
      code: 404,
      message: 'not deployed'
    });
    assert.deepEqual(seen, []);
  });

  test('HTTP 401/403/500 映射为状态码通用文案（响应体非 JSON）', async () => {
    responder = async () => nonJson(401, 'Unauthorized');
    await rejectsWithApiError(() => request('/api/demo'), { code: 401, message: '认证失败，请重新登录' });

    responder = async () => nonJson(403, 'Forbidden');
    await rejectsWithApiError(() => request('/api/demo'), { code: 403, message: '无权限执行此操作' });

    responder = async () => nonJson(500, 'Internal Server Error');
    await rejectsWithApiError(() => request('/api/demo'), { code: 500, message: '服务器内部错误' });
  });

  test('HTTP 错误时后端安全 message 优先于通用文案', async () => {
    responder = async () => json({ message: '令牌已过期' }, 403, 'Forbidden');
    await rejectsWithApiError(() => request('/api/demo'), { code: 403, message: '令牌已过期' });
  });

  test('HTTP 409 的门禁违规数组保留在 ApiError.data', async () => {
    const violations = [{ rule: 'R-BE6', assetId: 'bentity:order', message: 'min 不能大于 max' }];
    responder = async () => json({ code: 409, message: '发布被硬门禁拒绝', data: violations }, 409, 'Conflict');
    await rejectsWithApiError(() => request('/api/demo'), {
      code: 409,
      message: '发布被硬门禁拒绝',
      data: violations
    });
  });

  test('HTTP 错误时含堆栈/框架信息的 message 被过滤为通用文案', async () => {
    responder = async () =>
      json({ message: 'java.lang.NullPointerException at com.dataforge.X.y(X.java:1)' }, 500, 'Internal Server Error');
    await rejectsWithApiError(() => request('/api/demo'), { code: 500, message: '服务器内部错误' });
  });

  test('HTTP 错误时超过 200 字符的 message 被过滤为通用文案', async () => {
    responder = async () => json({ message: 'x'.repeat(201) }, 500, 'Internal Server Error');
    await rejectsWithApiError(() => request('/api/demo'), { code: 500, message: '服务器内部错误' });
  });

  test('HTTP 错误会触发全局提示，suppressError 时不触发', async () => {
    const seen: string[] = [];
    setApiErrorHandler(message => seen.push(message));

    responder = async () => nonJson(500, 'Internal Server Error');
    await rejectsWithApiError(() => request('/api/demo'), { code: 500, message: '服务器内部错误' });
    assert.deepEqual(seen, ['服务器内部错误']);

    responder = async () => nonJson(500, 'Internal Server Error');
    await rejectsWithApiError(() => request('/api/demo', { suppressError: true }), {
      code: 500,
      message: '服务器内部错误'
    });
    assert.deepEqual(seen, ['服务器内部错误']);
  });

  /**
   * 挂起直到 fetch 的 signal 被中止，模拟真实 fetch 在 signal abort 时 reject。
   * onStart 用于等请求真正走到 fetch（内部超时定时器此时已创建）。
   */
  const pendingUntilAborted = (init: RequestInit, onStart?: () => void): Promise<Response> =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init.signal as AbortSignal;
      const fail = () => reject(new DOMException('This operation was aborted', 'AbortError'));
      onStart?.();
      if (signal.aborted) return fail();
      signal.addEventListener('abort', fail, { once: true });
    });

  test('只有内部超时：code=0，保留「请求超时」文案', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let started: () => void = () => {};
    const reachedFetch = new Promise<void>(resolve => {
      started = resolve;
    });
    responder = (_url, init) => pendingUntilAborted(init, started);

    const pending = request('/api/demo');
    await reachedFetch;
    t.mock.timers.tick(30_000);

    await rejectsWithApiError(() => pending, {
      code: 0,
      message: `请求超时（30s）：${PROBE_HOST}/api/demo`,
      data: { url: `${PROBE_HOST}/api/demo`, reason: 'timeout', cause: 'This operation was aborted' }
    });
  });

  test('只有外部取消：code=-1，使用取消语义而不是超时', async () => {
    const controller = new AbortController();
    let started: () => void = () => {};
    const reachedFetch = new Promise<void>(resolve => {
      started = resolve;
    });
    responder = (_url, init) => pendingUntilAborted(init, started);

    const pending = request('/api/demo', { signal: controller.signal });
    await reachedFetch;
    controller.abort();

    await rejectsWithApiError(() => pending, {
      code: -1,
      message: `请求已取消：${PROBE_HOST}/api/demo`,
      data: { url: `${PROBE_HOST}/api/demo`, reason: 'canceled', cause: 'This operation was aborted' }
    });
  });

  test('外部取消与内部超时几乎同时触发：按最先触发的信号归类，结果稳定', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const scenarios = [
      {
        name: '先取消后超时',
        run: (controller: AbortController, tick: () => void) => {
          controller.abort();
          tick();
        },
        code: -1,
        message: `请求已取消：${PROBE_HOST}/api/demo`,
        reason: 'canceled'
      },
      {
        name: '先超时后取消',
        run: (controller: AbortController, tick: () => void) => {
          tick();
          controller.abort();
        },
        code: 0,
        message: `请求超时（30s）：${PROBE_HOST}/api/demo`,
        reason: 'timeout'
      }
    ];

    for (const scenario of scenarios) {
      const controller = new AbortController();
      let started: () => void = () => {};
      const reachedFetch = new Promise<void>(resolve => {
        started = resolve;
      });
      responder = (_url, init) => pendingUntilAborted(init, started);

      const pending = request('/api/demo', { signal: controller.signal });
      await reachedFetch;
      scenario.run(controller, () => t.mock.timers.tick(30_000));

      await rejectsWithApiError(() => pending, {
        code: scenario.code,
        message: scenario.message,
        data: { url: `${PROBE_HOST}/api/demo`, reason: scenario.reason, cause: 'This operation was aborted' }
      });
    }
  });

  test('网络错误统一包装为 ApiError(code=0)，原始错误放进 data.cause', async () => {
    responder = async () => {
      throw new TypeError('fetch failed');
    };
    await rejectsWithApiError(() => request('/api/demo'), {
      code: 0,
      message: `无法连接后端服务：${PROBE_HOST}`,
      data: { url: `${PROBE_HOST}/api/demo`, reason: 'network', cause: 'fetch failed' }
    });
  });
});
