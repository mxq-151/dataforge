/**
 * session.ts（后端地址 / 鉴权 token / 端口探测）单测。
 *
 * localStorage、window、fetch 全部使用最小桩；测试结束恢复全局。
 * 覆盖：默认 host、host 读写与持久化、HTTPS 告警、token 读写与清除、
 * 存储异常兜底、探测成功（401/403/200 视为可达）、探测失败（404 / 网络错误）。
 */
import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const HOST_KEY = 'dataforge_api_host';
const TOKEN_KEY = 'auth_token';
const PROBE_PATH = '/api/system/auth/info';

type SessionModule = typeof import('../src/browser/dataforge/session');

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

describe('session 配置', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalInfo = console.info;
  const originalError = console.error;
  const originalWarn = console.warn;

  let session: SessionModule;
  let fetchStatus: number | null = 401;
  let fetchError: Error | null = null;
  const fetchedUrls: string[] = [];

  before(async () => {
    storage.clear();
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      location: { search: '' }
    };
    globalThis.fetch = (async (input: unknown) => {
      fetchedUrls.push(String(input));
      if (fetchError) throw fetchError;
      return new Response(null, {
        status: fetchStatus ?? 200,
        statusText: fetchStatus === 401 ? 'Unauthorized' : 'OK'
      });
    }) as typeof fetch;

    session = await import('../src/browser/dataforge/session');
  });

  after(() => {
    globalThis.fetch = originalFetch;
    (globalThis as Record<string, unknown>).window = originalWindow;
    console.info = originalInfo;
    console.error = originalError;
    console.warn = originalWarn;
  });

  const silence = (): void => {
    console.info = () => undefined;
    console.error = () => undefined;
    console.warn = () => undefined;
  };

  /** 固定当前 host 与已存储 host，保证探测候选顺序确定 */
  const useHost = (host: string): void => {
    silence();
    session.setApiHost(host);
    storage.set(HOST_KEY, host);
  };

  test('localStorage 无值时 getApiHost 使用默认 8082，探测结果初始为 null', () => {
    assert.equal(session.getApiHost(), 'http://localhost:8082');
    assert.equal(session.getApiHostDetection(), null);
  });

  test('setApiHost 同时更新内存与 localStorage', () => {
    silence();
    session.setApiHost('http://localhost:9595');
    assert.equal(session.getApiHost(), 'http://localhost:9595');
    assert.equal(storage.get(HOST_KEY), 'http://localhost:9595');
  });

  test('非 localhost 的 HTTP 地址给出 HTTPS 安全告警，HTTPS 不告警', () => {
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    session.setApiHost('http://example.com:8082');
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), /\[security\]/);
    assert.match(String(warnings[0][0]), /https/i);

    session.setApiHost('https://example.com');
    assert.equal(warnings.length, 1);

    session.setApiHost('http://127.0.0.1:8082');
    assert.equal(warnings.length, 1, 'localhost/127.0.0.1 免告警');
  });

  test('setAuthToken / getAuthToken 往返读写；null 时清除', async () => {
    await session.setAuthToken('token-1');
    assert.equal(storage.get(TOKEN_KEY), 'token-1');
    assert.equal(await session.getAuthToken(), 'token-1');

    await session.setAuthToken(null);
    assert.equal(storage.has(TOKEN_KEY), false);
    assert.equal(await session.getAuthToken(), null);
  });

  test('localStorage 读抛错时 token 兜底 null，写抛错时不抛异常', async () => {
    const broken = {
      ...localStorageStub,
      getItem: () => {
        throw new Error('storage disabled');
      },
      setItem: () => {
        throw new Error('storage disabled');
      },
      removeItem: () => {
        throw new Error('storage disabled');
      }
    };
    (globalThis as Record<string, unknown>).window = {
      ...(globalThis as unknown as { window: Record<string, unknown> }).window,
      localStorage: broken
    };
    try {
      assert.equal(await session.getAuthToken(), null);
      await assert.doesNotReject(() => session.setAuthToken('x'));
      await assert.doesNotReject(() => session.setAuthToken(null));
    } finally {
      (globalThis as Record<string, unknown>).window = {
        ...(globalThis as unknown as { window: Record<string, unknown> }).window,
        localStorage: localStorageStub
      };
    }
  });

  test('探测：401 视为可达并写入 host', async () => {
    useHost('http://localhost:9393');
    fetchStatus = 401;
    fetchError = null;
    fetchedUrls.length = 0;

    const detection = await session.detectApiHost(true);
    assert.equal(detection.host, 'http://localhost:9393');
    assert.equal(detection.probes.length, 1);
    assert.equal(detection.probes[0].status, 401);
    assert.equal(detection.probes[0].reachable, true);
    assert.equal(detection.probes[0].error, undefined);
    assert.equal(fetchedUrls[0], `http://localhost:9393${PROBE_PATH}`);
    assert.equal(session.getApiHost(), 'http://localhost:9393');
    assert.equal(storage.get(HOST_KEY), 'http://localhost:9393');
    assert.equal(session.getApiHostDetection(), detection);
  });

  test('探测：200 也视为可达', async () => {
    useHost('http://localhost:9393');
    fetchStatus = 200;
    fetchError = null;
    const detection = await session.detectApiHost(true);
    assert.equal(detection.host, 'http://localhost:9393');
    assert.equal(detection.probes[0].reachable, true);
    assert.equal(detection.probes[0].status, 200);
  });

  test('探测：404 判为「不是 dataforge-server」，全部失败时 host 为 null', async () => {
    useHost('http://localhost:9393');
    fetchStatus = 404;
    fetchError = null;
    const hostBefore = session.getApiHost();

    const detection = await session.detectApiHost(true);
    assert.equal(detection.host, null);
    assert.equal(detection.probes.length, 3);
    assert.deepEqual(
      detection.probes.map(probe => probe.host),
      ['http://localhost:9393', 'http://localhost:8082', 'http://localhost:8083']
    );
    for (const probe of detection.probes) {
      assert.equal(probe.reachable, false);
      assert.equal(probe.status, 404);
      assert.match(probe.error!, /HTTP 404/);
    }
    assert.equal(session.getApiHost(), hostBefore, '探测失败不应改动当前 host');
  });

  test('探测：网络错误判为不可达并保留错误信息', async () => {
    useHost('http://localhost:9393');
    fetchStatus = null;
    fetchError = new TypeError('fetch failed');

    const detection = await session.detectApiHost(true);
    assert.equal(detection.host, null);
    assert.equal(detection.probes.length, 3);
    for (const probe of detection.probes) {
      assert.equal(probe.reachable, false);
      assert.equal(probe.status, undefined);
      assert.equal(probe.error, 'fetch failed');
    }
  });

  test('ensureApiHostDetected 返回当前 host 字符串', async () => {
    useHost('http://localhost:9393');
    fetchStatus = 401;
    fetchError = null;
    const host = await session.ensureApiHostDetected();
    assert.equal(host, 'http://localhost:9393');
  });
});
