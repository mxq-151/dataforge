/**
 * P1 契约测试：DshAdapter 直接消费 ACP，不经过 HTTP 桥。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent, AgentSession } from '../src/common/agent/domain.js';
import type { EngineRuntimeConfig, PromptInput } from '../src/common/agent/engine.js';
import { DshAdapter } from '../src/node/agent/adapters/dsh.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { DATAFORGE_DSH_PLUGIN_IDS } from '../src/node/agent/engines/dsh-spec.js';
import { resolveTaskProfile, TASK_PROFILES } from '../src/common/agent/tasks.js';
import {
  buildDshSessionContext,
  removeDshSessionContext,
  writeDshSessionContext,
  type DshRunContextBridge
} from '../src/node/agent/adapters/session-context-writer.js';
import {
  DATAFORGE_SESSION_CONTEXT_VERSION,
  sessionContextFileName,
  type DshAgentMode
} from '@dataforge/contracts/agent/dsh-session-context';

/** 断言文件仅属主可读写。Windows 的 stat().mode 无 Unix group/other 语义（恒为 066），跳过。 */
function assertPrivateMode(file: string): void {
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  }
}

const MOCK_ACP = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
// stdin 关闭（supervisor stop）时立即退出，避免 Windows 上 cmd.exe 批处理
// 孙进程残留、持有 stdio 管道导致 node --test 宿主不退出。
rl.on('close', () => process.exit(0));
let seq = 0;
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === 'initialize') return reply(id, { serverInfo: { name: 'mock-acp', version: '1' } });
  if (msg.method === 'session/new') return reply(id, { sessionId: (process.env.MOCK_ACP_SESSION_PREFIX || 'acp-') + (++seq), configOptions: [] });
  if (msg.method === 'session/resume') {
    if (process.env.MOCK_ACP_FAIL_RESUME) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown ACP session' } });
      return;
    }
    return reply(id, {});
  }
  if (msg.method === 'session/set_config_option') {
    if (process.env.MOCK_ACP_LOG) require('node:fs').appendFileSync(process.env.MOCK_ACP_LOG, JSON.stringify(msg.params) + '\n');
    return reply(id, { configOptions: [] });
  }
  if (msg.method === 'session/close' || msg.method === 'session/cancel') return reply(id, {});
  if (msg.method === 'session/prompt') {
    if (process.env.MOCK_ACP_PROMPT_LOG) require('node:fs').appendFileSync(process.env.MOCK_ACP_PROMPT_LOG, JSON.stringify(msg.params) + '\n');
    if (process.env.MOCK_ACP_EXIT_ON_PROMPT) process.exit(137);
    const sessionId = msg.params.sessionId;
    if (process.env.MOCK_ACP_SCENARIO === 'reasoning-steps') {
      // 多步 agent loop：思考 → 工具 → 思考 → 工具 → 正文。
      const upd = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
      const thought = text => upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });
      const say = text => upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      thought('思考'); thought('一段');
      upd({ sessionUpdate: 'tool_call', toolCallId: 'call-a', title: 'run_sql', rawInput: { sql: 'SELECT 1' } });
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 'call-a', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'ok-a' } }] });
      thought('思考'); thought('二段');
      upd({ sessionUpdate: 'tool_call', toolCallId: 'call-b', title: 'run_sql', rawInput: { sql: 'SELECT 2' } });
      upd({ sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'ok-b' } }] });
      say('最终'); say('回答');
      upd({ sessionUpdate: 'usage_update', used: 42, size: 1000000 });
      setTimeout(() => reply(id, { stopReason: 'end_turn' }), 10);
      return;
    }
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

function writeMock(configLogPath?: string, options: { failResume?: boolean; sessionPrefix?: string; promptLogPath?: string; exitOnPrompt?: boolean; scenario?: string } = {}): { script: string; wrapper: string } {
  const base = path.join(
    os.tmpdir(),
    `dataforge-dsh-adapter-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  fs.mkdirSync(base, { recursive: true });
  const script = path.join(base, 'mock-acp.cjs');
  fs.writeFileSync(script, MOCK_ACP);
  const isWin = process.platform === 'win32';
  // Windows 下生成 .cjs bootstrap（内部设置 env 后 require mock 脚本）：
  // resolveDshCommand 对 .cjs 用 process.execPath 直接执行，不经过 cmd.exe
  // 批处理通道，避免孙进程残留导致 node --test 宿主不退出。Unix 保持 .sh。
  const wrapper = path.join(base, isWin ? 'dsh-mock.cjs' : 'dsh-mock.sh');
  const envPairs: Array<[string, string]> = [
    ['MOCK_ACP_LOG', configLogPath ?? ''],
    ['MOCK_ACP_FAIL_RESUME', options.failResume ? '1' : ''],
    ['MOCK_ACP_SESSION_PREFIX', options.sessionPrefix ?? ''],
    ['MOCK_ACP_PROMPT_LOG', options.promptLogPath ?? ''],
    ['MOCK_ACP_EXIT_ON_PROMPT', options.exitOnPrompt ? '1' : ''],
    ['MOCK_ACP_SCENARIO', options.scenario ?? ''],
  ].filter(([, v]) => v !== '') as Array<[string, string]>;
  if (isWin) {
    const envSetup = envPairs.map(([k, v]) => `process.env[${JSON.stringify(k)}]=${JSON.stringify(v)};`).join('');
    fs.writeFileSync(wrapper, `${envSetup}require(${JSON.stringify(script)});\n`);
  } else {
    const envPrefix = envPairs.map(([k, v]) => `${k}="${v}"`).join(' ');
    fs.writeFileSync(wrapper, `#!/bin/sh\n${envPrefix}${envPrefix ? ' ' : ''}exec "${process.execPath}" "${script}" "$@"\n`);
    fs.chmodSync(wrapper, 0o755);
  }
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

function contextSession(metadata?: Record<string, unknown>): AgentSession {
  return {
    id: 'ses-context-test',
    engine: 'dsh',
    engineSessionId: 'acp-context-test',
    title: 'context',
    directory: '/tmp/dataforge-workspace',
    createdAt: 1,
    updatedAt: 1,
    status: 'idle',
    metadata
  };
}

test('DshAdapter：会话、流式文本、工具、usage、切模型、删除清理、停止', async () => {
  // 适配器单测使用 mock ACP，不应依赖开发机是否构建过真实 dsh 插件。
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const emptyResources = fs.mkdtempSync(path.join(os.tmpdir(), 'df-empty-resources-'));
  for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
    const dir = path.join(emptyResources, 'dsh-plugins', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const apply = () => {};\n');
  }
  process.env.DATAFORGE_RESOURCES_DIR = emptyResources;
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

    const acpSessionId = session.engineSessionId!;
    const contextPath = path.join(
      home,
      'dataforge-session-contexts',
      sessionContextFileName(acpSessionId)
    );
    assert.equal(fs.existsSync(contextPath), true);
    await adapter.deleteSession(session.id);
    assert.equal(fs.existsSync(contextPath), false);
    await adapter.deleteSession(session.id);
  } finally {
    await adapter.stop();
    store.flush();
    if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
    fs.rmSync(emptyResources, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：思考按工具调用分段，流式与历史回放一致', async () => {
  // 回归：旧实现一轮只有一个 reasoning part，所有步骤的思考被追加成一大块，
  // 且 transcript 与回放共用这份数据，历史里同样合并。现在每步独立成段。
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const emptyResources = fs.mkdtempSync(path.join(os.tmpdir(), 'df-reasoning-resources-'));
  for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
    const dir = path.join(emptyResources, 'dsh-plugins', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const apply = () => {};\n');
  }
  process.env.DATAFORGE_RESOURCES_DIR = emptyResources;
  const { wrapper } = writeMock(undefined, { scenario: 'reasoning-steps' });
  const root = path.join(os.tmpdir(), `dataforge-dsh-reasoning-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  const partUpdates: any[] = [];
  adapter.subscribe(event => {
    if (event.type === 'part.updated') partUpdates.push(event.part);
  });

  try {
    await adapter.start(runtime(wrapper, home));
    const session = await adapter.createSession({ title: 'reasoning', directory: workspace });
    const result = await adapter.prompt(session.id, { text: '按日统计' });
    assert.equal(result.status, 'completed');

    // 历史回放（getMessages 即回放数据源）：每步思考独立成段并按时间序穿插。
    const messages = await adapter.getMessages(session.id);
    assert.equal(messages.length, 2);
    const parts = messages[1].parts;
    assert.deepEqual(
      parts.map(part => part.type),
      ['reasoning', 'tool', 'reasoning', 'tool', 'text', 'step']
    );
    const reasonings = parts.filter(part => part.type === 'reasoning') as Array<{ id: string; text: string }>;
    assert.equal(reasonings.length, 2);
    assert.notEqual(reasonings[0].id, reasonings[1].id);
    assert.equal(reasonings[0].text, '思考一段');
    assert.equal(reasonings[1].text, '思考二段');
    const tools = parts.filter(part => part.type === 'tool') as any[];
    assert.deepEqual(tools.map(tool => tool.callId), ['call-a', 'call-b']);
    assert.equal(tools[0].status, 'completed');
    assert.equal(tools[0].output, 'ok-a');

    // 收尾 part.updated 应覆盖每一段（前端以存储文本覆盖流式累积）。
    const finalTextById = new Map(
      partUpdates.filter(part => part.type === 'reasoning').map(part => [part.id, part.text])
    );
    assert.deepEqual([...finalTextById.values()].sort(), ['思考一段', '思考二段']);
    // 正文开始后不再有思考追加：文本 part 只有一份最终回答。
    const textUpdates = partUpdates.filter(part => part.type === 'text');
    assert.equal(textUpdates.at(-1)?.text, '最终回答');
  } finally {
    await adapter.stop();
    store.flush();
    if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
    fs.rmSync(emptyResources, { recursive: true, force: true });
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

test('DshAdapter：stop 后重启清空 ACP 映射；resume 失败时新建会话', async () => {
  // 第二次启动使用 resume 必失败的 mock，模拟引擎进程已丢失旧会话。
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const emptyResources = fs.mkdtempSync(path.join(os.tmpdir(), 'df-restart-resources-'));
  for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
    const dir = path.join(emptyResources, 'dsh-plugins', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const apply = () => {};\n');
  }
  process.env.DATAFORGE_RESOURCES_DIR = emptyResources;
  const root = path.join(os.tmpdir(), `dataforge-dsh-restart-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  try {
    await adapter.start(runtime(writeMock().wrapper, home));
    const session = await adapter.createSession({ title: 'restart', directory: workspace });
    assert.equal((await adapter.prompt(session.id, { text: '第一轮' })).status, 'completed');
    const oldAcpId = session.engineSessionId!;
    assert.ok((adapter as any).byEngineSession.has(oldAcpId));

    await adapter.stop();
    assert.equal((adapter as any).byEngineSession.size, 0);

    await adapter.start(runtime(writeMock(undefined, { failResume: true, sessionPrefix: 'acp-restart-' }).wrapper, home));
    const resumed = await adapter.prompt(session.id, { text: '重启后一轮' });
    assert.equal(resumed.status, 'completed');
    const refreshed = await adapter.getSession(session.id);
    assert.ok(refreshed?.engineSessionId, '应在 resume 失败后建立新 ACP 会话');
    assert.notEqual(refreshed.engineSessionId, oldAcpId);
    assert.ok((adapter as any).byEngineSession.has(refreshed.engineSessionId));
  } finally {
    await adapter.stop();
    store.flush();
    if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
    fs.rmSync(emptyResources, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DshAdapter：进程崩溃清空旧 ACP 映射，重启后先 resume 而非直接 prompt', async () => {
  const previousResources = process.env.DATAFORGE_RESOURCES_DIR;
  const emptyResources = fs.mkdtempSync(path.join(os.tmpdir(), 'df-crash-resources-'));
  for (const id of DATAFORGE_DSH_PLUGIN_IDS) {
    const dir = path.join(emptyResources, 'dsh-plugins', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const apply = () => {};\n');
  }
  process.env.DATAFORGE_RESOURCES_DIR = emptyResources;
  const root = path.join(os.tmpdir(), `dataforge-dsh-crash-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  const promptLog = path.join(root, 'prompts.jsonl');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });
  try {
    await adapter.start(runtime(writeMock(undefined, { promptLogPath: promptLog, exitOnPrompt: true }).wrapper, home));
    const session = await adapter.createSession({ title: 'crash', directory: workspace });
    const crashed = await adapter.prompt(session.id, { text: '导致崩溃' });
    assert.equal(crashed.status, 'error');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((adapter as any).byEngineSession.size, 0);

    await adapter.start(runtime(writeMock(undefined, { promptLogPath: promptLog, failResume: true, sessionPrefix: 'acp-new-' }).wrapper, home));
    const recovered = await adapter.prompt(session.id, { text: '恢复后一轮' });
    assert.equal(recovered.status, 'completed');
    const prompts = fs.readFileSync(promptLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(prompts.length >= 2);
    assert.notEqual(prompts.at(-1).sessionId, prompts[0].sessionId);
    assert.ok(prompts.at(-1).sessionId.startsWith('acp-new-'));
  } finally {
    await adapter.stop();
    store.flush();
    if (previousResources === undefined) delete process.env.DATAFORGE_RESOURCES_DIR;
    else process.env.DATAFORGE_RESOURCES_DIR = previousResources;
    fs.rmSync(emptyResources, { recursive: true, force: true });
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

    const taskFile = path.join(home, 'dataforge-session-contexts', `s-${encodeURIComponent(session.engineSessionId!)}.json`);
    const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
    assert.equal(task.schemaVersion, 3);
    assert.equal(task.mode, 'docs');
    assert.equal(task.taskProfile, 'generic');
    assert.match(task.taskPrompt, /docs-agent/);
    assert.doesNotMatch(task.taskPrompt, /docs-dispatch/);
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session-context-writer：纯构造保留 v3、chat/独立 profile 与 data 字段边界', () => {
  const session = contextSession({ taskProfile: 'req-doc' });
  const build = (input: Partial<PromptInput>, mode: DshAgentMode, activeSession = session) =>
    buildDshSessionContext({
      session: activeSession,
      input: { text: '', ...input },
      acpSessionId: 'acp-context-test',
      turnId: 'turn_1',
      mode,
      bridgeUrl: 'http://127.0.0.1:43119'
    });

  const docs = build({}, 'docs');
  assert.deepEqual(docs, {
    schemaVersion: DATAFORGE_SESSION_CONTEXT_VERSION,
    acpSessionId: 'acp-context-test',
    dataforgeSessionId: session.id,
    turnId: 'turn_1',
    mode: 'docs',
    workspace: session.directory,
    taskProfile: 'req-doc',
    bridgeUrl: 'http://127.0.0.1:43119'
  });
  assert.equal(docs.taskPrompt, undefined);
  assert.equal(docs.outputContract, undefined);

  const fallback = build(
    { taskProfile: 'unknown' },
    'docs',
    contextSession({ taskProfile: 'dw-dev' })
  );
  assert.equal(fallback.taskProfile, 'generic');

  const chat = build({ chat: true, agent: 'docs-agent', taskProfile: 'req-doc' }, 'docs');
  assert.equal(chat.taskProfile, 'generic');
  assert.match(chat.taskPrompt ?? '', /你是 DataForge 的 docs-agent/);
  assert.match(chat.taskPrompt ?? '', /不要调用任何业务工具/);
  assert.equal(chat.outputContract, undefined);

  const diag = build({ taskProfile: 'diag' }, 'code');
  assert.match(diag.taskPrompt ?? '', /数据任务诊断专家/);
  assert.match(diag.outputContract ?? '', /现象、证据、根因假设/);

  const datasource = { id: 7, name: 'dw_select', engineType: 'spark' };
  const dataInput: Partial<PromptInput> = {
    taskProfile: 'analysis',
    agent: 'data-agent',
    datasource,
    publishVersion: 23,
    experimentArm: 'schema_only' as const,
    backend: { host: 'http://backend.test', authToken: 'must-not-persist' },
    identity: { userKey: 'user-secret', tenantId: 'tenant-secret' }
  };
  const data = build(dataInput, 'data');
  assert.equal(data.taskProfile, 'analysis');
  assert.deepEqual(data.datasource, datasource);
  assert.equal(data.publishVersion, 23);
  assert.equal(data.experimentArm, 'schema_only');
  assert.equal(data.taskPrompt, undefined);
  assert.equal(data.outputContract, undefined);
  for (const field of ['backend', 'authToken', 'identity', 'text', 'agent', 'chat']) {
    assert.equal(Object.hasOwn(data, field), false, `上下文不应包含 ${field}`);
  }
  assert.doesNotMatch(JSON.stringify(data), /must-not-persist|user-secret|tenant-secret/);

  const nonDataAnalysis = build(dataInput, 'code');
  assert.match(nonDataAnalysis.taskPrompt ?? '', /数据分析助手/);
  assert.match(nonDataAnalysis.outputContract ?? '', /结论、支撑证据/);
  // code 模式透传 datasource 供代码头 @数据源 使用；publishVersion/experimentArm 仍只属于 data 模式
  assert.deepEqual(nonDataAnalysis.datasource, datasource);
  assert.equal(nonDataAnalysis.publishVersion, undefined);
  assert.equal(nonDataAnalysis.experimentArm, undefined);

  const codeWithContext = build({
    taskProfile: 'dw-dev',
    agent: 'code-agent',
    deployEnv: 'prod',
    identity: { projectCode: 'olist', userKey: 'user-secret' }
  }, 'code');
  assert.equal(codeWithContext.projectCode, 'olist');
  assert.equal(codeWithContext.deployEnv, 'prod');
  assert.equal(Object.hasOwn(codeWithContext, 'identity'), false);
  assert.doesNotMatch(JSON.stringify(codeWithContext), /user-secret/);
});

test('session-context-writer：原子写 0600 文件，凭证只进 bridge，删除可重复', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-session-context-writer-'));
  const dshHome = path.join(root, 'home');
  const session = contextSession();
  const setContexts: Array<{ sessionId: string; turnId: string; context: unknown }> = [];
  const bridge: DshRunContextBridge = {
    url: 'http://127.0.0.1:43119',
    setRunContext(sessionId, turnId, context) {
      setContexts.push({ sessionId, turnId, context: structuredClone(context) });
    }
  };
  const identity = { userKey: 'user-secret', tenantId: 'tenant-secret' };
  const backend = { host: 'http://backend.test', authToken: 'secret-token' };
  const target = path.join(
    dshHome,
    'dataforge-session-contexts',
    sessionContextFileName('acp-context-test')
  );

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'old-context', { mode: 0o644 });

    const written = writeDshSessionContext(bridge, {
      dshHome,
      session,
      input: {
        text: '',
        backend,
        identity,
        datasource: { name: 'dw_select', engineType: 'spark' },
        publishVersion: 11
      },
      acpSessionId: 'acp-context-test',
      turnId: 'turn_atomic',
      mode: 'data',
      backend,
      identity
    });

    const raw = fs.readFileSync(target, 'utf8');
    assert.deepEqual(JSON.parse(raw), written);
    assertPrivateMode(target);
    assert.doesNotMatch(raw, /secret-token|user-secret|tenant-secret|authToken/);
    assert.deepEqual(setContexts, [{
      sessionId: session.id,
      turnId: 'turn_atomic',
      context: { apiHost: backend.host, authToken: backend.authToken, identity }
    }]);
    assert.deepEqual(
      fs.readdirSync(path.dirname(target)).filter(name => name.endsWith('.tmp')),
      [],
      'rename 后不应遗留临时文件'
    );

    removeDshSessionContext(dshHome, 'acp-context-test');
    assert.equal(fs.existsSync(target), false);
    assert.doesNotThrow(() => removeDshSessionContext(dshHome, 'acp-context-test'));
    assert.doesNotThrow(() => removeDshSessionContext(undefined, 'acp-context-test'));

    assert.throws(
      () => writeDshSessionContext(bridge, {
        dshHome: undefined,
        session,
        input: { text: '' },
        acpSessionId: 'acp-context-test',
        turnId: 'turn_missing_home',
        mode: 'docs'
      }),
      /E_SESSION_CONTEXT/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session-context-writer：config.identity 兜底写入 projectCode，不落盘 identity/userKey', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'df-session-context-config-identity-'));
  const dshHome = path.join(root, 'home');
  const session = contextSession({ taskProfile: 'dw-dev' });
  const bridge: DshRunContextBridge = {
    url: 'http://127.0.0.1:43119',
    setRunContext() {}
  };
  try {
    const written = writeDshSessionContext(bridge, {
      dshHome,
      session,
      input: { text: '', deployEnv: 'gray' },
      acpSessionId: 'acp-config-identity',
      turnId: 'turn_1',
      mode: 'code',
      identity: { projectCode: 'olist', userKey: 'user-secret', tenantId: 'tenant-secret' }
    });
    assert.equal(written.projectCode, 'olist');
    assert.equal(written.deployEnv, 'gray');
    assert.equal(Object.hasOwn(written, 'identity'), false);
    assert.doesNotMatch(JSON.stringify(written), /user-secret|tenant-secret/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('TaskProfile：保留既有 ID 与 diag/独立 analysis 提示，移除业务工具白名单和旧工作流', () => {
  assert.deepEqual(Object.keys(TASK_PROFILES).sort(), [
    'analysis', 'change-review', 'diag', 'dw-dev', 'generic', 'qa', 'req-doc'
  ]);
  for (const profile of Object.values(TASK_PROFILES)) {
    assert.equal('dataTools' in profile, false);
    assert.equal('dshSupport' in profile, false);
    assert.equal('note' in profile, false);
  }
  assert.equal(resolveTaskProfile('req-doc').id, 'req-doc');
  assert.equal(resolveTaskProfile('dw-dev').id, 'dw-dev');
  // 未注册的 profile 归一到 generic。
  assert.equal(resolveTaskProfile('legacy-profile').id, 'generic');
  assert.equal(resolveTaskProfile('unknown').id, 'generic');
  assert.match(TASK_PROFILES.diag.systemPrompt ?? '', /数据任务诊断专家/);
  assert.match(TASK_PROFILES.analysis.systemPrompt ?? '', /数据分析助手/);
  assert.match(TASK_PROFILES.generic.systemPrompt ?? '', /DataForge/);
  for (const id of ['req-doc', 'dw-dev', 'qa'] as const) {
    assert.equal(TASK_PROFILES[id].systemPrompt, undefined);
    assert.equal(TASK_PROFILES[id].outputContract, undefined);
  }
  const serialized = JSON.stringify(TASK_PROFILES);
  assert.doesNotMatch(serialized, /9 个二级标题|至少 5 个指标/);
  assert.doesNotMatch(serialized, /data_search_semspec|data_validate_sql|onto_finalize/);
});

test('DshAdapter：v3 会话上下文按 ACP 会话隔离模式，且不落盘 token', async () => {
  const { wrapper } = writeMock();
  const root = path.join(os.tmpdir(), `dataforge-dsh-context-${process.pid}-${Date.now()}`);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new TranscriptStore(path.join(root, 'store.json'));
  const adapter = new DshAdapter({ store });

  try {
    await adapter.start(runtime(wrapper, home));
    const cases = [
      { agent: 'docs-agent', taskProfile: 'req-doc', expected: 'docs' },
      { agent: 'code-agent', taskProfile: 'dw-dev', expected: 'code' },
      { taskProfile: 'diag', expected: 'code' },
      { taskProfile: 'analysis', expected: 'code' },
      {
        agent: 'data-agent',
        taskProfile: 'analysis',
        expected: 'data',
        datasource: { id: 7, name: 'dw_select', engineType: 'spark' },
        publishVersion: 23
      },
      // 已下线的 onto-agent 统一归一到 docs 模式。
      { agent: 'onto-agent', taskProfile: 'legacy-profile', expected: 'docs' },
      { agent: 'docs-agent', taskProfile: 'generic', chat: true, expected: 'docs' }
    ] as const;
    const turnIds: string[] = [];

    for (let index = 0; index < cases.length; index += 1) {
      const item = cases[index];
      const directory = path.join(workspace, `project-${index}`);
      fs.mkdirSync(directory, { recursive: true });
      const session = await adapter.createSession({ title: item.expected, directory });
      const result = await adapter.prompt(session.id, {
        text: `第 ${index} 轮`,
        agent: 'agent' in item ? item.agent : undefined,
        taskProfile: item.taskProfile,
        chat: 'chat' in item ? item.chat : undefined,
        datasource: 'datasource' in item && item.datasource ? { ...item.datasource } : undefined,
        publishVersion: 'publishVersion' in item ? item.publishVersion : undefined,
        backend: { host: 'http://backend.test', authToken: `secret-token-${index}` }
      });
      assert.equal(result.status, 'completed');

      const acpSessionId = session.engineSessionId!;
      const contextPath = path.join(home, 'dataforge-session-contexts', `s-${encodeURIComponent(acpSessionId)}.json`);
      const raw = fs.readFileSync(contextPath, 'utf8');
      const context = JSON.parse(raw);
      assert.equal(context.schemaVersion, 3);
      assert.equal(context.acpSessionId, acpSessionId);
      assert.equal(context.dataforgeSessionId, session.id);
      assert.equal(context.mode, item.expected);
      assert.equal(context.workspace, directory);
      assert.ok(context.turnId.startsWith('turn_'));
      assert.ok(context.bridgeUrl.startsWith('http://127.0.0.1:'));
      assert.doesNotMatch(raw, /secret-token|authToken|lockOwnerId/);
      assertPrivateMode(contextPath);
      turnIds.push(context.turnId);

      if (item.taskProfile === 'diag') {
        assert.match(context.taskPrompt, /数据任务诊断专家/);
        assert.match(context.outputContract, /现象、证据、根因假设/);
      } else if (item.taskProfile === 'analysis' && item.expected === 'code') {
        // 非 data 的历史/独立 analysis 仍由 Theia 注入通用分析提示。
        assert.match(context.taskPrompt, /数据分析助手/);
        assert.match(context.outputContract, /结论、支撑证据/);
      } else if (item.taskProfile === 'analysis' && item.expected === 'data') {
        // data 固定入口的工作流由 df-data-mode 提供，不能退回旧提示或重复注入。
        assert.equal(context.taskPrompt, undefined);
        assert.equal(context.outputContract, undefined);
        assert.deepEqual(context.datasource, item.datasource);
        assert.equal(context.publishVersion, 23);
      } else if (item.taskProfile === 'req-doc' || item.taskProfile === 'dw-dev') {
        // docs/code 的完整工作流和输出契约归对应插件。
        assert.equal(context.taskPrompt, undefined);
        assert.equal(context.outputContract, undefined);
      }

      if (index === 0) {
        const firstTurnId = context.turnId;
        (adapter as any).byEngineSession.delete(acpSessionId);
        const resumed = await adapter.prompt(session.id, {
          text: 'resume 后一轮',
          agent: 'docs-agent',
          taskProfile: 'req-doc',
          backend: { host: 'http://backend.test', authToken: 'new-secret-token' }
        });
        assert.equal(resumed.status, 'completed');
        const refreshed = JSON.parse(fs.readFileSync(contextPath, 'utf8'));
        assert.equal(refreshed.mode, 'docs');
        assert.equal(refreshed.workspace, directory);
        assert.notEqual(refreshed.turnId, firstTurnId);
        assert.doesNotMatch(fs.readFileSync(contextPath, 'utf8'), /new-secret-token/);
      }
    }

    assert.equal(new Set(turnIds).size, cases.length);
  } finally {
    await adapter.stop();
    store.flush();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
