/**
 * P0 骨架测试：事件总线、transcript store、通用 sidecar supervisor。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentMessage, AgentSession } from '../src/common/agent/domain.js';
import { AgentEventBus } from '../src/node/agent/event-bus.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { SidecarSupervisor, type SidecarSpec } from '../src/node/agent/supervisor.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';
import { formatControlOutcome, resolveCodeAgentConnection } from '../src/node/agent/code-agent-host.js';
import { toAgentIdentity } from '../src/browser/dataforge/agent/identity.js';

const config: EngineRuntimeConfig = {
  engine: 'dsh',
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  permissionMode: 'auto'
};

test('事件总线：seq 单调、订阅、按 seq 续传、超容量返回 null', () => {
  const bus = new AgentEventBus(3);
  const seen: number[] = [];
  const off = bus.subscribe(event => seen.push(event.seq));
  bus.emit({ type: 'heartbeat', at: 1 });
  bus.emit({ type: 'heartbeat', at: 2 });
  bus.emit({ type: 'heartbeat', at: 3 });
  off();
  bus.emit({ type: 'heartbeat', at: 4 });

  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(bus.lastSeq, 4);
  assert.deepEqual(bus.replay(2)?.map(event => event.seq), [3, 4]);
  assert.equal(bus.replay(0), null);
  assert.deepEqual(bus.replay(4), []);
});

test('transcript store：会话与消息落盘后可恢复', () => {
  const file = path.join(os.tmpdir(), `dataforge-agent-store-${process.pid}-${Date.now()}.json`);
  const store = new TranscriptStore(file);
  const session: AgentSession = {
    id: 'ses_1',
    engine: 'dsh',
    title: '测试',
    directory: '/tmp/proj',
    createdAt: 1,
    updatedAt: 1,
    status: 'idle'
  };
  store.upsertSession(session);
  const message: AgentMessage = {
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'user',
    createdAt: 1,
    status: 'completed',
    parts: [{ type: 'text', id: 'prt_1', sessionId: 'ses_1', messageId: 'msg_1', text: '你好' }]
  };
  store.appendMessage(message);
  store.flush();

  const reopened = new TranscriptStore(file);
  assert.equal(reopened.getSession('ses_1')?.title, '测试');
  assert.equal(reopened.getMessages('ses_1')[0].parts[0].type, 'text');
  assert.equal(reopened.listSessions({ directory: '/tmp/proj' }).length, 1);
  assert.equal(reopened.listSessions({ directory: '/tmp/other' }).length, 0);

  reopened.deleteSession('ses_1');
  reopened.flush();
  const empty = new TranscriptStore(file);
  assert.equal(empty.getSession('ses_1'), null);
  fs.rmSync(file, { force: true });
});

test('supervisor：immediate 就绪、主动停止、日志脱敏', async () => {
  const supervisor = new SidecarSupervisor();
  const spec: SidecarSpec = {
    id: 'mock-immediate',
    resolveLaunch: () => ({
      command: process.execPath,
      args: ['-e', 'console.log("sk-abcdef123456 Bearer abcdef.123456"); setInterval(()=>{}, 1000)'],
      env: {},
      cwd: os.tmpdir()
    }),
    readiness: { kind: 'immediate' }
  };
  const status = await supervisor.start(spec, config);
  assert.equal(status.state, 'ready');
  assert.ok(status.pid);
  assert.equal(supervisor.handle('mock-immediate')?.child.exitCode, null);

  await new Promise(resolve => setTimeout(resolve, 200));
  const logs = supervisor.logs('mock-immediate').join('\n');
  assert.ok(logs.includes('sk-***'), logs);
  assert.ok(logs.includes('Bearer ***'), logs);
  assert.ok(!logs.includes('sk-abcdef123456'));

  await supervisor.stop('mock-immediate');
  assert.equal(supervisor.status('mock-immediate').state, 'stopped');
  assert.equal(supervisor.handle('mock-immediate'), undefined);
});

test('supervisor：handshake 就绪由适配器驱动，并发 start 单飞', async () => {
  const supervisor = new SidecarSupervisor();
  const spec: SidecarSpec = {
    id: 'mock-handshake',
    resolveLaunch: () => ({
      command: process.execPath,
      args: ['-e', 'setInterval(()=>{}, 1000)'],
      env: {},
      cwd: os.tmpdir()
    }),
    readiness: { kind: 'handshake', timeoutMs: 2000 }
  };
  const [a, b] = await Promise.all([supervisor.start(spec, config), supervisor.start(spec, config)]);
  assert.equal(a.state, 'starting');
  assert.equal(b.state, 'starting');
  assert.equal(supervisor.handle('mock-handshake')?.child.exitCode, null);

  supervisor.markReady('mock-handshake');
  assert.equal(supervisor.status('mock-handshake').state, 'ready');
  assert.equal((await supervisor.start(spec, config)).state, 'ready');

  await supervisor.stopAll();
  assert.equal(supervisor.status('mock-handshake').state, 'stopped');
});

test('agentkit 身份：完整透传；user 缺失时 userKey 缺省以关闭跨 session 恢复', () => {
  const identity = toAgentIdentity(
    { id: 42, tenantId: 7 },
    'http://localhost:8082',
    { projectId: 'olist', directory: '/workspace/olist' }
  );
  assert.deepEqual(identity, {
    userKey: '42',
    tenantId: '7',
    hostKey: 'http://localhost:8082',
    projectCode: 'olist',
    projectRoot: '/workspace/olist'
  });

  const anonymous = toAgentIdentity(null, 'http://localhost:8082', { projectId: 'olist', directory: '/w' });
  assert.equal('userKey' in anonymous, true);
  assert.equal(anonymous.userKey, undefined);
  assert.equal(anonymous.projectRoot, '/w');

  const noTenant = toAgentIdentity({ id: 42 }, undefined, {});
  assert.equal(noTenant.tenantId, undefined);
  assert.equal(noTenant.hostKey, undefined);
  assert.equal(noTenant.projectRoot, undefined);
});

test('AgentKit 连接解析：按 provider+model 精确匹配，空配置回退全局连接', () => {
  const resolved = resolveCodeAgentConnection({
    model: { provider: 'deepseek', id: 'deepseek-chat', apiKey: 'global-key', baseUrl: 'https://global.example/v1' },
    connections: [
      { provider: 'openai', id: 'gpt-4o', apiKey: 'openai-key', baseUrl: 'https://openai.example/v1' },
      { provider: 'deepseek', id: 'deepseek-chat', baseUrl: 'https://deepseek.example/v1' }
    ]
  });
  assert.deepEqual(resolved, {
    provider: 'deepseek',
    id: 'deepseek-chat',
    apiKey: 'global-key',
    baseUrl: 'https://deepseek.example/v1'
  });

  const switched = resolveCodeAgentConnection({
    model: { provider: 'openai', id: 'gpt-4o' },
    connections: [
      { provider: 'deepseek', id: 'gpt-4o', apiKey: 'wrong-provider-key', baseUrl: 'https://wrong.example/v1' },
      { provider: 'openai', id: 'gpt-4o', apiKey: 'openai-key', baseUrl: 'https://openai.example/v1' }
    ]
  });
  assert.equal(switched.baseUrl, 'https://openai.example/v1');
  assert.equal(switched.apiKey, 'openai-key');

  // 切到未登记模型时只能回退全局配置，不能复用上一个模型的 key/baseUrl。
  const isolated = resolveCodeAgentConnection({
    model: { provider: 'deepseek', id: 'deepseek-chat', apiKey: 'deepseek-key', baseUrl: 'https://deepseek.example/v1' },
    global: { apiKey: 'global-key', baseUrl: 'https://global.example/v1' },
    connections: [
      { provider: 'deepseek', id: 'deepseek-chat', apiKey: 'deepseek-key', baseUrl: 'https://deepseek.example/v1' }
    ],
    selectedModel: { provider: 'openai', id: 'gpt-4o' }
  });
  assert.deepEqual(isolated, {
    provider: 'openai',
    id: 'gpt-4o',
    apiKey: 'global-key',
    baseUrl: 'https://global.example/v1'
  });
});

test('控制结果映射：澄清/解释/移交/unsupported 为正常文案，blocked 保留错误', () => {
  const question = formatControlOutcome(
    { outcome: 'needs_input', question: '请提供需求文档路径' },
    { kind: 'clarify', sessionId: 'ses_old', score: 45 }
  );
  assert.match(question, /候选上次会话：ses_old/);
  assert.match(question, /请提供需求文档路径/);

  assert.match(formatControlOutcome({ outcome: 'answered', answer: '当前审查已通过。' }), /当前审查已通过/);
  assert.match(formatControlOutcome({ outcome: 'handed_off', handoff: { to: 'code-agent' } }), /code-agent/);
  assert.match(formatControlOutcome({ outcome: 'unsupported', reason: '数据查询接口已下线' }), /数据查询接口已下线/);

  const blocked = formatControlOutcome({
    outcome: 'blocked',
    errorCode: 'E_REVIEW_BLOCKED',
    unresolvedIssues: [{ code: 'E_DOC_CHAPTER', message: '第 5 章缺字段' }]
  });
  assert.match(blocked, /E_REVIEW_BLOCKED/);
  assert.match(blocked, /E_DOC_CHAPTER/);

  const resumed = formatControlOutcome(
    { outcome: 'needs_input', question: '继续吗？' },
    { kind: 'resume-stage', sessionId: 'ses_old', stale: true }
  );
  assert.match(resumed, /已恢复上次进度：ses_old/);
  assert.match(resumed, /部分产物已失效/);
});
