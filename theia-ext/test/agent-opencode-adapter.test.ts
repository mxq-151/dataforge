/**
 * P2 契约测试：OpencodeAdapter 通过 REST + SSE 消费 mock opencode。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEvent } from '../src/common/agent/domain.js';
import type { EngineRuntimeConfig } from '../src/common/agent/engine.js';
import { OpencodeAdapter } from '../src/node/agent/adapters/opencode.js';
import { TranscriptStore } from '../src/node/agent/store.js';

const MOCK_OPENCODE = String.raw`
const http = require('node:http');
const port = Number((process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || 4123);
const clients = new Set();
let assistantSeq = 0;

function sse(res, frame) {
  res.write('data: ' + JSON.stringify(frame) + '\n\n');
}
function broadcast(type, properties) {
  const frame = { directory: '/tmp/opencode-mock', payload: { id: 'evt-' + Date.now(), type, properties } };
  for (const res of clients) sse(res, frame);
}
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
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
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { healthy: true });
  if (req.method === 'GET' && url.pathname === '/global/event') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    sse(res, { directory: '/tmp/opencode-mock', payload: { id: 'evt-connected', type: 'server.connected', properties: {} } });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/session') {
    return json(res, 200, { id: 'ses_mock', title: 'mock', time: { created: Date.now(), updated: Date.now() } });
  }
  if (req.method === 'PATCH' && url.pathname.startsWith('/session/')) return json(res, 200, { id: 'ses_mock' });
  if (req.method === 'DELETE' && url.pathname.startsWith('/session/')) return json(res, 200, true);
  if (req.method === 'POST' && url.pathname.endsWith('/abort')) return json(res, 200, true);
  if (req.method === 'POST' && url.pathname.startsWith('/permission/')) return json(res, 200, true);
  if (req.method === 'GET' && url.pathname.endsWith('/message')) {
    return json(res, 200, []);
  }
  if (req.method === 'POST' && url.pathname.endsWith('/message')) {
    const messageId = 'msg_a_' + (++assistantSeq);
    const userMessageId = 'msg_u_' + assistantSeq;
    const now = Date.now();
    const textPart = { id: 'prt_text_' + assistantSeq, sessionID: 'ses_mock', messageID: messageId, type: 'text', text: 'Hello from opencode' };
    const toolPart = { id: 'prt_tool_' + assistantSeq, sessionID: 'ses_mock', messageID: messageId, type: 'tool', callID: 'call-1', tool: 'read_file',
      state: { status: 'completed', input: { path: 'a.sql' }, output: 'done', title: 'read_file', time: { start: now, end: now } } };
    const assistant = { id: messageId, sessionID: 'ses_mock', role: 'assistant', time: { created: now }, modelID: 'deepseek-flash', providerID: 'deepseek', finish: 'stop', tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } };
    const user = { id: userMessageId, sessionID: 'ses_mock', role: 'user', time: { created: now }, modelID: 'deepseek-flash', providerID: 'deepseek' };
    setTimeout(() => {
      broadcast('message.updated', { sessionID: 'ses_mock', info: user });
      broadcast('message.updated', { sessionID: 'ses_mock', info: { ...assistant, finish: undefined } });
      broadcast('message.part.delta', { sessionID: 'ses_mock', messageID: messageId, partID: textPart.id, field: 'text', delta: 'Hello ' });
      broadcast('message.part.delta', { sessionID: 'ses_mock', messageID: messageId, partID: textPart.id, field: 'text', delta: 'from opencode' });
      broadcast('message.part.updated', { sessionID: 'ses_mock', part: { ...toolPart, state: { ...toolPart.state, status: 'running', output: undefined } } });
      broadcast('message.part.updated', { sessionID: 'ses_mock', part: textPart });
      broadcast('message.part.updated', { sessionID: 'ses_mock', part: toolPart });
      broadcast('message.updated', { sessionID: 'ses_mock', info: assistant });
      broadcast('session.status', { sessionID: 'ses_mock', status: { type: 'idle' } });
    }, 5);
    return json(res, 200, { info: assistant, parts: [textPart, toolPart] });
  }
  json(res, 404, { error: 'not found' });
});
server.listen(port, '127.0.0.1', () => console.log('mock-opencode ready ' + port));
`;

function writeMock(): { wrapper: string; port: number } {
  const base = path.join(os.tmpdir(), `dataforge-opencode-${process.pid}-${Date.now()}`);
  fs.mkdirSync(base, { recursive: true });
  const script = path.join(base, 'mock-opencode.cjs');
  fs.writeFileSync(script, MOCK_OPENCODE);
  const wrapper = path.join(base, 'opencode-mock.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  return { wrapper, port: 4123 };
}

test('OpencodeAdapter：会话、流式文本、工具、历史与中断', async () => {
  const { wrapper, port } = writeMock();
  const store = new TranscriptStore();
  const adapter = new OpencodeAdapter({ store });
  const events: AgentEvent[] = [];
  adapter.subscribe(event => events.push(event));

  const config: EngineRuntimeConfig = {
    engine: 'opencode',
    model: { provider: 'deepseek', id: 'deepseek-flash', apiKey: 'mock' },
    permissionMode: 'auto',
    cwd: '/tmp/opencode-mock',
    engines: { opencode: { binPath: wrapper, port } }
  };

  try {
    const status = await adapter.start(config);
    assert.equal(status.state, 'ready');
    assert.equal(adapter.capabilities.agentPresets, true);
    await new Promise(resolve => setTimeout(resolve, 150));

    const session = await adapter.createSession({ title: '测试', directory: '/tmp/opencode-mock' });
    assert.equal(session.id, 'ses_mock');

    const result = await adapter.prompt(session.id, { text: '你好', agent: 'dw-orchestrator' });
    assert.equal(result.status, 'completed');
    await new Promise(resolve => setTimeout(resolve, 100));

    const messages = await adapter.getMessages(session.id);
    assert.ok(messages.length >= 1);
    const assistant = messages.find(message => message.role === 'assistant');
    assert.ok(assistant);
    const text = assistant!.parts.filter(part => part.type === 'text').map(part => part.text).join('');
    assert.equal(text, 'Hello from opencode');
    const tool = assistant!.parts.find(part => part.type === 'tool') as any;
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, 'done');

    assert.ok(events.some(event => event.type === 'part.delta'));
    assert.ok(events.some(event => event.type === 'part.updated'));
    assert.ok(events.some(event => event.type === 'session.status' && event.status === 'busy'));

    await adapter.interrupt(session.id);
    await adapter.setModel(session.id, { provider: 'deepseek', id: 'deepseek-v4-pro' });
    assert.equal((await adapter.getSession(session.id))?.model?.id, 'deepseek-v4-pro');
  } finally {
    await adapter.stop();
    fs.rmSync(path.dirname(wrapper), { recursive: true, force: true });
  }
});
