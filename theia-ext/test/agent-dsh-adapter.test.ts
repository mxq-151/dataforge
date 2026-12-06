/**
 * P1 契约测试：DshAdapter 直接消费 ACP，不经过 HTTP 桥。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent } from '../src/common/agent/domain.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';
import { DshAdapter } from '../src/node/agent/adapters/dsh.js';
import { TranscriptStore } from '../src/node/agent/store.js';

const MOCK_ACP = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let seq = 0;
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === 'initialize') return reply(id, { serverInfo: { name: 'mock-acp', version: '1' } });
  if (msg.method === 'session/new') return reply(id, { sessionId: 'acp-' + (++seq), configOptions: [] });
  if (msg.method === 'session/resume') return reply(id, {});
  if (msg.method === 'session/set_config_option') {
    if (process.env.MOCK_ACP_LOG) require('node:fs').appendFileSync(process.env.MOCK_ACP_LOG, JSON.stringify(msg.params) + '\n');
    return reply(id, { configOptions: [] });
  }
  if (msg.method === 'session/close' || msg.method === 'session/cancel') return reply(id, {});
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    send({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: 'call-1' },
      options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
                { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }]
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file', rawInput: { path: 'a.sql' } }
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } }
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from dsh' } }
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'usage_update', used: 120, size: 1000000 }
    }});
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'done' } }] }
      }});
      reply(id, { stopReason: 'end_turn' });
    }, 10);
    return;
  }
  if (id !== undefined) reply(id, {});
});
`;

function writeMock(configLogPath?: string): { script: string; wrapper: string } {
  const base = path.join(
    os.tmpdir(),
    `dataforge-dsh-adapter-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  fs.mkdirSync(base, { recursive: true });
  const script = path.join(base, 'mock-acp.cjs');
  fs.writeFileSync(script, MOCK_ACP);
  const wrapper = path.join(base, 'dsh-mock.sh');
  const envPrefix = configLogPath ? `MOCK_ACP_LOG="${configLogPath}" ` : '';
  fs.writeFileSync(wrapper, `#!/bin/sh\n${envPrefix}exec "${process.execPath}" "${script}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return { script, wrapper };
}

function runtime(binPath: string, home: string, permissionMode: 'auto' | 'ask' = 'auto'): EngineRuntimeConfig {
  return {
    engine: 'dsh',
    model: { provider: 'deepseek', id: 'deepseek-flash' },
    permissionMode,
    cwd: home,
    engines: { dsh: { binPath, home, profile: 'test' } }
  };
}

test('DshAdapter：会话、流式文本、工具、usage、切模型、停止', async () => {
  const { wrapper } = writeMock();
  const root = path.join(os.tmpdir(), `dataforge-dsh-adapter-run-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  const events: AgentEvent[] = [];
  adapter.subscribe(event => events.push(event));

  try {
    const status = await adapter.start(runtime(wrapper, home));
    assert.equal(status.state, 'ready');
    assert.equal(adapter.capabilities.agentPresets, false);
    assert.equal(adapter.capabilities.modelSwitch, true);

    const session = await adapter.createSession({ title: '测试', directory: workspace });
    assert.equal(session.engine, 'dsh');
    assert.equal(session.directory, workspace);

    const result = await adapter.prompt(session.id, { text: '你好' });
    assert.equal(result.status, 'completed');

    const messages = await adapter.getMessages(session.id);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].parts[0].type, 'text');
    assert.equal(messages[1].role, 'assistant');
    const text = messages[1].parts.filter(part => part.type === 'text').map(part => part.text).join('');
    assert.equal(text, 'Hello from dsh');
    const tool = messages[1].parts.find(part => part.type === 'tool') as any;
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, 'done');
    assert.ok(messages[1].parts.some(part => part.type === 'step'));

    assert.ok(events.some(event => event.type === 'message.created'));
    assert.ok(events.some(event => event.type === 'part.delta'));
    assert.ok(events.some(event => event.type === 'session.status' && event.status === 'busy'));
    assert.ok(events.some(event => event.type === 'session.status' && event.status === 'idle'));

    await adapter.setModel(session.id, { provider: 'deepseek', id: 'deepseek-v4-pro' });
    assert.equal((await adapter.getSession(session.id))?.model?.id, 'deepseek-v4-pro');
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：ask 模式弹出审批并等待回复', async () => {
  const { wrapper } = writeMock();
  const root = path.join(os.tmpdir(), `dataforge-dsh-adapter-perm-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore();
  const adapter = new DshAdapter({ store });
  let requested: string | undefined;
  adapter.subscribe(event => {
    if (event.type === 'permission.requested') {
      requested = event.request.id;
      void adapter.respondPermission(event.request.id, 'once');
    }
  });

  try {
    await adapter.start(runtime(wrapper, home, 'ask'));
    const session = await adapter.createSession({ title: '审批', directory: workspace });
    const result = await adapter.prompt(session.id, { text: '执行工具' });
    assert.equal(result.status, 'completed');
    assert.ok(requested, '应发出 permission.requested');
  } finally {
    await adapter.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：prompt 带新模型时真正切引擎模型（provider 归一化，同模型不重复切）', async () => {
  const root = path.join(
    os.tmpdir(),
    `dataforge-dsh-adapter-model-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const home = path.join(root, 'home');
  const logPath = path.join(root, 'config-calls.jsonl');
  fs.mkdirSync(home, { recursive: true });
  const { wrapper } = writeMock(logPath);

  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  try {
    await adapter.start(runtime(wrapper, home));
    const session = await adapter.createSession({ title: 'model', directory: home });

    // 与创建会话时相同的模型：不该产生 set_config_option
    await adapter.prompt(session.id, { text: '第一轮' });
    assert.equal(fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim() : '', '');

    // 换成另一个模型：应下发归一化后的 provider/model
    await adapter.prompt(session.id, { text: '第二轮', model: { provider: 'deepseek', id: 'deepseek-v4-pro' } });
    const calls = fs
      .readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { configId: string; value: string });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].configId, 'model');
    assert.equal(calls[0].value, 'deepseek-official/deepseek-v4-pro');

    // 同一模型继续用：不重复切换
    await adapter.prompt(session.id, { text: '第三轮', model: { provider: 'deepseek', id: 'deepseek-v4-pro' } });
    const after = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    assert.equal(after.length, 1);
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：prompt 带新模型时真正切引擎模型（provider 归一化，同模型不重复切）', async () => {
  const root = path.join(
    os.tmpdir(),
    `dataforge-dsh-adapter-model-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const home = path.join(root, 'home');
  const logPath = path.join(root, 'config-calls.jsonl');
  fs.mkdirSync(home, { recursive: true });
  const { wrapper } = writeMock(logPath);

  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  try {
    await adapter.start(runtime(wrapper, home));
    const session = await adapter.createSession({ title: 'model', directory: home });

    // 与创建会话时相同的模型：不该产生 set_config_option
    await adapter.prompt(session.id, { text: '第一轮' });
    assert.equal(fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim() : '', '');

    // 换成另一个模型：应下发归一化后的 provider/model
    await adapter.prompt(session.id, { text: '第二轮', model: { provider: 'deepseek', id: 'deepseek-v4-pro' } });
    const calls = fs
      .readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { configId: string; value: string });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].configId, 'model');
    assert.equal(calls[0].value, 'deepseek-official/deepseek-v4-pro');

    // 同一模型继续用：不重复切换
    await adapter.prompt(session.id, { text: '第三轮', model: { provider: 'deepseek', id: 'deepseek-v4-pro' } });
    const after = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
    assert.equal(after.length, 1);
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：插件子工具事件保留 dispatch/child 关联并更新同一记录', async () => {
  const root = path.join(os.tmpdir(), `dataforge-dsh-plugin-events-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore();
  const adapter = new DshAdapter({ store });
  const updates: any[] = [];
  adapter.subscribe(event => {
    if (event.type === 'part.updated') updates.push(event.part);
  });

  try {
    await adapter.start(runtime(writeMock().wrapper, home));
    const session = await adapter.createSession({ title: 'plugin events', directory: workspace });
    const assistant: any = {
      id: 'msg-plugin-events', sessionId: session.id, role: 'assistant',
      createdAt: Date.now(), status: 'streaming', parts: []
    };
    store.appendMessage(assistant);
    (adapter as any).runs.set(session.id, { assistant });
    const dispatchEvent = (type: string, extra: Record<string, unknown> = {}) => ({
      type, dataforgeSessionId: session.id, callId: 'dispatch-1', dispatchId: 'dispatch-1',
      childSessionId: 'child-1', agentId: 'job-developer', ...extra
    });
    (adapter as any).onDataForgePluginEvent(dispatchEvent('subagent.started', {
      input: { description: '实现作业' }
    }));
    (adapter as any).onDataForgePluginEvent(dispatchEvent('tool.started', {
      callId: 'child-tool-1', tool: 'code-check', input: { files: ['a.sql'] }
    }));
    (adapter as any).onDataForgePluginEvent(dispatchEvent('tool.succeeded', {
      callId: 'child-tool-1', tool: 'code-check', output: 'ok'
    }));
    (adapter as any).onDataForgePluginEvent(dispatchEvent('subagent.completed', { output: { ok: true } }));

    const messages = await adapter.getMessages(session.id);
    const parts = messages.find(message => message.id === assistant.id)?.parts.filter(part => part.type === 'tool') as any[];
    assert.equal(parts.length, 2);
    const dispatch = parts.find(part => part.name === 'subagent');
    const child = parts.find(part => part.name === 'code-check');
    assert.equal(dispatch.status, 'completed');
    assert.equal(dispatch.input.description, '实现作业');
    assert.equal(dispatch.metadata.dispatchId, 'dispatch-1');
    assert.equal(dispatch.metadata.childSessionId, 'child-1');
    assert.equal(child.status, 'completed');
    assert.equal(child.output, 'ok');
    assert.equal(child.metadata.role, 'child');
    assert.equal(child.metadata.dispatchId, 'dispatch-1');
    assert.equal(updates.filter(part => part.callId === 'child-tool-1').length, 2);
  } finally {
    await adapter.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：chat 模式只注入 agent 身份，不写可信信封、不启动工作流', async () => {
  const { wrapper } = writeMock();
  const root = path.join(os.tmpdir(), `dataforge-dsh-chat-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  try {
    await adapter.start(runtime(wrapper, home));
    const session = await adapter.createSession({ title: 'who are you', directory: workspace });
    const result = await adapter.prompt(session.id, {
      text: 'who are you',
      agent: 'docs-agent',
      taskProfile: 'generic',
      chat: true
    });
    assert.equal(result.status, 'completed');

    const taskFile = path.join(home, 'dataforge-tasks', `${session.engineSessionId}.json`);
    const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    assert.equal(task.taskProfile, 'generic');
    assert.deepEqual(task.dataTools, []);
    assert.match(task.systemPrompt, /docs-agent/);
    assert.doesNotMatch(task.systemPrompt, /docs-dispatch/);
    // chat 模式不能留下 schemaVersion=2 的可信信封（否则插件会启用工作流工具）。
    assert.equal(task.schemaVersion, undefined);
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
