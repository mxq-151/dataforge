/**
 * config.ts 存储收口单测：旧键一次性迁移 + 明文凭据清理。
 *
 * localStorage / window 使用最小桩（与 session.test.ts、api-request.test.ts 一致）。
 * 覆盖：
 * - `dataforge_opencode_config.backendHost` → `dataforge_api_host`，并从旧位置删除；
 * - 已显式配置过 `dataforge_api_host` 时不被旧值覆盖，但旧字段仍必须删除；
 * - `dataforge_config.marquezApiUrl` → `dataforge_opencode_config.marquezApiUrl`，旧键删除；
 * - 新配置已有 marquezApiUrl 时以新值为准；
 * - 旧版明文密码键无条件删除；
 * - 幂等：重复调用不再改动任何键。
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

const AGENT_KEY = 'dataforge_opencode_config';
const LEGACY_CONFIG_KEY = 'dataforge_config';
const HOST_KEY = 'dataforge_api_host';
const LEGACY_CREDENTIALS_KEY = 'dataforge-remembered-credentials';

type ConfigModule = typeof import('../src/browser/dataforge/config');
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

const readJson = (key: string): Record<string, unknown> | null => {
  const raw = storage.get(key);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
};

const writeJson = (key: string, value: unknown): void => {
  storage.set(key, JSON.stringify(value));
};

describe('config 存储收口与迁移', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window;
  const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;

  let config: ConfigModule;
  let session: SessionModule;
  const events: string[] = [];

  before(async () => {
    (globalThis as Record<string, unknown>).window = {
      localStorage: localStorageStub,
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      location: { search: '' },
      dispatchEvent: (event: { type: string }) => {
        events.push(event.type);
        return true;
      }
    };
    // config.ts 用的是全局 localStorage（浏览器语义），session.ts 走 window.localStorage，两个都要桩
    (globalThis as Record<string, unknown>).localStorage = localStorageStub;
    config = await import('../src/browser/dataforge/config');
    session = await import('../src/browser/dataforge/session');
  });

  after(() => {
    (globalThis as Record<string, unknown>).window = originalWindow;
    (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
  });

  beforeEach(() => {
    storage.clear();
    events.length = 0;
  });

  test('旧 backendHost 迁到 dataforge_api_host，并从 OpenCode 配置里删除', () => {
    writeJson(AGENT_KEY, { backendHost: 'http://10.0.0.9:8082', model: 'm1' });

    config.migrateLegacyStorage();

    assert.equal(storage.get(HOST_KEY), 'http://10.0.0.9:8082');
    assert.equal(session.getApiHost(), 'http://10.0.0.9:8082', '内存中的当前地址也要跟着换');
    const stored = readJson(AGENT_KEY);
    assert.equal(stored && 'backendHost' in stored, false, '旧字段必须删除，否则又成第二个真源');
    assert.equal(stored?.model, 'm1', '其它配置不能丢');
  });

  test('已显式配置过 dataforge_api_host 时不被旧值覆盖，但旧字段照样删除', () => {
    storage.set(HOST_KEY, 'http://localhost:8082');
    writeJson(AGENT_KEY, { backendHost: 'http://old-host:8082' });

    config.migrateLegacyStorage();

    assert.equal(storage.get(HOST_KEY), 'http://localhost:8082');
    assert.equal(readJson(AGENT_KEY)?.backendHost, undefined);
  });

  test('没有旧 backendHost 时不凭空写入地址', () => {
    writeJson(AGENT_KEY, { model: 'm1' });

    config.migrateLegacyStorage();

    assert.equal(storage.has(HOST_KEY), false);
  });

  test('dataforge_config.marquezApiUrl 并入 OpenCode 配置并删除旧键', () => {
    writeJson(LEGACY_CONFIG_KEY, { marquezApiUrl: 'http://localhost:5000' });
    writeJson(AGENT_KEY, { model: 'm1' });

    config.migrateLegacyStorage();

    assert.equal(readJson(AGENT_KEY)?.marquezApiUrl, 'http://localhost:5000');
    assert.equal(storage.has(LEGACY_CONFIG_KEY), false, '旧键读一次就删');
    assert.equal(config.readAgentSettings().marquezApiUrl, 'http://localhost:5000');
  });

  test('新配置已有 marquezApiUrl 时以新值为准，旧键仍删除', () => {
    writeJson(LEGACY_CONFIG_KEY, { marquezApiUrl: 'http://legacy:5000' });
    writeJson(AGENT_KEY, { marquezApiUrl: 'http://current:5000' });

    config.migrateLegacyStorage();

    assert.equal(readJson(AGENT_KEY)?.marquezApiUrl, 'http://current:5000');
    assert.equal(storage.has(LEGACY_CONFIG_KEY), false);
  });

  test('旧版明文密码键被无条件清除（不依赖登录页挂载）', () => {
    storage.set(LEGACY_CREDENTIALS_KEY, '{"username":"u","password":"plain-text"}');

    config.migrateLegacyStorage();

    assert.equal(storage.has(LEGACY_CREDENTIALS_KEY), false);
  });

  test('幂等：重复调用不改动已迁移的存储，且不再触发配置变更事件', () => {
    writeJson(LEGACY_CONFIG_KEY, { marquezApiUrl: 'http://localhost:5000' });
    writeJson(AGENT_KEY, { backendHost: 'http://10.0.0.9:8082' });

    config.migrateLegacyStorage();
    const snapshot = new Map(storage);
    events.length = 0;

    config.migrateLegacyStorage();

    assert.deepEqual(new Map(storage), snapshot);
    assert.deepEqual(events, []);
  });

  test('writeAgentSettings 广播配置变更事件（调度等模块据此刷新）', () => {
    config.writeAgentSettings({ marquezApiUrl: 'http://localhost:5000' });

    assert.deepEqual(events, [config.CONFIG_CHANGED_EVENT]);
    assert.equal(readJson(AGENT_KEY)?.marquezApiUrl, 'http://localhost:5000');
  });
});
