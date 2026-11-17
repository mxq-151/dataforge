/**
 * api 层请求基础设施（httpCore）单测。
 *
 * 覆盖：状态码 → 文案（含未知状态码兜底）、query 拼装、Bearer 头、
 * 超时控制器（真实 timer）、ensureOk / ensureOkWithBody 的抛出文案。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  DEFAULT_TIMEOUT_MS,
  HTTP_STATUS_MESSAGES,
  bearerHeader,
  buildQuery,
  createTimeout,
  ensureOk,
  ensureOkWithBody,
  statusMessage
} from '../src/browser/dataforge/api/httpCore';

const res = (status: number, statusText: string, body?: string): Response => new Response(body ?? null, { status, statusText });

describe('statusMessage', () => {
  test('已登记状态码返回对应中文文案', () => {
    assert.equal(statusMessage(400), '请求参数错误');
    assert.equal(statusMessage(401), '认证失败，请重新登录');
    assert.equal(statusMessage(403), '无权限执行此操作');
    assert.equal(statusMessage(404), '请求的资源不存在');
    assert.equal(statusMessage(429), '请求过于频繁，请稍后再试');
    assert.equal(statusMessage(500), '服务器内部错误');
    assert.equal(statusMessage(504), '网关超时');
  });

  test('文案表与实际返回一致（逐项核对）', () => {
    for (const [code, message] of Object.entries(HTTP_STATUS_MESSAGES)) {
      assert.equal(statusMessage(Number(code)), message, `HTTP ${code}`);
    }
  });

  test('未知状态码兜底为「请求失败 (HTTP xxx)」', () => {
    assert.equal(statusMessage(418), '请求失败 (HTTP 418)');
    assert.equal(statusMessage(0), '请求失败 (HTTP 0)');
    assert.equal(statusMessage(599), '请求失败 (HTTP 599)');
  });
});

describe('buildQuery', () => {
  test('缺省 / 空对象返回空串', () => {
    assert.equal(buildQuery(), '');
    assert.equal(buildQuery(undefined), '');
    assert.equal(buildQuery({}), '');
  });

  test('跳过 undefined / null / 空串，保留 0 与 false', () => {
    assert.equal(buildQuery({ a: '1', b: undefined, c: null, d: '', e: 0, f: false }), '?a=1&e=0&f=false');
  });

  test('key 与 value 都做 encodeURIComponent', () => {
    assert.equal(buildQuery({ 'k ey': 'a&b=c' }), '?k%20ey=a%26b%3Dc');
    assert.equal(buildQuery({ q: '中文' }), `?q=${encodeURIComponent('中文')}`);
  });

  test('数组值按 String() 序列化（逗号分隔），对象为 [object Object]', () => {
    assert.equal(buildQuery({ ids: [1, 2, 3] }), `?ids=${encodeURIComponent('1,2,3')}`);
    assert.equal(buildQuery({ o: {} }), `?o=${encodeURIComponent('[object Object]')}`);
  });

  test('只有空值时仍返回空串（不出现孤立的 ?）', () => {
    assert.equal(buildQuery({ a: '', b: null, c: undefined }), '');
  });
});

describe('bearerHeader', () => {
  test('有 token 时带 Authorization', () => {
    assert.deepEqual(bearerHeader('abc123'), { Authorization: 'Bearer abc123' });
  });

  test('无 token（undefined / null / 空串）时不设置 Authorization', () => {
    assert.deepEqual(bearerHeader(undefined), {});
    assert.deepEqual(bearerHeader(null), {});
    assert.deepEqual(bearerHeader(''), {});
  });

  test('extra 头参与合并，token 优先覆盖同名 Authorization', () => {
    assert.deepEqual(bearerHeader('t', { Accept: 'application/json', 'X-Trace': '1' }), {
      Accept: 'application/json',
      'X-Trace': '1',
      Authorization: 'Bearer t'
    });
    assert.deepEqual(bearerHeader('t', { Authorization: 'Bearer old' }), { Authorization: 'Bearer t' });
    assert.deepEqual(bearerHeader(undefined, { Authorization: 'Bearer kept' }), { Authorization: 'Bearer kept' });
  });
});

describe('createTimeout', () => {
  test('默认超时为 30s 常量', () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 30000);
  });

  test('超时后 signal 变为 aborted', async () => {
    const { signal, dispose } = createTimeout(20);
    assert.equal(signal.aborted, false);
    await new Promise<void>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('20ms 超时控制器未 abort signal')), 2000);
      signal.addEventListener('abort', () => {
        clearTimeout(guard);
        resolve();
      });
    });
    assert.equal(signal.aborted, true);
    dispose();
  });

  test('dispose 后不再 abort（定时器已清理）', async () => {
    const { signal, dispose } = createTimeout(30);
    dispose();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(signal.aborted, false);
  });
});

describe('ensureOk', () => {
  test('2xx 不抛错', () => {
    assert.doesNotThrow(() => ensureOk(res(200, 'OK')));
    assert.doesNotThrow(() => ensureOk(res(201, 'Created')));
    assert.doesNotThrow(() => ensureOk(res(204, 'No Content')));
  });

  test('非 2xx 抛 HTTP status: statusText', () => {
    assert.throws(() => ensureOk(res(401, 'Unauthorized')), /^Error: HTTP 401: Unauthorized$/);
    assert.throws(() => ensureOk(res(403, 'Forbidden')), /^Error: HTTP 403: Forbidden$/);
    assert.throws(() => ensureOk(res(500, 'Internal Server Error')), /^Error: HTTP 500: Internal Server Error$/);
    assert.throws(() => ensureOk(res(302, 'Found')), /^Error: HTTP 302: Found$/);
  });
});

describe('ensureOkWithBody', () => {
  test('2xx 不抛错且不读取响应体', async () => {
    const okRes = res(200, 'OK', 'ignored');
    await assert.doesNotReject(() => ensureOkWithBody(okRes));
  });

  test('非 2xx 的错误消息附带响应体', async () => {
    await assert.rejects(
      () => ensureOkWithBody(res(400, 'Bad Request', 'field a is required')),
      /^Error: HTTP 400: Bad Request - field a is required$/
    );
  });

  test('响应体超过 200 字符时截断', async () => {
    const long = 'x'.repeat(500);
    await assert.rejects(
      () => ensureOkWithBody(res(502, 'Bad Gateway', long)),
      (error: Error) => {
        const prefix = 'HTTP 502: Bad Gateway - ';
        assert.equal(error.message.length, prefix.length + 200);
        assert.equal(error.message, prefix + 'x'.repeat(200));
        return true;
      }
    );
  });

  test('响应体读取失败时使用兜底文案', async () => {
    const broken = {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      text: () => Promise.reject(new Error('stream closed'))
    } as unknown as Response;
    await assert.rejects(() => ensureOkWithBody(broken), /^Error: HTTP 503: Service Unavailable - Unable to read error response$/);
  });
});
