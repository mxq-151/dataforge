/**
 * dsh 协议桥端到端测试：用一个真的 NDJSON-ACP 子进程（mock 引擎）驱动桥，
 * 验证前端 SDK 所依赖的 REST + SSE 契约与流式文本、目录隔离、工具审批。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AcpClient } from '../src/node/dsh/acp-client.js';
import { DshBridge } from '../src/node/dsh/bridge.js';
import { modelContextWindow, normalizeDshBaseUrl } from '../src/node/dsh-manager.js';

const MOCK_ACP = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
let sessionSeq = 0;
rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === 'initialize') return reply(id, { serverInfo: { name: 'mock-acp', version: '1' } });
  if (msg.method === 'session/new') {
    const sessionId = 'acp-' + (++sessionSeq);
    return reply(id, { sessionId, configOptions: [] });
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    if (process.env.MOCK_ACP_PERMISSION === '1') {
      send({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: {
        sessionId, toolCall: { toolCallId: 'call-1' },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }]
      }});
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'read_file', rawInput: { path: 'a.sql' } }
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } }
    }});
    send({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from dsh' } }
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
  if (msg.method === 'session/cancel' || msg.method === 'session/close') return reply(id, {});
  if (id !== undefined) reply(id, {});
});
`;

function writeMock(): string {
  const file = path.join(os.tmpdir(), `dataforge-mock-acp-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(file, MOCK_ACP);
  return file;
}

interface Harness {
  bridge: DshBridge;
  client: AcpClient;
  url: string;
  mockFile: string;
  close: () => Promise<void>;
}

async function startHarness(
  permissionMode: 'auto' | 'reject' | 'ask' = 'ask',
  askPermission = false,
  storePath?: string
): Promise<Harness> {
  const mockFile = writeMock();
  const bridge = new DshBridge({ port: 0, permissionMode, storePath });
  const port = await bridge.listen();
  const client = new AcpClient({
    command: process.execPath,
    args: [mockFile],
    env: askPermission ? { MOCK_ACP_PERMISSION: '1' } : {}
  });
  client.start();
  await client.request('initialize', { cwd: os.tmpdir(), provider: 'deepseek-official', model: 'mock-model' });
  bridge.attachClient(client);
  return {
    bridge,
    client,
    url: `http://127.0.0.1:${port}`,
    mockFile,
    close: async () => {
      await client.stop();
      await bridge.close();
      fs.rmSync(mockFile, { force: true });
    }
  };
}

interface SseReader {
  events: Array<Record<string, any>>;
  stop: () => void;
  waitFor: (predicate: (event: Record<string, any>) => boolean, ms?: number) => Promise<Record<string, any>>;
}

async function openEvents(url: string, directory: string): Promise<SseReader> {
  const controller = new AbortController();
  const response = await fetch(`${url}/global/event?directory=${encodeURIComponent(directory)}`, {
    signal: controller.signal
  });
  assert.equal(response.status, 200);
  const events: Array<Record<string, any>> = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const listeners = new Set<(event: Record<string, any>) => void>();

  void (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = frame.split('\n').find(line => line.startsWith('data:'));
          if (dataLine) {
            try {
              const event = JSON.parse(dataLine.slice(5).trim());
              events.push(event);
              for (const listener of listeners) listener(event);
            } catch {
              // 忽略非法帧
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // 主动 abort 属正常结束
    }
  })();

  return {
    events,
    stop: () => controller.abort(),
    waitFor: (predicate, ms = 4000) =>
      new Promise((resolve, reject) => {
        const existing = events.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`等待事件超时，已收到: ${events.map(e => e.payload?.type).join(',')}`)), ms);
        const listener = (event: Record<string, any>) => {
          if (predicate(event)) {
            clearTimeout(timer);
            listeners.delete(listener);
            resolve(event);
          }
        };
        listeners.add(listener);
      })
  };
}

async function createSession(url: string, directory: string): Promise<string> {
  const response = await fetch(`${url}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
    body: JSON.stringify({ title: '测试会话' })
  });
  assert.equal(response.status, 200);
  const session = (await response.json()) as { id: string; directory: string };
  assert.equal(session.directory, directory);
  return session.id;
}

test('dsh 桥：会话创建 + 流式对话 + SSE 事件', async () => {
  const harness = await startHarness();
  try {
    const directory = '/tmp/dataforge-dev-assistant';
    const sse = await openEvents(harness.url, directory);
    const sessionId = await createSession(harness.url, directory);
    await sse.waitFor(event => event.payload?.type === 'session.created');

    const response = await fetch(`${harness.url}/session/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
      body: JSON.stringify({ parts: [{ type: 'text', text: '帮我写一段 SQL' }], agent: 'dw-dev' })
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as { info: any; parts: any[] };
    assert.equal(result.info.role, 'assistant');
    assert.equal(result.info.finish, 'stop');
    const text = result.parts.filter(part => part.type === 'text').map(part => part.text).join('');
    assert.equal(text, 'Hello from dsh');

    await sse.waitFor(event => event.payload?.type === 'message.part.delta');
    await sse.waitFor(event => event.payload?.type === 'session.status' && event.payload.properties.status.type === 'busy');
    await sse.waitFor(event => event.payload?.type === 'session.idle');
    const tool = result.parts.find(part => part.type === 'tool');
    assert.ok(tool, '应包含工具调用 part');
    assert.equal(tool.state.status, 'completed');
    assert.equal(tool.state.output, 'done');

    const history = await (await fetch(`${harness.url}/session/${sessionId}/message?limit=50`)).json() as any[];
    assert.equal(history.length, 2);
    assert.equal(history[0].info.role, 'user');
    assert.equal(history[1].info.role, 'assistant');

    // 用户消息正文必须通过 part 事件到达前端，否则本地乐观消息被替换后正文消失。
    const userPart = sse.events.find(
      event =>
        event.payload?.type === 'message.part.updated' &&
        event.payload.properties.part?.messageID === history[0].info.id
    );
    assert.ok(userPart, '应推送用户消息的 text part');
    assert.equal(userPart.payload.properties.part.type, 'text');
    assert.equal(userPart.payload.properties.part.text, '帮我写一段 SQL');

    // agent/command 不能混进用户正文，避免模型误以为消息来自另一个 agent。
    const historyText = history[0].parts.map((part: any) => part.text).join('');
    assert.equal(historyText, '帮我写一段 SQL');
    sse.stop();
  } finally {
    await harness.close();
  }
});

test('dsh 桥：目录隔离（开发助手 / 数据探索互不串事件）', async () => {
  const harness = await startHarness();
  try {
    const devDir = '/tmp/dataforge-dev-assistant';
    const deDir = '/tmp/dataforge/individual/2026-12-04-001';
    const devEvents = await openEvents(harness.url, devDir);
    const deEvents = await openEvents(harness.url, deDir);
    const sessionId = await createSession(harness.url, deDir);

    await fetch(`${harness.url}/session/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(deDir) },
      body: JSON.stringify({ parts: [{ type: 'text', text: '统计近 7 天订单量' }] })
    });

    await deEvents.waitFor(event => event.payload?.type === 'session.idle');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.ok(deEvents.events.some(event => event.payload?.type === 'message.part.delta'));
    assert.ok(!devEvents.events.some(event => event.payload?.type === 'message.part.delta'));

    const devSessions = await (await fetch(`${harness.url}/session?directory=${encodeURIComponent(devDir)}`)).json() as any[];
    const deSessions = await (await fetch(`${harness.url}/session?directory=${encodeURIComponent(deDir)}`)).json() as any[];
    assert.equal(devSessions.length, 0);
    assert.equal(deSessions.length, 1);
    assert.equal(deSessions[0].id, sessionId);
    devEvents.stop();
    deEvents.stop();
  } finally {
    await harness.close();
  }
});

test('dsh 桥：工具审批请求可回复并回传 ACP', async () => {
  const harness = await startHarness('ask', true);
  try {
    const directory = '/tmp/dataforge-permission';
    const sse = await openEvents(harness.url, directory);
    const sessionId = await createSession(harness.url, directory);
    const prompt = fetch(`${harness.url}/session/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
      body: JSON.stringify({ parts: [{ type: 'text', text: '执行工具' }] })
    });
    const asked = await sse.waitFor(event => event.payload?.type === 'permission.asked');
    const requestId = asked.payload.properties.id as string;
    assert.ok(requestId);
    const reply = await fetch(`${harness.url}/permission/${requestId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reply: 'once' })
    });
    assert.equal(reply.status, 200);
    const result = (await (await prompt).json()) as any;
    assert.equal(result.info.finish, 'stop');
    await sse.waitFor(event => event.payload?.type === 'permission.replied');
    sse.stop();
  } finally {
    await harness.close();
  }
});

test('dsh 桥：/api/model 返回当前模型与 context 窗口', async () => {
  const bridge = new DshBridge({
    port: 0,
    model: 'deepseek-flash',
    providerId: 'deepseek',
    contextWindow: 1_000_000
  });
  const port = await bridge.listen();
  try {
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/model?directory=%2Ftmp%2Fproj`)).json()) as any;
    assert.equal(body.location.directory, '/tmp/proj');
    assert.deepEqual(body.data[0], {
      id: 'deepseek-flash',
      providerID: 'deepseek',
      name: 'deepseek-flash',
      limit: { context: 1_000_000 }
    });
  } finally {
    await bridge.close();
  }
});

test('dsh 模型路由：Base URL 归一化与中国区模型窗口', () => {
  assert.equal(normalizeDshBaseUrl(''), undefined);
  assert.equal(normalizeDshBaseUrl('api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://gateway.example.com/anthropic/v1/'), 'https://gateway.example.com/anthropic');
  assert.equal(normalizeDshBaseUrl('https://gateway.example.com/v1/chat/completions'), 'https://gateway.example.com');
  assert.equal(modelContextWindow('deepseek-flash'), 1_000_000);
  assert.equal(modelContextWindow('deepseek-v4-pro'), 1_000_000);
  assert.equal(modelContextWindow('deepseek-chat'), 128_000);
});

test('dsh 桥：会话与消息在重启后可恢复', async () => {
  const storePath = path.join(os.tmpdir(), `dataforge-bridge-store-${process.pid}-${Date.now()}.json`);
  const directory = '/tmp/dataforge-persistence';
  const first = await startHarness('ask', false, storePath);
  const sessionId = await createSession(first.url, directory);
  await fetch(`${first.url}/session/${sessionId}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
    body: JSON.stringify({ parts: [{ type: 'text', text: '重启前的消息' }] })
  });
  await first.close();

  const second = await startHarness('ask', false, storePath);
  try {
    const sessions = (await (await fetch(`${second.url}/session?directory=${encodeURIComponent(directory)}`)).json()) as any[];
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, sessionId);
    const history = (await (await fetch(`${second.url}/session/${sessionId}/message?limit=50`)).json()) as any[];
    assert.equal(history.length, 2);
    assert.equal(history[0].parts[0].text, '重启前的消息');

    // 重启后再次发送，应通过 session/resume 接续同一会话。
    const response = await fetch(`${second.url}/session/${sessionId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
      body: JSON.stringify({ parts: [{ type: 'text', text: '重启后的消息' }] })
    });
    assert.equal(response.status, 200);
    const result = (await response.json()) as any;
    assert.equal(result.info.finish, 'stop');
  } finally {
    await second.close();
    fs.rmSync(storePath, { force: true });
    fs.rmSync(`${storePath}.tmp`, { force: true });
  }
});

test('dsh 桥：ACP 未就绪时发送会等待 ready gate', async () => {
  const bridge = new DshBridge({ port: 0 });
  bridge.setReadyGate();
  const port = await bridge.listen();
  const url = `http://127.0.0.1:${port}`;
  const directory = '/tmp/dataforge-gate';
  const fake = {
    request: async (method: string) =>
      method === 'session/new' ? { sessionId: 'acp-gate' } : method === 'session/prompt' ? { stopReason: 'end_turn' } : {},
    onNotification: () => () => {},
    onRequest: () => () => {},
    onExit: () => () => {},
    lastStderr: '',
    process: undefined
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bridge.attachClient(fake as any);
  try {
    const session = (await (
      await fetch(`${url}/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
        body: JSON.stringify({ title: 'gate' })
      })
    ).json()) as any;

    const startedAt = Date.now();
    const pending = fetch(`${url}/session/${session.id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(directory) },
      body: JSON.stringify({ parts: [{ type: 'text', text: '等 gate' }] })
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    bridge.markReady();
    const response = await pending;
    assert.equal(response.status, 200);
    assert.ok(Date.now() - startedAt >= 250, 'prompt 应在 gate 放行后才返回');
  } finally {
    await bridge.close();
  }
});
