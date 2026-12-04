/**
 * opencode 2.4 v2 契约测试：Basic 鉴权、/api/info、REST + /api/event。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent } from '../src/common/agent/domain.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';
import { OpencodeAdapter } from '../src/node/agent/adapters/opencode.js';
import { TranscriptStore } from '../src/node/agent/store.js';
import { SidecarSupervisor } from '../src/node/agent/supervisor.js';
import { buildOpencodeLaunch, createOpencodeSpec, opencodeConfigContent } from '../src/node/agent/engines/opencode-spec.js';
import { getOpencodePassword } from '../src/node/agent/engines/opencode-connection.js';

const MOCK_OPENCODE = String.raw`
const http = require('node:http');
const port = Number((process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || 4123);
const password = process.env.OPENCODE_SERVER_PASSWORD || '';
const expectedAuth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
const mode = process.env.MOCK_MODE || 'v2';
const clients = new Set();
const requests = [];
let assistantSeq = 0;
let runDone = false;

function sse(res, frame) {
  res.write('data: ' + JSON.stringify(frame) + '\n\n');
}
function broadcast(type, data) {
  const frame = { id: 'evt-' + Date.now() + '-' + Math.random(), created: Date.now(), type,
    location: { directory: '/tmp/opencode-mock' }, data };
  for (const res of clients) sse(res, frame);
}
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(status === 204 ? undefined : JSON.stringify(body));
}
function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/__test/requests') return json(res, 200, requests);
  if (req.method === 'POST' && url.pathname === '/__test/permission') {
    broadcast('permission.asked', { id: 'req_1', sessionID: 'ses_mock', action: 'bash', resources: ['rm'] });
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && url.pathname === '/__test/form') {
    broadcast('form.created', { form: { id: 'frm_1', sessionID: 'ses_mock', fields: [
      { key: 'display', title: '显示方式', type: 'string',
        options: [ { label: '显示', value: 'actual' }, { label: '隐藏', value: 'hidden' } ] } ] } });
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/info') {
    if (mode === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>opencode web</body></html>');
    }
    if (mode === 'wrong-version') return json(res, 200, { version: '9.9.9', pid: 1 });
    if (req.headers.authorization !== expectedAuth) return json(res, 401, { error: 'unauthorized' });
    return json(res, 200, { version: '2.4.3', pid: process.pid, urls: [], paths: { tmp: '/tmp' } });
  }
  if (url.pathname.startsWith('/api/') && req.headers.authorization !== expectedAuth) {
    return json(res, 401, { error: 'unauthorized' });
  }
  const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : undefined;
  requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });

  if (req.method === 'GET' && url.pathname === '/api/event') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, { id: 'evt-connected', created: Date.now(), type: 'server.connected', data: {} });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/session') {
    const now = Date.now();
    return json(res, 200, { id: 'ses_mock', title: body.title || 'mock',
      location: { directory: body.location?.directory || '/tmp/opencode-mock' },
      model: body.model, time: { created: now, updated: now } });
  }
  if (req.method === 'GET' && url.pathname === '/api/session') {
    return json(res, 200, { data: [], cursor: {} });
  }
  if (req.method === 'PATCH' && /^\/api\/session\/[^/]+$/.test(url.pathname)) return json(res, 204);
  if (req.method === 'DELETE' && /^\/api\/session\/[^/]+$/.test(url.pathname)) return json(res, 204);
  if (req.method === 'POST' && url.pathname.endsWith('/interrupt')) return json(res, 200, { interrupted: true });
  if (req.method === 'POST' && url.pathname.endsWith('/model')) return json(res, 204);
  if (req.method === 'POST' && url.pathname.endsWith('/agent')) return json(res, 204);
  if (req.method === 'POST' && /\/permission\/[^/]+\/reply$/.test(url.pathname)) return json(res, 204);
  if (req.method === 'POST' && /\/form\/[^/]+\/reply$/.test(url.pathname)) return json(res, 204);
  if (req.method === 'POST' && /\/form\/[^/]+\/cancel$/.test(url.pathname)) return json(res, 204);
  if (req.method === 'POST' && url.pathname.endsWith('/wait')) {
    const started = Date.now();
    const timer = setInterval(() => {
      if (runDone || Date.now() - started > 3000) {
        clearInterval(timer);
        res.writeHead(204);
        res.end();
      }
    }, 5);
    return;
  }
  if (req.method === 'GET' && url.pathname.endsWith('/message')) {
    const cursor = url.searchParams.get('cursor');
    const now = Date.now();
    if (!cursor) {
      return json(res, 200, { data: [{ id: 'msg_u_1', type: 'user', text: '你好', time: { created: now } }], cursor: { next: 'page2' } });
    }
    if (cursor === 'page2') {
      const messageId = 'msg_a_1';
      const textPart = { type: 'text', text: 'Hello from opencode' };
      const reasoningPart = { type: 'reasoning', text: 'think' };
      const toolPart = { id: 'prt_tool', type: 'tool', name: 'read_file',
        state: { status: 'completed', input: { path: 'a.sql' }, content: [{ type: 'text', text: 'done' }] },
        time: { created: now, ran: now, completed: now } };
      const assistant = { id: messageId, type: 'assistant', agent: 'build',
        model: { providerID: 'deepseek', id: 'deepseek-flash' }, time: { created: now, completed: now },
        finish: 'stop', cost: 0.01, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 3 } },
        content: [reasoningPart, textPart, toolPart] };
      return json(res, 200, { data: [assistant], cursor: { next: 'page3' } });
    }
    // 模拟末页 next 仍非空；重复 cursor 必须让客户端停止，不能无限翻页。
    return json(res, 200, { data: [{ id: 'msg_idle_1', type: 'idle', outcome: 'succeeded', time: { created: now } }],
      cursor: { next: 'page3' } });
  }
  if (req.method === 'POST' && url.pathname.endsWith('/prompt')) {
    const assistantMessageId = 'msg_a_' + (++assistantSeq);
    runDone = false;
    setTimeout(() => {
      const sid = 'ses_mock';
      broadcast('session.execution.started', { sessionID: sid });
      broadcast('session.text.delta', { sessionID: sid, assistantMessageID: assistantMessageId, ordinal: 0, delta: 'Hello ' });
      broadcast('session.reasoning.delta', { sessionID: sid, assistantMessageID: assistantMessageId, ordinal: 0, delta: 'think' });
      broadcast('session.text.delta', { sessionID: sid, assistantMessageID: assistantMessageId, ordinal: 0, delta: 'from opencode' });
      broadcast('session.tool.input.started', { sessionID: sid, assistantMessageID: assistantMessageId, id: 'prt_tool', name: 'read_file' });
      broadcast('session.tool.called', { sessionID: sid, assistantMessageID: assistantMessageId, id: 'prt_tool', input: { path: 'a.sql' }, executed: true });
      broadcast('session.tool.success', { sessionID: sid, assistantMessageID: assistantMessageId, id: 'prt_tool',
        content: [{ type: 'text', text: 'done' }], executed: true });
      broadcast('session.execution.succeeded', { sessionID: sid });
      runDone = true;
    }, 10);
    return json(res, 200, { id: 'inbox_user_1', sessionID: 'ses_mock', type: 'user',
      time: { created: Date.now() }, payload: { text: body.text || '' }, delivery: 'now' });
  }
  json(res, 404, { error: 'not found', path: url.pathname });
});
server.listen(port, '127.0.0.1', () => console.log('mock-opencode ready ' + port));
`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('no port'));
      server.close(() => resolve(address.port));
    });
  });
}

async function writeMock(): Promise<{ wrapper: string; dir: string; port: number }> {
  const port = await freePort();
  const dir = path.join(os.tmpdir(), `dataforge-opencode-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'mock-opencode.cjs');
  fs.writeFileSync(script, MOCK_OPENCODE);
  const wrapper = path.join(dir, 'opencode-mock.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return { wrapper, dir, port };
}

function runtime(wrapper: string, port: number, cwd: string, extraEnv?: Record<string, string>): EngineRuntimeConfig {
  return {
    engine: 'opencode',
    model: { provider: 'deepseek', id: 'deepseek-flash', apiKey: 'mock' },
    permissionMode: 'auto',
    cwd,
    engines: { opencode: { binPath: wrapper, port, extraEnv } }
  };
}

async function requests(baseUrl: string): Promise<any[]> {
  const response = await fetch(`${baseUrl}/__test/requests`);
  return await response.json() as any[];
}

test('OpencodeAdapter：v2 会话、鉴权、流式文本、工具、分页历史、中断与审批', async () => {
  const mock = await writeMock();
  const store = new TranscriptStore();
  const adapter = new OpencodeAdapter({ store });
  const events: AgentEvent[] = [];
  adapter.subscribe(event => events.push(event));
  const config = runtime(mock.wrapper, mock.port, '/tmp/opencode-mock', { MOCK_MODE: 'v2' });
  const baseUrl = `http://127.0.0.1:${mock.port}`;

  try {
    const status = await adapter.start(config);
    assert.equal(status.state, 'ready');
    assert.equal(adapter.capabilities.agentPresets, true);
    assert.equal(adapter.capabilities.todos, false);
    const password = getOpencodePassword(baseUrl);
    assert.ok(password && password.length >= 24);
    assert.equal(JSON.stringify(status).includes(password), false);
    const logs = (adapter as any).supervisor.logs('opencode').join('\n');
    assert.equal(logs.includes(password), false);

    const unauthorized = await fetch(`${baseUrl}/api/info`);
    assert.equal(unauthorized.status, 401);

    await new Promise(resolve => setTimeout(resolve, 80));
    const session = await adapter.createSession({ title: '测试', directory: '/tmp/opencode-mock' });
    assert.equal(session.id, 'ses_mock');
    const afterCreate = await requests(baseUrl);
    const create = afterCreate.find(item => item.method === 'POST' && item.path === '/api/session');
    assert.deepEqual(create.body.model, { providerID: 'deepseek', id: 'deepseek-flash' });
    assert.deepEqual(create.body.location, { directory: '/tmp/opencode-mock' });

    const result = await adapter.prompt(session.id, { text: '你好', agent: 'dw-orchestrator' });
    assert.equal(result.status, 'completed');
    assert.equal(result.messageId, 'msg_a_1');

    const messages = await adapter.getMessages(session.id);
    assert.ok(messages.some(message => message.role === 'user'));
    const assistant = messages.find(message => message.role === 'assistant');
    assert.ok(assistant);
    assert.equal(assistant!.status, 'completed');
    assert.equal(assistant!.tokens?.cacheRead, 2);
    const text = assistant!.parts.filter(part => part.type === 'text').map(part => part.text).join('');
    assert.equal(text, 'Hello from opencode');
    assert.ok(assistant!.parts.some(part => part.type === 'reasoning'));
    const tool = assistant!.parts.find(part => part.type === 'tool') as any;
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, 'done');

    const afterHistory = await requests(baseUrl);
    const messageRequests = afterHistory.filter(item => item.method === 'GET' && item.path.endsWith('/message'));
    assert.equal(messageRequests[0].query.order, 'asc');
    assert.ok(messageRequests.some(item => item.query.cursor === 'page2'), '必须请求 cursor.next 第二页');
    assert.ok(messageRequests.filter(item => item.query.cursor === 'page3').length <= 2, '单次分页不得因重复 cursor 无限循环；事件与收尾最多各刷新一次');
    const prompt = afterHistory.find(item => item.method === 'POST' && item.path.endsWith('/prompt'));
    assert.ok(prompt);
    assert.equal(afterHistory.some(item => item.path.endsWith('/message') && item.method === 'POST'), false);
    assert.ok(afterHistory.some(item => item.method === 'POST' && item.path.endsWith('/wait')));

    assert.ok(events.some(event => event.type === 'part.delta'));
    assert.ok(events.some(event => event.type === 'part.updated'));
    assert.ok(events.some(event => event.type === 'session.status' && event.status === 'busy'));
    assert.equal(events.some(event => JSON.stringify(event).includes(password)), false);

    await fetch(`${baseUrl}/__test/permission`, { method: 'POST' });
    await new Promise(resolve => setTimeout(resolve, 50));
    await adapter.respondPermission('req_1', 'once');
    const afterPermission = await requests(baseUrl);
    const reply = afterPermission.find(item => item.path.endsWith('/permission/req_1/reply'));
    assert.equal(reply.path, '/api/session/ses_mock/permission/req_1/reply');
    assert.deepEqual(reply.body, { decision: 'once' });

    // form/question：事件保留 option.value，reply 提交 value，取消走 cancel 端点。
    await fetch(`${baseUrl}/__test/form`, { method: 'POST' });
    await new Promise(resolve => setTimeout(resolve, 50));
    const question = events.find(
      event => event.type === 'question.requested' && (event as any).request?.id === 'frm_1'
    ) as any;
    assert.ok(question, '应发出 question.requested');
    assert.equal(question.request.questions[0].options[0].label, '显示');
    assert.equal(question.request.questions[0].options[0].value, 'actual', 'form 事件不得丢弃 option.value');

    await adapter.respondQuestion('frm_1', [['显示']]);
    const afterForm = await requests(baseUrl);
    const formReply = afterForm.find(item => item.path.endsWith('/form/frm_1/reply'));
    assert.ok(formReply, '回答必须提交到 form reply 端点');
    assert.deepEqual(formReply.body, { answer: { display: 'actual' } }, 'label 必须映射为 option.value 提交');

    await fetch(`${baseUrl}/__test/form`, { method: 'POST' });
    await new Promise(resolve => setTimeout(resolve, 50));
    await adapter.respondQuestion('frm_1', [], true);
    const afterCancel = await requests(baseUrl);
    assert.ok(afterCancel.some(item => item.path.endsWith('/form/frm_1/cancel')), '取消必须调用 form cancel 端点');
    assert.equal(afterCancel.filter(item => item.path.endsWith('/form/frm_1/reply')).length, 1, '取消不得误用 reply');

    await adapter.interrupt(session.id);
    const afterInterrupt = await requests(baseUrl);
    assert.ok(afterInterrupt.some(item => item.method === 'POST' && item.path === '/api/session/ses_mock/interrupt'));

    await adapter.setModel(session.id, { provider: 'deepseek', id: 'deepseek-v4-pro' });
    assert.equal((await adapter.getSession(session.id))?.model?.id, 'deepseek-v4-pro');
    const afterModel = await requests(baseUrl);
    assert.deepEqual(afterModel.at(-1).body.model, { providerID: 'deepseek', id: 'deepseek-v4-pro' });
  } finally {
    await adapter.stop();
    fs.rmSync(mock.dir, { recursive: true, force: true });
  }
});

for (const mode of ['html', 'wrong-version'] as const) {
  test(`opencode readiness：${mode} 的 /api/info 不得就绪`, async () => {
    const mock = await writeMock();
    const config = runtime(mock.wrapper, mock.port, '/tmp/opencode-mock', { MOCK_MODE: mode });
    const supervisor = new SidecarSupervisor();
    try {
      const spec = createOpencodeSpec(config);
      spec.readiness = { ...spec.readiness, timeoutMs: 250, intervalMs: 40 } as typeof spec.readiness;
      const status = await supervisor.start(spec, config);
      assert.equal(status.state, 'failed');
      assert.match(status.lastError ?? '', /就绪超时/);
    } finally {
      await supervisor.stop('opencode');
      fs.rmSync(mock.dir, { recursive: true, force: true });
    }
  });
}

test('buildOpencodeLaunch：随机密码、权限、provider 与用户 kit config dir', async () => {
  const mock = await writeMock();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-oc-cwd-'));
  try {
    const config = runtime(mock.wrapper, mock.port + 1000, cwd);
    const launch = buildOpencodeLaunch(config)!;
    assert.ok(launch.env.OPENCODE_SERVER_PASSWORD);
    assert.notEqual(launch.env.OPENCODE_SERVER_PASSWORD, config.model.apiKey);
    assert.equal(launch.env.OPENCODE_CONFIG_DIR, path.join(os.homedir(), '.dataforge', 'agents'));
    assert.equal(launch.cwd, cwd);
    const content = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!);
    assert.equal(content.permissions.at(-2).action, 'execute');
    assert.equal(content.permissions.at(-2).effect, 'deny');
    assert.equal(content.permission, undefined);
    assert.equal(content.providers.deepseek.settings.apiKey, 'mock');

    const custom = opencodeConfigContent({ ...config, model: { provider: 'probe', id: 'probe-model', baseUrl: 'http://127.0.0.1:9/v1' } });
    assert.equal((custom.providers as any).probe.package, '@ai-sdk/openai-compatible');
    assert.equal((custom.providers as any).probe.settings.baseURL, 'http://127.0.0.1:9/v1');

    const overridden = buildOpencodeLaunch({
      ...config,
      engines: { opencode: { binPath: mock.wrapper, port: mock.port + 1000, extraEnv: { OPENCODE_CONFIG_DIR: '/custom/agents' } } }
    })!;
    assert.equal(overridden.env.OPENCODE_CONFIG_DIR, '/custom/agents');
  } finally {
    fs.rmSync(mock.dir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
