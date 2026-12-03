/**
 * P4：归一化 AgentClient（REST + SSE）与视图模型 projection。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentClient } from '../src/browser/dataforge/agent/client.js';
import { toViewMessage } from '../src/browser/dataforge/agent/projection.js';

function startServer(): Promise<{ port: number; close: () => Promise<void>; sseClosed: Promise<void> }> {
  let closeSse: (() => void) | undefined;
  const sseClosed = new Promise<void>(resolve => {
    closeSse = resolve;
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/agent/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('id: 1\ndata: {"type":"heartbeat","at":1}\n\n');
      req.on('close', () => closeSse?.());
      return;
    }
    const json = (body: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/agent/engine' && req.method === 'GET') {
      return json({ engine: 'dsh', switching: false });
    }
    if (url.pathname === '/agent/engine' && req.method === 'POST') {
      return json({ ok: true, status: { kind: 'dsh', state: 'ready' } });
    }
    if (url.pathname === '/agent/sessions' && req.method === 'GET') {
      return json([{ id: 'ses_1', engine: 'dsh', title: 'a', directory: '/tmp', createdAt: 1, updatedAt: 2, status: 'idle' }]);
    }
    if (url.pathname === '/agent/sessions' && req.method === 'POST') {
      return json({ id: 'ses_2', engine: 'dsh', title: 'b', directory: '/tmp', createdAt: 1, updatedAt: 2, status: 'idle' });
    }
    if (url.pathname.endsWith('/messages')) {
      return json([]);
    }
    if (url.pathname.endsWith('/prompt')) {
      return json({ messageId: 'msg_1', status: 'completed' });
    }
    json({ error: 'not found' });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>(done => server.close(() => done())),
        sseClosed
      });
    });
  });
}

test('AgentClient：REST 调用与 SSE 连接', async () => {
  const server = await startServer();
  const client = new AgentClient({ baseUrl: `http://127.0.0.1:${server.port}` });
  const events: any[] = [];
  client.connect(event => events.push(event));
  try {
    assert.equal((await client.status()).engine, 'dsh');
    assert.equal((await client.switchEngine({ engine: 'dsh', model: { provider: 'deepseek', id: 'x' }, permissionMode: 'auto' })).ok, true);
    assert.equal((await client.listSessions())[0].id, 'ses_1');
    assert.equal((await client.createSession({ directory: '/tmp' })).id, 'ses_2');
    assert.equal((await client.prompt('ses_2', { text: 'hi' })).status, 'completed');
    for (let i = 0; i < 30 && events.length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(events.some(event => event.type === 'heartbeat'));
  } finally {
    client.disconnect();
    await server.close();
  }
});

test('projection：领域消息映射为视图模型', () => {
  const view = toViewMessage({
    id: 'msg_1',
    sessionId: 'ses_1',
    role: 'assistant',
    createdAt: 1,
    completedAt: 2,
    status: 'completed',
    model: { provider: 'deepseek', id: 'deepseek-flash' },
    tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 1, cacheWrite: 0 },
    parts: [
      { type: 'text', id: 'p1', sessionId: 'ses_1', messageId: 'msg_1', text: 'hello' },
      {
        type: 'tool',
        id: 'p2',
        sessionId: 'ses_1',
        messageId: 'msg_1',
        callId: 'call-1',
        name: 'read_file',
        input: { path: 'a' },
        status: 'completed',
        output: 'done'
      }
    ]
  });
  assert.equal(view.info.id, 'msg_1');
  assert.equal(view.info.role, 'assistant');
  assert.equal(view.parts[0].type, 'text');
  assert.equal((view.parts[0] as any).text, 'hello');
  assert.equal((view.parts[1] as any).tool, 'read_file');
  assert.equal((view.parts[1] as any).state.status, 'completed');
});

test('任务类型映射：AgentKit 任务 → 任务简报，寒暄回落到 generic', async () => {
  const { taskProfileFor, TASK_PROFILE_BY_TASK } = await import('../src/browser/dataforge/agent/taskRouting.js');
  const { AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/hooks/opencode/agentKitTasks.js');

  // 五个任务都被映射，没有漏项
  for (const taskId of Object.values(AGENTKIT_TASK_IDS)) {
    assert.ok(TASK_PROFILE_BY_TASK[taskId], `任务 ${taskId} 缺少简报映射`);
  }

  // 自由输入类任务：明确的分析问题走 analysis
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.ANALYSIS, '订单表最近 7 天分区是否完整'), 'analysis');
  // 寒暄不该套流程
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.ANALYSIS, '你好'), 'generic');
  // 业务名类任务：给了明确业务名才进流程，提问回落 generic
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.REQ_DOC, '业务名称：Olist 交易域'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.REQ_DOC, '你是谁？'), 'generic');
  // 未选任务
  assert.equal(taskProfileFor(undefined, '随便聊聊'), 'generic');
  assert.equal(taskProfileFor('NOT_A_TASK', '随便聊聊'), 'generic');
});

test('任务类型映射：AgentKit 任务 → 任务简报，寒暄回落到 generic', async () => {
  const { taskProfileFor, TASK_PROFILE_BY_TASK } = await import('../src/browser/dataforge/agent/taskRouting.js');
  const { AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/hooks/opencode/agentKitTasks.js');

  // 五个任务都被映射，没有漏项
  for (const taskId of Object.values(AGENTKIT_TASK_IDS)) {
    assert.ok(TASK_PROFILE_BY_TASK[taskId], `任务 ${taskId} 缺少简报映射`);
  }

  // 自由输入类任务：明确的分析问题走 analysis
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.ANALYSIS, '订单表最近 7 天分区是否完整'), 'analysis');
  // 寒暄不该套流程
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.ANALYSIS, '你好'), 'generic');
  // 业务名类任务：给了明确业务名才进流程，提问回落 generic
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.REQ_DOC, '业务名称：Olist 交易域'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.REQ_DOC, '你是谁？'), 'generic');
  // 未选任务
  assert.equal(taskProfileFor(undefined, '随便聊聊'), 'generic');
  assert.equal(taskProfileFor('NOT_A_TASK', '随便聊聊'), 'generic');
});
