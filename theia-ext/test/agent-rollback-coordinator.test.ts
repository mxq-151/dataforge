/**
 * 回滚事务协调器端到端测试（真实检查点 → 恢复文件/VDS → 截断日志/transcript →
 * 重启并 resume → 失败恢复原状态）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent, AgentMessage, AgentSession } from '../src/common/agent/domain.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { RevertCoordinator, type RevertHost } from '../src/node/agent/rollback/revert-coordinator.js';
import { TurnCheckpointTracker } from '../src/node/agent/rollback/turn-checkpoints.js';
import {
  blobsDir,
  readManifest,
  readTurns,
  turnsFilePath,
  updateTurnRecord,
  writeManifest
} from '../src/node/agent/rollback/rollback-store.js';
import { fileStateOnDisk, putBlob } from '../src/node/agent/rollback/workspace-checkpoint.js';
import { RevertError } from '../src/node/agent/rollback/revert-error.js';
import {
  computePendingInbox,
  encodeDshLog,
  parseDshLogFile,
  projectionCachePath,
  removeProjectionCache
} from '../src/node/agent/rollback/dsh-session-log.js';

const HEADER = JSON.stringify({
  type: 'session',
  version: 4,
  id: 'acp-1',
  createdAt: 1,
  cwd: '/tmp/placeholder',
  isSeeded: false,
  delegationDepth: 0
});

function ev(type: string, seq: number, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { type, seq, time: 1_700_000_000_000 + seq, data };
}

function userMessage(id: string, text: string): Record<string, unknown> {
  return { role: 'user', id, content: [{ type: 'text', text }], source: { kind: 'user' } };
}

interface Harness {
  root: string;
  workspace: string;
  home: string;
  logFile: string;
  store: TranscriptStore;
  session: AgentSession;
  events: Array<Record<string, unknown>>;
  pushLog(events: Array<Record<string, unknown>>): void;
  writeProjcache(): string;
  cleanup(): void;
}

function createHarness(): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-rollback-coord-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'dsh-home');
  const logDir = path.join(home, 'sessions', '--workspace--', 'acp-1');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const header = JSON.stringify({ ...JSON.parse(HEADER), cwd: workspace });
  const logFile = path.join(logDir, 'session.v4.jsonl.zstd');

  const store = new TranscriptStore(path.join(root, 'transcript.json'));
  const session: AgentSession = {
    id: 'ses-1',
    engine: 'dsh',
    engineSessionId: 'acp-1',
    title: '测试',
    directory: workspace,
    createdAt: 1,
    updatedAt: 1,
    status: 'idle'
  };
  store.upsertSession(session);
  const events: Array<Record<string, unknown>> = [];
  const writeLog = (): void => {
    fs.writeFileSync(
      logFile,
      encodeDshLog(
        header,
        events.map(event => JSON.stringify(event)),
        'zstd'
      )
    );
  };
  const pushLog = (next: Array<Record<string, unknown>>): void => {
    events.push(...next);
    writeLog();
  };
  writeLog();

  const projFile = projectionCachePath(home, 'acp-1');
  const writeProjcache = (): string => {
    fs.mkdirSync(path.dirname(projFile), { recursive: true });
    fs.writeFileSync(projFile, JSON.stringify({ version: 7 }));
    return projFile;
  };

  return {
    root,
    workspace,
    home,
    logFile,
    store,
    session,
    events,
    pushLog,
    writeProjcache,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

function writeFile(workspace: string, rel: string, content: string): void {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function readMessageIds(store: TranscriptStore, sessionId: string): string[] {
  return store.getMessages(sessionId, { limit: 100 }).map(message => message.id);
}

/**
 * 构建两轮对话：
 * - 第二轮会把 docs/a.md 改成 doc-v3、新建 docs/new.md、修改 sql/a.sql、写入一个 .vds 版本快照。
 * - 当前磁盘状态 = 第二轮结束后的状态。
 */
async function setupTwoTurns(h: Harness): Promise<void> {
  writeFile(h.workspace, 'docs/a.md', 'doc-v1');
  writeFile(h.workspace, 'ddl/keep.sql', 'CREATE TABLE keep (id INT);');
  writeFile(h.workspace, 'sql/hive/a.sql', 'sql-v1');

  const messages: AgentMessage[] = [
    {
      id: 'msg-u1',
      sessionId: h.session.id,
      role: 'user',
      createdAt: 10,
      status: 'completed',
      parts: [{ type: 'text', id: 'p-u1', sessionId: h.session.id, messageId: 'msg-u1', text: '第一问' }]
    },
    {
      id: 'msg-a1',
      sessionId: h.session.id,
      role: 'assistant',
      parentId: 'msg-u1',
      createdAt: 11,
      status: 'completed',
      parts: [{ type: 'text', id: 'p-a1', sessionId: h.session.id, messageId: 'msg-a1', text: '第一答' }]
    },
    {
      id: 'msg-u2',
      sessionId: h.session.id,
      role: 'user',
      createdAt: 12,
      status: 'completed',
      parts: [{ type: 'text', id: 'p-u2', sessionId: h.session.id, messageId: 'msg-u2', text: '第二问' }]
    },
    {
      id: 'msg-a2',
      sessionId: h.session.id,
      role: 'assistant',
      parentId: 'msg-u2',
      createdAt: 13,
      status: 'completed',
      parts: [{ type: 'text', id: 'p-a2', sessionId: h.session.id, messageId: 'msg-a2', text: '第二答' }]
    }
  ];
  for (const message of messages) h.store.appendMessage(message);

  // 会话初始化事件（seq 0..2）
  h.pushLog([
    ev('permission/preset', 0, { preset: 'workspace-write' }),
    ev('sandbox/mode', 1, { mode: 'workspace-write' }),
    ev('approval/policy', 2, { policy: 'ask' })
  ]);

  // 第一轮
  const t1 = new TurnCheckpointTracker({
    workspace: h.workspace,
    dshHome: h.home,
    dataforgeSessionId: h.session.id,
    userMessageId: 'msg-u1',
    turnId: 'turn-1',
    promptText: '第一问'
  });
  await t1.begin('acp-1');
  h.pushLog([
    ev('agent/inbox/spliced', 3, { target: 'next-turn', start: 0, inserted: [userMessage('u1', '第一问')] }),
    ev('turn/start', 4, { turn: 1 }),
    ev('agent/inbox/spliced', 5, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev('step/start', 6, { turn: 1, step: 1 }),
    ev('user/message', 7, userMessage('u1', '第一问')),
    ev('step/end', 8, { turn: 1, step: 1 }),
    ev('turn/end', 9, { turn: 1, reason: { kind: 'completed' } })
  ]);
  writeFile(h.workspace, 'docs/a.md', 'doc-v2');
  await t1.finish();

  // 第二轮
  const t2 = new TurnCheckpointTracker({
    workspace: h.workspace,
    dshHome: h.home,
    dataforgeSessionId: h.session.id,
    userMessageId: 'msg-u2',
    turnId: 'turn-2',
    promptText: '第二问'
  });
  await t2.begin('acp-1');
  h.pushLog([
    ev('session/end-seed', 10, {}),
    ev('agent/inbox/spliced', 11, { target: 'next-turn', start: 0, inserted: [userMessage('u2', '第二问')] }),
    ev('turn/start', 12, { turn: 2 }),
    ev('agent/inbox/spliced', 13, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev('step/start', 14, { turn: 2, step: 1 }),
    ev('user/message', 15, userMessage('u2', '第二问')),
    ev('step/end', 16, { turn: 2, step: 1 }),
    ev('turn/end', 17, { turn: 2, reason: { kind: 'completed' } })
  ]);
  writeFile(h.workspace, 'docs/a.md', 'doc-v3');
  writeFile(h.workspace, 'docs/new.md', 'new-file');
  writeFile(h.workspace, 'sql/hive/a.sql', 'sql-v2');
  writeFile(
    h.workspace,
    '.vds/versions/sql__hive__a.sql/v1.json',
    JSON.stringify({ version: 1, text: 'sql-v2' })
  );
  await t2.finish();
}

interface HostState {
  host: RevertHost;
  calls: string[];
  emitted: AgentEvent[];
  setActive(active: boolean): void;
  setFailResume(fail: boolean): void;
}

function createHost(h: Harness): HostState {
  const calls: string[] = [];
  const emitted: AgentEvent[] = [];
  let active = false;
  let failResume = false;
  const host: RevertHost = {
    store: h.store,
    dshHome: h.home,
    assertNoActiveSessions: () => {
      if (active) {
        throw new RevertError('E_ROLLBACK_ACTIVE_SESSIONS', '当前有会话正在执行，请等待完成或中断后再回滚', 409);
      }
    },
    closeAcpSession: async acpSessionId => {
      calls.push(`close:${acpSessionId}`);
    },
    stopEngine: async () => {
      calls.push('stop');
    },
    startEngine: async () => {
      calls.push('start');
    },
    resumeAcpSession: async (acpSessionId, cwd) => {
      calls.push(`resume:${acpSessionId}:${cwd}`);
      if (failResume) throw new Error('mock resume failure');
    },
    applySessionState: (sessionId, patch, activeAcpSessionId) => {
      calls.push(`session:${activeAcpSessionId ?? ''}`);
      const current = h.store.getSession(sessionId);
      if (!current) return;
      h.store.upsertSession({
        ...current,
        ...(patch.engineSessionId !== undefined ? { engineSessionId: patch.engineSessionId } : {}),
        ...(patch.updatedAt !== undefined ? { updatedAt: patch.updatedAt } : {})
      });
    },
    emit: event => emitted.push(event)
  };
  return {
    host,
    calls,
    emitted,
    setActive: value => {
      active = value;
    },
    setFailResume: value => {
      failResume = value;
    }
  };
}

test('RevertCoordinator：回滚到第二条消息 → 文件/VDS 恢复、日志与 transcript 截断、resume 与事件', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    const projFile = h.writeProjcache();
    const coordinator = new RevertCoordinator(ctx.host);

    // 校验检查点记录：第二轮边界为上一轮 turn/end (seq 9)
    const before = readTurns(h.workspace, h.session.id);
    const t2Record = before.turns.find(turn => turn.userMessageId === 'msg-u2');
    assert.equal(t2Record?.dshTurn, 2);
    assert.equal(t2Record?.startSeq, 12);
    assert.equal(t2Record?.endSeq, 17);
    assert.equal(t2Record?.rollbackThroughSeq, 9);
    assert.equal(t2Record?.checkpointStatus, 'complete');

    const result = await coordinator.revert(h.session.id, 'msg-u2');
    assert.equal(result.ok, true);
    assert.deepEqual(result.mode, { context: true, files: true });
    assert.deepEqual(result.removedMessageIds, ['msg-u2', 'msg-a2']);
    const byPath = new Map(result.restoredFiles.map(item => [item.path, item.action]));
    assert.equal(byPath.get('docs/a.md'), 'restored');
    assert.equal(byPath.get('docs/new.md'), 'deleted');
    assert.equal(byPath.get('sql/hive/a.sql'), 'restored');
    assert.equal(byPath.has('ddl/keep.sql'), false, '未改动文件不进入结果');

    // 文件与 VDS 状态恢复
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v2');
    assert.equal(fs.existsSync(path.join(h.workspace, 'docs/new.md')), false);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql/hive/a.sql'), 'utf8'), 'sql-v1');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'ddl/keep.sql'), 'utf8'), 'CREATE TABLE keep (id INT);');
    assert.equal(
      fs.existsSync(path.join(h.workspace, '.vds/versions/sql__hive__a.sql/v1.json')),
      false,
      '区间内新增的版本快照应被清理'
    );
    assert.equal(
      fs.existsSync(path.join(h.workspace, '.vds/versions/sql__hive__a.sql')),
      false,
      '版本快照清空后应清理空的版本目录'
    );

    // transcript 与 turns.json 截断
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1']);
    const afterTurns = readTurns(h.workspace, h.session.id);
    assert.deepEqual(afterTurns.turns.map(turn => turn.userMessageId), ['msg-u1']);

    // DSH 日志截断到 seq 9，且前缀不残留待消费 inbox 输入
    const log = parseDshLogFile(h.logFile);
    assert.equal(log.events.at(-1)?.seq, 9);
    assert.equal(log.events.at(-1)?.type, 'turn/end');
    assert.deepEqual(computePendingInbox(log.events), { nextTurn: [], nextStep: [] });
    assert.equal(fs.existsSync(projFile), false, '投影缓存必须删除');

    // 调用顺序与事件
    assert.deepEqual(ctx.calls.slice(0, 4), ['close:acp-1', 'stop', 'start', 'resume:acp-1:' + h.workspace]);
    const reverted = ctx.emitted.find(event => event.type === 'session.reverted');
    assert.ok(reverted && reverted.type === 'session.reverted');
    assert.deepEqual(reverted.removedMessageIds, ['msg-u2', 'msg-a2']);
    assert.ok(Array.isArray(reverted.restoredFiles));

    // 锁已释放，journal 标记 completed
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/rollback/lock')), false);
    const opsDir = path.join(h.workspace, '.vds/rollback/operations');
    const ops = fs.readdirSync(opsDir);
    assert.equal(ops.length, 1);
    const journal = JSON.parse(fs.readFileSync(path.join(opsDir, ops[0], 'journal.json'), 'utf8'));
    assert.equal(journal.status, 'completed');
    assert.ok(journal.phases.includes('completed'));
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：回滚到第一条消息 → 恢复到首轮前（含首轮输入入队 splice 被剔除）', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    const coordinator = new RevertCoordinator(ctx.host);
    const result = await coordinator.revert(h.session.id, 'msg-u1');
    assert.equal(result.ok, true);
    assert.deepEqual(result.removedMessageIds, ['msg-u1', 'msg-a1', 'msg-u2', 'msg-a2']);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v1');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql/hive/a.sql'), 'utf8'), 'sql-v1');
    assert.equal(fs.existsSync(path.join(h.workspace, 'docs/new.md')), false);
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/versions/sql__hive__a.sql/v1.json')), false);
    assert.deepEqual(readMessageIds(h.store, h.session.id), []);
    assert.deepEqual(readTurns(h.workspace, h.session.id).turns, []);
    const log = parseDshLogFile(h.logFile);
    assert.deepEqual(
      log.events.map(event => event.type),
      ['permission/preset', 'sandbox/mode', 'approval/policy']
    );
    assert.deepEqual(computePendingInbox(log.events), { nextTurn: [], nextStep: [] });
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：用户在区间后手改的文件冲突跳过，其余文件正常恢复', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    // 用户手改 docs/a.md（agent 改动过的文件）
    writeFile(h.workspace, 'docs/a.md', 'user-manual-edit');
    const coordinator = new RevertCoordinator(ctx.host);
    const result = await coordinator.revert(h.session.id, 'msg-u2');
    assert.equal(result.ok, true);
    const conflict = result.restoredFiles.find(item => item.path === 'docs/a.md');
    assert.equal(conflict?.action, 'conflict-skipped');
    assert.match(conflict?.reason ?? '', /手动修改/);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'user-manual-edit');
    // 其余文件仍按冲突规则恢复
    assert.equal(fs.existsSync(path.join(h.workspace, 'docs/new.md')), false);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql/hive/a.sql'), 'utf8'), 'sql-v1');
    // 对话上下文仍然回滚
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1']);
    const log = parseDshLogFile(h.logFile);
    assert.equal(log.events.at(-1)?.seq, 9);
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：存在活跃会话时拒绝且不做任何修改', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    ctx.setActive(true);
    const beforeLog = fs.readFileSync(h.logFile);
    const coordinator = new RevertCoordinator(ctx.host);
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u2'),
      (error: unknown) =>
        error instanceof RevertError &&
        error.code === 'E_ROLLBACK_ACTIVE_SESSIONS' &&
        error.status === 409
    );
    assert.equal(ctx.calls.length, 0, '被拒绝时不得 close/stop 引擎');
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1', 'msg-u2', 'msg-a2']);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v3');
    assert.deepEqual(fs.readFileSync(h.logFile), beforeLog);
    assert.equal(readTurns(h.workspace, h.session.id).turns.length, 2);
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：resume 失败时按备份恢复文件/索引/日志/transcript 并返回 E_ROLLBACK_FAILED', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    const projFile = h.writeProjcache();
    ctx.setFailResume(true);
    const beforeLog = fs.readFileSync(h.logFile);
    const coordinator = new RevertCoordinator(ctx.host);
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u2'),
      (error: unknown) =>
        error instanceof RevertError &&
        error.code === 'E_ROLLBACK_FAILED' &&
        error.status === 500 &&
        /mock resume failure/.test(error.message)
    );

    // 文件与 VDS 状态恢复到回滚前
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v3');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/new.md'), 'utf8'), 'new-file');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql/hive/a.sql'), 'utf8'), 'sql-v2');
    assert.equal(
      fs.existsSync(path.join(h.workspace, '.vds/versions/sql__hive__a.sql/v1.json')),
      true
    );
    // transcript / turns / DSH 日志 / 投影缓存恢复
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1', 'msg-u2', 'msg-a2']);
    assert.equal(readTurns(h.workspace, h.session.id).turns.length, 2);
    assert.deepEqual(fs.readFileSync(h.logFile), beforeLog);
    assert.equal(fs.existsSync(projFile), true);
    // 未发出 session.reverted
    assert.equal(ctx.emitted.some(event => event.type === 'session.reverted'), false);
    // 锁释放
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/rollback/lock')), false);
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：DSH 会话日志版本不受支持时直接拒绝回滚且不做修改', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    const oldLog = parseDshLogFile(h.logFile);
    // 替换为未知主版本日志（session.v5.jsonl + header.version=5）
    fs.rmSync(h.logFile);
    const v5Header = JSON.stringify({
      ...JSON.parse(oldLog.headerLine),
      version: 5
    });
    fs.writeFileSync(
      path.join(path.dirname(h.logFile), 'session.v5.jsonl'),
      `${v5Header}\n${oldLog.rawEventLines.join('\n')}\n`
    );
    const coordinator = new RevertCoordinator(ctx.host);
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u2'),
      (error: unknown) =>
        error instanceof RevertError &&
        error.code === 'E_ROLLBACK_UNAVAILABLE' &&
        error.status === 409 &&
        /版本不受支持/.test(error.message)
    );
    assert.equal(ctx.calls.length, 0);
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1', 'msg-u2', 'msg-a2']);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v3');
    assert.equal(readTurns(h.workspace, h.session.id).turns.length, 2);
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：检查点降级时仅回滚上下文并告警；partId/旧消息/非法参数被拒绝', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    updateTurnRecord(h.workspace, h.session.id, 'turn-2', {
      checkpointStatus: 'degraded',
      degradedReason: 'index snapshot failed',
      checkpointId: undefined
    });
    const coordinator = new RevertCoordinator(ctx.host);
    const result = await coordinator.revert(h.session.id, 'msg-u2');
    assert.equal(result.ok, true);
    assert.deepEqual(result.mode, { context: true, files: false });
    assert.ok(result.warnings?.some(warning => /跳过文件回滚/.test(warning)));
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs/a.md'), 'utf8'), 'doc-v3');
    assert.equal(fs.existsSync(path.join(h.workspace, 'docs/new.md')), true);
    assert.deepEqual(readMessageIds(h.store, h.session.id), ['msg-u1', 'msg-a1']);
    assert.equal(parseDshLogFile(h.logFile).events.at(-1)?.seq, 9);

    // partId 与非法开关在修改前被拒绝
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u1', 'part-1'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_UNAVAILABLE'
    );
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u1', { restoreContext: false, restoreFiles: false }),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_UNAVAILABLE'
    );
    // 已回滚的消息不在 transcript：返回消息不存在
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-u2'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_MESSAGE_NOT_FOUND'
    );
    // 消息必须是 user
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-a1'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_TARGET_NOT_USER'
    );
    // 消息不存在
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-missing'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_MESSAGE_NOT_FOUND'
    );
    // 旧消息（无轮次记录，功能启用前）返回 E_ROLLBACK_UNAVAILABLE
    h.store.appendMessage({
      id: 'msg-legacy',
      sessionId: h.session.id,
      role: 'user',
      createdAt: 99,
      status: 'completed',
      parts: [
        {
          type: 'text',
          id: 'p-legacy',
          sessionId: h.session.id,
          messageId: 'msg-legacy',
          text: '旧消息'
        }
      ]
    });
    await assert.rejects(
      () => coordinator.revert(h.session.id, 'msg-legacy'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_UNAVAILABLE'
    );
    // 会话不存在
    await assert.rejects(
      () => coordinator.revert('ses-missing', 'msg-u1'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_SESSION_NOT_FOUND'
    );
    void turnsFilePath;
    void removeProjectionCache;
  } finally {
    h.cleanup();
  }
});

test('RevertCoordinator：旧检查点 manifest 含 .vds/design-docs/* 键且目录已缺失 → 容忍跳过，md 与版本快照正常恢复', async () => {
  const h = createHarness();
  const ctx = createHost(h);
  try {
    await setupTwoTurns(h);
    // 模拟旧版本检查点：第二轮 manifest 同时记录了设计文档 md 与已废弃的 `.vds/design-docs/*` JSON
    const t2CheckpointId = readTurns(h.workspace, h.session.id).turns.find(
      turn => turn.userMessageId === 'msg-u2'
    )?.checkpointId;
    assert.ok(t2CheckpointId);
    const t2Manifest = readManifest(h.workspace, h.session.id, t2CheckpointId);
    assert.ok(t2Manifest?.post);

    const MD_PATH = 'docs/dom/dom_数仓设计.md';
    writeFile(h.workspace, MD_PATH, '# 设计 v1\n');
    const mdPre = fileStateOnDisk(h.workspace, MD_PATH);
    writeFile(h.workspace, MD_PATH, '# 设计 v2\n');
    const mdPost = fileStateOnDisk(h.workspace, MD_PATH);
    assert.equal(mdPre.kind, 'file');
    assert.equal(mdPost.kind, 'file');
    if (mdPre.kind !== 'file' || mdPost.kind !== 'file') return;
    putBlob(blobsDir(h.workspace), Buffer.from('# 设计 v1\n', 'utf8'));

    const VERSION_PATH = '.vds/versions/docs__dom__dom_数仓设计.md/v1.json';
    const versionV1Text = '{"version":1,"text":"design-v1"}';
    const versionV2Text = '{"version":1,"text":"design-v2"}';
    writeFile(h.workspace, VERSION_PATH, versionV1Text);
    const versionPre = fileStateOnDisk(h.workspace, VERSION_PATH);
    putBlob(blobsDir(h.workspace), Buffer.from(versionV1Text, 'utf8'));
    writeFile(h.workspace, VERSION_PATH, versionV2Text);
    const versionPost = fileStateOnDisk(h.workspace, VERSION_PATH);
    assert.equal(versionPre.kind, 'file');
    assert.equal(versionPost.kind, 'file');
    if (versionPre.kind !== 'file' || versionPost.kind !== 'file') return;

    t2Manifest.files[MD_PATH] = mdPre.state;
    t2Manifest.post.files[MD_PATH] = mdPost.state;
    t2Manifest.post.agentChangedPaths.push(MD_PATH);
    t2Manifest.vds.files[VERSION_PATH] = versionPre.state;
    t2Manifest.post.vdsFiles[VERSION_PATH] = versionPost.state;
    const fakeState = (hex: string) => ({ sha256: hex.repeat(64), size: 10, mode: 0o644 });
    t2Manifest.vds.files['.vds/design-docs/dom.json'] = fakeState('1');
    t2Manifest.vds.files['.vds/design-docs/dom.issues.json'] = fakeState('2');
    t2Manifest.post.vdsFiles['.vds/design-docs/dom.json'] = fakeState('3');
    t2Manifest.post.vdsFiles['.vds/design-docs/dom.issues.json'] = fakeState('4');
    writeManifest(h.workspace, h.session.id, t2Manifest);
    // 迁移后工作区已不存在 `.vds/design-docs`
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/design-docs')), false);

    const coordinator = new RevertCoordinator(ctx.host);
    const result = await coordinator.revert(h.session.id, 'msg-u2');
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(path.join(h.workspace, MD_PATH), 'utf8'), '# 设计 v1\n');
    assert.equal(
      fs.readFileSync(path.join(h.workspace, VERSION_PATH), 'utf8'),
      versionV1Text,
      '设计文档的 .vds/versions 快照仍按检查点恢复'
    );
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/design-docs')), false, '不得重建旧设计文档模型 JSON');
    assert.equal(
      fs.existsSync(path.join(h.workspace, '.vds/versions/sql__hive__a.sql/v1.json')),
      false,
      '区间内新增的版本快照仍按检查点清理'
    );
  } finally {
    h.cleanup();
  }
});
