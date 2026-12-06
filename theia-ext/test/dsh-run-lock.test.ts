import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DshAdapter } from '../src/node/agent/adapters/dsh.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import type { DshRunRuntime, DshRunLock } from '../src/node/agent/dsh-run-runtime.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';

function memoryRuntime(locked: boolean): DshRunRuntime {
  const lock: DshRunLock = {
    dataforgeSessionId: 's1', turnId: 'old', engine: 'dsh', ownerId: 'old-owner',
    startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
    writeOccurred: false, childCount: 0
  };
  return {
    acquireRunLock: () => locked
      ? { acquired: false, current: lock }
      : { acquired: true, current: null },
    renewRunLock: () => true,
    updateRunLockActivity: () => lock,
    releaseRunLock: () => undefined,
    getRunLock: () => locked ? lock : null,
    getSessionMark: () => null,
    markSessionWrite: () => undefined,
    getRootBinding: () => null,
    rebindRootSession: () => undefined,
    getOutcome: () => null,
    listRecoveryBlocks: () => [],
    acknowledgeRecoveryTarget: () => 0
  };
}

const config: EngineRuntimeConfig = {
  engine: 'dsh',
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  permissionMode: 'auto'
};

test('DshAdapter docs run lock conflict is explicit and non-replayable', async () => {
  const store = new TranscriptStore();
  store.upsertSession({
    id: 's1', engine: 'dsh', title: 'docs', directory: '/tmp',
    createdAt: Date.now(), updatedAt: Date.now(), status: 'idle'
  });
  const adapter = new DshAdapter({ store, runRuntime: memoryRuntime(true) });
  (adapter as unknown as { config: EngineRuntimeConfig }).config = config;
  // requireClient 先于锁检查；用伪 client/started 走到锁逻辑，不启动子进程。
  (adapter as unknown as { started: boolean }).started = true;
  (adapter as unknown as { client: object }).client = {};
  await assert.rejects(
    () => adapter.prompt('s1', { text: '继续', agent: 'docs-agent' }),
    (error: Error & { code?: string }) => error.code === 'E_RUN_LOCKED'
  );
  assert.equal(store.getMessages('s1').length, 0, '锁冲突不得创建用户/assistant 消息');
});
