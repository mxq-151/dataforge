/**
 * DshAdapter 回滚集成测试（mock ACP 模拟 v4 会话日志、文件改动、resume 与并发会话）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent, AgentMessage } from '../src/common/agent/domain.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';
import { DshAdapter } from '../src/node/agent/adapters/dsh.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { DATAFORGE_DSH_PLUGIN_IDS } from '../src/node/agent/engines/dsh-spec.js';
import { readTurns } from '../src/node/agent/rollback/rollback-store.js';
import { computePendingInbox, parseDshLogFile } from '../src/node/agent/rollback/dsh-session-log.js';
import { RevertError } from '../src/node/agent/rollback/revert-error.js';

const MOCK_ACP = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => process.exit(0));
const LIFE = process.env.MOCK_LIFECYCLE_LOG;
const life = line => { if (LIFE) fs.appendFileSync(LIFE, line + '\n'); };
life('start');
const home = process.env.DSH_HOME;
const touchDir = process.env.MOCK_TOUCH_DIR || '';
let seq = 0;
let pendingPrompt = null;
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function sessionDir(id) { return path.join(home, 'sessions', '--mock--', id); }
function logFile(id) { return path.join(sessionDir(id), 'session.v4.jsonl'); }
function writeLog(id, header, events) {
  fs.mkdirSync(sessionDir(id), { recursive: true });
  fs.writeFileSync(logFile(id), header + '\n' + events.map(e => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
}
function readLog(id) {
  const raw = fs.readFileSync(logFile(id), 'utf8').split('\n').filter(Boolean);
  return { header: raw[0], events: raw.slice(1).map(line => JSON.parse(line)) };
}
function handlePrompt(id, sessionId, text) {
  const { header, events } = readLog(sessionId);
  const lastSeq = events.length ? events[events.length - 1].seq : -1;
  let lastTurn = 0;
  for (const e of events) {
    if (e.type === 'turn/start' && e.data && typeof e.data.turn === 'number') lastTurn = Math.max(lastTurn, e.data.turn);
  }
  const turn = lastTurn + 1;
  const base = lastSeq + 1;
  const now = Date.now();
  const userMsg = { role: 'user', id: 'u-' + turn, content: [{ type: 'text', text }], source: { kind: 'user' } };
  events.push(
    { type: 'agent/inbox/spliced', seq: base, time: now, data: { target: 'next-turn', start: 0, inserted: [userMsg] } },
    { type: 'turn/start', seq: base + 1, time: now, data: { turn } },
    { type: 'agent/inbox/spliced', seq: base + 2, time: now, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'step/start', seq: base + 3, time: now, data: { turn, step: 1 } },
    { type: 'user/message', seq: base + 4, time: now, data: userMsg },
    { type: 'step/end', seq: base + 5, time: now, data: { turn, step: 1 } },
    { type: 'turn/end', seq: base + 6, time: now, data: { turn, reason: { kind: 'completed' } } }
  );
  writeLog(sessionId, header, events);
  if (touchDir) {
    const docsA = path.join(touchDir, 'docs', 'a.md');
    if (text === '第一问') fs.writeFileSync(docsA, 'v2');
    if (text === '第二问') {
      fs.writeFileSync(docsA, 'v3');
      fs.writeFileSync(path.join(touchDir, 'docs', 'new.md'), 'new');
      fs.writeFileSync(path.join(touchDir, 'sql', 'a.sql'), 's2');
    }
  }
  const upd = u => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
  upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok:' + text } });
  setTimeout(() => reply(id, { stopReason: 'end_turn' }), 5);
}
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === 'initialize') return reply(id, { serverInfo: { name: 'mock-acp', version: '1' } });
  if (msg.method === 'session/new') {
    const acpId = 'acp-' + process.pid + '-' + (++seq);
    const cwd = msg.params.cwd || '/tmp';
    const header = JSON.stringify({ type: 'session', version: 4, id: acpId, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 });
    const now = Date.now();
    writeLog(acpId, header, [
      { type: 'permission/preset', seq: 0, time: now, data: { preset: 'workspace-write' } },
      { type: 'sandbox/mode', seq: 1, time: now, data: { mode: 'workspace-write' } },
      { type: 'approval/policy', seq: 2, time: now, data: { policy: 'ask' } }
    ]);
    return reply(id, { sessionId: acpId, configOptions: [] });
  }
  if (msg.method === 'session/resume') {
    life('resume:' + msg.params.sessionId);
    if (process.env.MOCK_FAIL_RESUME) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown ACP session' } });
      return;
    }
    if (!fs.existsSync(logFile(msg.params.sessionId))) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown ACP session' } });
      return;
    }
    return reply(id, {});
  }
  if (msg.method === 'session/close') {
    life('close:' + msg.params.sessionId);
    return reply(id, {});
  }
  if (msg.method === 'session/set_config_option') return reply(id, { configOptions: [] });
  if (msg.method === 'session/cancel') {
    if (pendingPrompt) {
      const pending = pendingPrompt;
      pendingPrompt = null;
      reply(pending.id, { stopReason: 'cancelled' });
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const text = String((msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || '');
    if (text.includes('[hang]')) {
      pendingPrompt = { id, sessionId };
      life('prompt-hang:' + sessionId);
      return;
    }
    life('prompt:' + sessionId);
    handlePrompt(id, sessionId, text);
    return;
  }
  if (id !== undefined) reply(id, {});
});
`;

interface AdapterHarness {
  root: string;
  workspace: string;
  home: string;
  lifeLog: string;
  store: TranscriptStore;
  adapter: DshAdapter;
  events: AgentEvent[];
  cleanup(): Promise<void>;
}

async function startAdapter(
  options: { failResume?: boolean; hang?: boolean } = {}
): Promise<AdapterHarness> {
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const emptyResources = fs.mkdtempSync(path.join(os.tmpdir(), 'df-revert-resources-'));
  for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
    const dir = path.join(emptyResources, 'dsh-plugins', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const apply = () => {};\n');
  }
  process.env.DATAFORGE_RESOURCES_DIR = emptyResources;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-dsh-revert-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const lifeLog = path.join(root, 'lifecycle.log');
  fs.mkdirSync(path.join(workspace, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'sql'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'docs', 'a.md'), 'v1');
  fs.writeFileSync(path.join(workspace, 'sql', 'a.sql'), 's1');
  fs.mkdirSync(home, { recursive: true });

  const script = path.join(root, 'mock-acp.cjs');
  fs.writeFileSync(script, MOCK_ACP);
  const wrapper = path.join(root, 'dsh-mock.sh');
  const envPairs: Array<[string, string]> = [
    ['MOCK_LIFECYCLE_LOG', lifeLog],
    ['MOCK_TOUCH_DIR', workspace],
    ...(options.failResume ? ([['MOCK_FAIL_RESUME', '1']] as Array<[string, string]>) : [])
  ];
  const envPrefix = envPairs.map(([k, v]) => `${k}="${v}"`).join(' ');
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\n${envPrefix ? `${envPrefix} ` : ''}exec "${process.execPath}" "${script}" "$@"\n`
  );
  fs.chmodSync(wrapper, 0o755);

  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  const events: AgentEvent[] = [];
  adapter.subscribe(event => events.push(event));
  const config: EngineRuntimeConfig = {
    engine: 'dsh',
    model: { provider: 'deepseek', id: 'deepseek-flash' },
    permissionMode: 'auto',
    cwd: home,
    engines: { dsh: { binPath: wrapper, home, profile: 'test' } }
  };
  await adapter.start(config);
  return {
    root,
    workspace,
    home,
    lifeLog,
    store,
    adapter,
    events,
    cleanup: async () => {
      await adapter.stop().catch(() => undefined);
      store.flush();
      if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
      else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
      fs.rmSync(emptyResources, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

function readLifecycle(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error('等待条件超时'));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test('DshAdapter：prompt 生成检查点，revert 同时回滚上下文与文件并恢复可继续对话', async () => {
  const h = await startAdapter();
  try {
    assert.equal(h.adapter.capabilities.revert, true);
    const session = await h.adapter.createSession({ title: '回滚测试', directory: h.workspace });
    const acpId = session.engineSessionId!;
    const logDir = path.join(h.home, 'sessions', '--mock--', acpId);
    const logFile = path.join(logDir, 'session.v4.jsonl');

    assert.equal((await h.adapter.prompt(session.id, { text: '第一问' })).status, 'completed');
    assert.equal((await h.adapter.prompt(session.id, { text: '第二问' })).status, 'completed');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs', 'a.md'), 'utf8'), 'v3');

    const messagesBefore = await h.adapter.getMessages(session.id);
    assert.equal(messagesBefore.length, 4);
    const user2 = messagesBefore[2];
    assert.equal(user2.role, 'user');

    const turnsBefore = readTurns(h.workspace, session.id);
    assert.equal(turnsBefore.turns.length, 2);
    const second = turnsBefore.turns[1];
    assert.equal(second.dshTurn, 2);
    assert.equal(second.startSeq, 11);
    assert.equal(second.endSeq, 16);
    assert.equal(second.rollbackThroughSeq, 9, '回滚边界应为第一轮 turn/end（seq 9）');

    // 另一会话 idle 时回滚应成功
    const otherWorkspace = path.join(h.root, 'other-workspace');
    fs.mkdirSync(path.join(otherWorkspace, 'docs'), { recursive: true });
    await h.adapter.createSession({ title: '空闲会话', directory: otherWorkspace });

    h.events.length = 0;
    const result = await h.adapter.revert(session.id, user2.id);
    assert.equal(result.ok, true);
    assert.deepEqual(result.mode, { context: true, files: true });
    assert.deepEqual(result.removedMessageIds, messagesBefore.slice(2).map(m => m.id));

    // 文件恢复到第二轮发送前（第一轮结束后的状态）
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs', 'a.md'), 'utf8'), 'v2');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql', 'a.sql'), 'utf8'), 's1');
    assert.equal(fs.existsSync(path.join(h.workspace, 'docs', 'new.md')), false);

    // transcript 截断
    const messagesAfter = await h.adapter.getMessages(session.id);
    assert.deepEqual(messagesAfter.map((m: AgentMessage) => m.id), messagesBefore.slice(0, 2).map(m => m.id));
    assert.equal(readTurns(h.workspace, session.id).turns.length, 1);

    // DSH 日志截断到 seq 9，无待消费 inbox，且没有误发 engine.error
    const log = parseDshLogFile(logFile);
    assert.equal(log.events.at(-1)?.seq, 9);
    assert.deepEqual(computePendingInbox(log.events), { nextTurn: [], nextStep: [] });
    assert.equal(
      h.events.some(event => event.type === 'engine.error' && event.error.code === 'DSH_EXITED'),
      false,
      '主动停止 sidecar 不应误发 DSH_EXITED'
    );
    const revertedEvent = h.events.find(event => event.type === 'session.reverted');
    assert.ok(revertedEvent && revertedEvent.type === 'session.reverted');

    // 生命周期顺序：close → 重启(start) → resume
    const life = readLifecycle(h.lifeLog);
    const closeIdx = life.lastIndexOf(`close:${acpId}`);
    const resumeIdx = life.lastIndexOf(`resume:${acpId}`);
    assert.ok(closeIdx >= 0 && resumeIdx > closeIdx);
    assert.ok(life.slice(closeIdx + 1, resumeIdx).includes('start'), 'resume 前必须先重启 sidecar');

    // 回滚后继续发送：轮次编号接续为 2，上下文不包含被回滚消息
    assert.equal((await h.adapter.prompt(session.id, { text: '第三问' })).status, 'completed');
    const afterPrompt = parseDshLogFile(logFile);
    const newTurnStart = afterPrompt.events.find(event => event.type === 'turn/start' && event.seq > 9);
    assert.equal(newTurnStart?.data?.turn, 2);
    const newUserMessage = afterPrompt.events.find(
      event => event.type === 'user/message' && event.seq > (newTurnStart?.seq ?? 0)
    );
    assert.equal(newUserMessage?.data?.content?.[0]?.text, '第三问');
    const messagesFinal = await h.adapter.getMessages(session.id);
    assert.equal(messagesFinal.length, 4);
  } finally {
    await h.cleanup();
  }
});

test('DshAdapter：存在其他活跃会话时拒绝回滚且不停止引擎', async () => {
  const h = await startAdapter();
  try {
    const sessionA = await h.adapter.createSession({ title: 'A', directory: h.workspace });
    await h.adapter.prompt(sessionA.id, { text: '第一问' });
    const userA = (await h.adapter.getMessages(sessionA.id))[0];

    const workspaceB = path.join(h.root, 'workspace-b');
    fs.mkdirSync(workspaceB, { recursive: true });
    const sessionB = await h.adapter.createSession({ title: 'B', directory: workspaceB });
    const pending = h.adapter.prompt(sessionB.id, { text: '[hang] 请稍等' });
    await waitFor(() => readLifecycle(h.lifeLog).some(line => line.startsWith('prompt-hang:')));

    h.events.length = 0;
    await assert.rejects(
      () => h.adapter.revert(sessionA.id, userA.id),
      (error: unknown) =>
        error instanceof RevertError &&
        error.code === 'E_ROLLBACK_ACTIVE_SESSIONS' &&
        error.status === 409
    );
    // 引擎仍可用、引擎未被停止/重启
    assert.equal(h.adapter.status().state, 'ready');
    assert.equal(readLifecycle(h.lifeLog).filter(line => line === 'start').length, 1);
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs', 'a.md'), 'utf8'), 'v2');
    assert.equal((await h.adapter.getMessages(sessionA.id)).length, 2);

    // 中断占用会话后可正常收尾
    await h.adapter.interrupt(sessionB.id);
    await pending;
  } finally {
    await h.cleanup();
  }
});

test('DshAdapter：resume 失败时恢复原状态并返回 E_ROLLBACK_FAILED', async () => {
  const h = await startAdapter({ failResume: true });
  try {
    const session = await h.adapter.createSession({ title: '失败恢复', directory: h.workspace });
    const acpId = session.engineSessionId!;
    const logFile = path.join(h.home, 'sessions', '--mock--', acpId, 'session.v4.jsonl');
    await h.adapter.prompt(session.id, { text: '第一问' });
    await h.adapter.prompt(session.id, { text: '第二问' });
    const messages = await h.adapter.getMessages(session.id);
    const beforeLog = fs.readFileSync(logFile);

    h.events.length = 0;
    await assert.rejects(
      () => h.adapter.revert(session.id, messages[2].id),
      (error: unknown) =>
        error instanceof RevertError && error.code === 'E_ROLLBACK_FAILED' && error.status === 500
    );

    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs', 'a.md'), 'utf8'), 'v3');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'docs', 'new.md'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'sql', 'a.sql'), 'utf8'), 's2');
    assert.deepEqual((await h.adapter.getMessages(session.id)).map(m => m.id), messages.map(m => m.id));
    assert.equal(readTurns(h.workspace, session.id).turns.length, 2);
    assert.deepEqual(fs.readFileSync(logFile), beforeLog);
    assert.equal(h.events.some(event => event.type === 'session.reverted'), false);
    assert.equal(fs.existsSync(path.join(h.workspace, '.vds/rollback/lock')), false);
  } finally {
    await h.cleanup();
  }
});

test('DshAdapter：检查点创建失败不阻塞正常对话（降级）', async () => {
  const h = await startAdapter();
  try {
    const brokenWorkspace = path.join(h.root, 'broken-workspace');
    fs.mkdirSync(path.join(brokenWorkspace, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(brokenWorkspace, 'docs', 'a.md'), 'v1');
    // 用普通文件占住 .vds，令回滚目录不可创建
    fs.writeFileSync(path.join(brokenWorkspace, '.vds'), 'not a directory');
    const session = await h.adapter.createSession({ title: '降级', directory: brokenWorkspace });
    const result = await h.adapter.prompt(session.id, { text: '第一问' });
    assert.equal(result.status, 'completed');
    const messages = await h.adapter.getMessages(session.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(fs.readdirSync(brokenWorkspace).length > 0, true);
  } finally {
    await h.cleanup();
  }
});

test('DshAdapter：删除会话时清理该会话的回滚检查点目录', async () => {
  const h = await startAdapter();
  try {
    const session = await h.adapter.createSession({ title: '清理', directory: h.workspace });
    await h.adapter.prompt(session.id, { text: '第一问' });
    const rollbackDir = path.join(h.workspace, '.vds/rollback/sessions', session.id);
    assert.equal(fs.existsSync(rollbackDir), true);
    await h.adapter.deleteSession(session.id);
    assert.equal(fs.existsSync(rollbackDir), false);
  } finally {
    await h.cleanup();
  }
});
