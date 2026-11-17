/**
 * OpenCode 会话历史本地存储（hooks/opencode/sessionHistoryStore）单测。
 *
 * localStorage 使用最小桩；覆盖 key 构建（host / 用户 / 模型 / 项目 / 工作目录）、
 * 读写与损坏数据兜底、墓碑（删除标记）与 upsert / remove 后的列表与墓碑状态。
 */
import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';

type StoreModule = typeof import('../src/browser/dataforge/hooks/opencode/sessionHistoryStore');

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

describe('sessionHistoryStore', () => {
  const originalLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  const originalWindow = (globalThis as Record<string, unknown>).window;

  let store: StoreModule;

  before(async () => {
    storage.clear();
    (globalThis as Record<string, unknown>).localStorage = localStorageStub;
    (globalThis as Record<string, unknown>).window = { localStorage: localStorageStub, location: { search: '' } };
    store = await import('../src/browser/dataforge/hooks/opencode/sessionHistoryStore');
  });

  after(() => {
    (globalThis as Record<string, unknown>).localStorage = originalLocalStorage;
    (globalThis as Record<string, unknown>).window = originalWindow;
  });

  test('buildSessionHistoryKey：显式维度拼成 host/user/model/project', () => {
    assert.equal(
      store.buildSessionHistoryKey({
        host: 'http://api',
        username: 'alice',
        modelId: 'deepseek-flash',
        projectId: 'proj-1'
      }),
      'http://api/alice/deepseek-flash/proj-1'
    );
  });

  test('buildSessionHistoryKey：缺省值回退 unknown-user / unknown-model 与默认 host', () => {
    assert.equal(store.buildSessionHistoryKey({ host: 'http://api' }), 'http://api/unknown-user/unknown-model/');
    assert.equal(store.buildSessionHistoryKey({ host: 'http://api', projectId: 'p' }), 'http://api/unknown-user/unknown-model/p');
    assert.equal(store.buildSessionHistoryKey({}), 'http://localhost:8082/unknown-user/unknown-model/');
  });

  test('buildSessionHistoryKey：directory 去尾部斜杠后追加，空目录不追加', () => {
    const base = { host: 'http://api', username: 'u', modelId: 'm', projectId: 'p' };
    assert.equal(store.buildSessionHistoryKey({ ...base, directory: '/ws/demo/' }), 'http://api/u/m/p//ws/demo');
    assert.equal(store.buildSessionHistoryKey({ ...base, directory: '/' }), 'http://api/u/m/p');
    assert.equal(store.buildSessionHistoryKey({ ...base, directory: '   ' }), 'http://api/u/m/p');
    assert.equal(store.buildSessionHistoryKey({ ...base, directory: null }), 'http://api/u/m/p');
  });

  test('loadSessionHistory：无数据 / 损坏 JSON / 非数组都返回空数组', () => {
    storage.clear();
    assert.deepEqual(store.loadSessionHistory('k1'), []);

    storage.set('k1', 'not-json');
    assert.deepEqual(store.loadSessionHistory('k1'), []);

    storage.set('k1', JSON.stringify({ sessionId: 'x' }));
    assert.deepEqual(store.loadSessionHistory('k1'), []);

    storage.set('k1', JSON.stringify([{ title: '无 id' }, null, 5]));
    assert.deepEqual(store.loadSessionHistory('k1'), []);
  });

  test('loadSessionHistory：按 updatedAt 降序，缺失 updatedAt 视为 0', () => {
    storage.set(
      'k2',
      JSON.stringify([
        { sessionId: 'a', title: 'A', createdAt: 1, updatedAt: 10 },
        { sessionId: 'b', title: 'B', createdAt: 2, updatedAt: 30 },
        { sessionId: 'c', title: 'C', createdAt: 3 }
      ])
    );
    assert.deepEqual(
      store.loadSessionHistory('k2').map(entry => entry.sessionId),
      ['b', 'a', 'c']
    );
  });

  test('saveSessionHistory 全量写入，读取结果与写入一致', () => {
    const list = [{ sessionId: 's1', title: '会话一', createdAt: 1, updatedAt: 2 }];
    store.saveSessionHistory('k3', list);
    assert.equal(storage.get('k3'), JSON.stringify(list));
    assert.deepEqual(store.loadSessionHistory('k3'), list);
  });

  test('localStorage 写抛错时 saveSessionHistory 不抛异常', () => {
    const broken = {
      ...localStorageStub,
      setItem: () => {
        throw new Error('quota exceeded');
      }
    };
    (globalThis as Record<string, unknown>).localStorage = broken;
    try {
      assert.doesNotThrow(() => store.saveSessionHistory('k4', []));
    } finally {
      (globalThis as Record<string, unknown>).localStorage = localStorageStub;
    }
  });

  test('墓碑：mark 幂等、clear 移除、空 id 不写入', () => {
    storage.clear();
    store.markSessionDeleted('k5', 's1');
    store.markSessionDeleted('k5', 's1');
    store.markSessionDeleted('k5', 's2');
    assert.equal(storage.get('k5::deleted'), JSON.stringify(['s1', 's2']));
    assert.deepEqual(Array.from(store.loadDeletedSessionIds('k5')), ['s1', 's2']);

    store.clearSessionDeleted('k5', 's1');
    assert.deepEqual(Array.from(store.loadDeletedSessionIds('k5')), ['s2']);

    store.markSessionDeleted('k5', '');
    assert.equal(storage.get('k5::deleted'), JSON.stringify(['s2']));
  });

  test('墓碑：损坏 JSON / 非字符串项被忽略', () => {
    storage.set('k6::deleted', 'oops');
    assert.equal(store.loadDeletedSessionIds('k6').size, 0);

    storage.set('k6::deleted', JSON.stringify(['a', '', 1, null, 'b']));
    assert.deepEqual(Array.from(store.loadDeletedSessionIds('k6')), ['a', 'b']);
  });

  test('upsertSessionHistory：新增 / 同 id 覆写 / 按更新时间降序 / 落盘', () => {
    storage.clear();
    store.upsertSessionHistory('k7', { sessionId: 'a', title: 'A', createdAt: 1, updatedAt: 5 });
    const next = store.upsertSessionHistory('k7', { sessionId: 'a', title: 'A2', createdAt: 1, updatedAt: 9 });
    assert.equal(next.length, 1);
    assert.equal(next[0].title, 'A2');

    const withSecond = store.upsertSessionHistory('k7', { sessionId: 'b', title: 'B', createdAt: 2, updatedAt: 7 });
    assert.deepEqual(
      withSecond.map(entry => entry.sessionId),
      ['a', 'b']
    );
    assert.deepEqual(store.loadSessionHistory('k7'), withSecond);
  });

  test('upsertSessionHistory：重新写入时撤销墓碑', () => {
    storage.clear();
    store.markSessionDeleted('k8', 's1');
    store.upsertSessionHistory('k8', { sessionId: 's1', title: 'T', createdAt: 1, updatedAt: 2 });
    assert.equal(store.loadDeletedSessionIds('k8').has('s1'), false);
  });

  test('removeSessionHistoryEntry：移除条目并立墓碑，返回剩余列表', () => {
    storage.clear();
    store.saveSessionHistory('k9', [
      { sessionId: 'a', title: 'A', createdAt: 1, updatedAt: 2 },
      { sessionId: 'b', title: 'B', createdAt: 3, updatedAt: 4 }
    ]);
    const remaining = store.removeSessionHistoryEntry('k9', 'a');
    assert.deepEqual(
      remaining.map(entry => entry.sessionId),
      ['b']
    );
    assert.deepEqual(
      store.loadSessionHistory('k9').map(entry => entry.sessionId),
      ['b']
    );
    assert.equal(store.loadDeletedSessionIds('k9').has('a'), true);
  });

  test('removeSessionHistoryEntry：删除不存在的会话仍记录墓碑（防止回填复活）', () => {
    storage.clear();
    const remaining = store.removeSessionHistoryEntry('k10', 'ghost');
    assert.deepEqual(remaining, []);
    assert.equal(store.loadDeletedSessionIds('k10').has('ghost'), true);
  });
});
