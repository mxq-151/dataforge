/**
 * P4：归一化 AgentClient（REST + SSE）与视图模型 projection。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentClient } from '../src/browser/dataforge/agent/client.js';
import { toViewMessage, attachParentTurns } from '../src/browser/dataforge/agent/projection.js';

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
        output: 'done',
        metadata: { dispatchId: 'dispatch_1', childSessionId: 'child_1', role: 'child' }
      }
    ]
  });
  assert.equal(view.info.id, 'msg_1');
  assert.equal(view.info.role, 'assistant');
  assert.equal(view.parts[0].type, 'text');
  assert.equal((view.parts[0] as any).text, 'hello');
  assert.equal((view.parts[1] as any).tool, 'read_file');
  assert.equal((view.parts[1] as any).state.status, 'completed');
  assert.deepEqual((view.parts[1] as any).state.metadata, {
    dispatchId: 'dispatch_1', childSessionId: 'child_1', role: 'child'
  });
});

test('工具行摘要：业务名称、路径、子 Agent 与长指令收敛为单行摘要', async () => {
  const { toolDisplayName, summarizeToolInput, agentDisplayName, isSubagentTool } = await import(
    '../src/browser/dataforge/components/ai/parts/tool-presentation.js'
  );
  assert.equal(toolDisplayName('docs-design-validate'), '校验设计模型');
  assert.equal(toolDisplayName('unknown_business_tool'), '工具调用');
  assert.equal(agentDisplayName('job-developer'), '作业开发');
  assert.equal(isSubagentTool('code-dispatch'), true);
  assert.equal(
    summarizeToolInput('code-write', { files: [{ path: 'sqls/dwd/order.sql' }] }),
    'sqls/dwd/order.sql'
  );
  assert.equal(summarizeToolInput('code-check', { files: [{ path: 'a.sql' }, { path: 'b.sql' }] }), '检查 2 个文件');
  assert.match(summarizeToolInput('code-plan', { tables: [{}, {}], metrics: [{}] }), /2 张表/);
  assert.match(summarizeToolInput('code-dispatch', {
    agentId: 'req-reviewer', instruction: '第一行任务\n第二行不应出现在摘要'
  }), /需求审查 · 第一行任务$/);
  assert.equal(summarizeToolInput('bash', { command: 'echo hello' }, {}), 'echo hello');
});

test('projection：parentID 透传与缺失时按时间兜底归属（否则回复不可见）', () => {
  const user = (id: string, created: number) =>
    toViewMessage({
      id, sessionId: 'ses_1', role: 'user', createdAt: created, completedAt: created, status: 'completed',
      parts: [{ type: 'text', id: `${id}:text:0`, sessionId: 'ses_1', messageId: id, text: id }]
    });
  const assistant = (id: string, created: number, parentId?: string) =>
    toViewMessage({
      id, sessionId: 'ses_1', role: 'assistant', parentId, createdAt: created, completedAt: created, status: 'completed',
      parts: [{ type: 'text', id: `${id}:text:0`, sessionId: 'ses_1', messageId: id, text: 'ok' }]
    });

  // 引擎透传的 parentID 必须进入视图模型
  assert.equal((assistant('a0', 11, 'u0').info as any).parentID, 'u0');

  // 缺失时：按 createdAt 归到最近的 user；乱序输入也不能归错轮次
  const entries = attachParentTurns([assistant('a2', 30), user('u1', 20), assistant('a1', 10), user('u0', 1)]);
  const byId = new Map(entries.map(entry => [entry.info.id, entry.info as any]));
  assert.equal(byId.get('a1').parentID, 'u0');
  assert.equal(byId.get('a2').parentID, 'u1');
  assert.equal(byId.get('u1').parentID, undefined, 'user 消息不应被写入 parentID');

  // 已有 parentID 的条目保持原引用，避免无谓重渲染
  const explicit = assistant('a3', 40, 'u1');
  assert.equal(attachParentTurns([user('u1', 20), explicit])[1], explicit);
  // 没有 user 可归属时保持原样，不伪造父子关系
  assert.equal((assistant('a4', 50).info as any).parentID, undefined);
  assert.equal((attachParentTurns([assistant('a4', 50)])[0].info as any).parentID, undefined);

  // 乐观用户消息被真实消息替换后，原先指向它的回复要重新归属到真实 user
  const reattached = attachParentTurns([user('u-real', 20), assistant('a5', 30, 'user-optimistic')]);
  assert.equal((reattached[1].info as any).parentID, 'u-real');
});

test('任务类型归一化：旧任务 ID 回退默认，合法值保持不变', async () => {
  const { normalizeTaskType, AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/agent/task-routing.js');
  assert.equal(normalizeTaskType('AGENTKIT_REQ_DOC', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType('opencode-write-req', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType(null, AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType(AGENTKIT_TASK_IDS.DATA, AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DATA);
});

test('任务类型映射：AgentKit 任务 → 任务简报，寒暄回落到 generic', async () => {
  const { taskProfileFor, TASK_PROFILE_BY_TASK } = await import('../src/browser/dataforge/agent/taskRouting.js');
  const { AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/agent/task-routing.js');

  // 五个任务都被映射，没有漏项
  for (const taskId of Object.values(AGENTKIT_TASK_IDS)) {
    assert.ok(TASK_PROFILE_BY_TASK[taskId], `任务 ${taskId} 缺少简报映射`);
  }

  // 自由输入类任务：明确的分析问题走 analysis
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '最近 30 天各区域销售额'), 'qa');
  // 寒暄不该套流程
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '你好'), 'generic');
  // 英文身份/能力问题同样不能当业务输入（who are you 曾触发 docs 全流程）
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'who are you'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'Who are you?'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'what can you do'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'introduce yourself'), 'generic');
  // 业务名类任务：给了明确业务名才进流程，提问回落 generic
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '业务名称：Olist 交易域'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你是谁？'), 'generic');
  // 未选任务
  assert.equal(taskProfileFor(undefined, '随便聊聊'), 'generic');
  assert.equal(taskProfileFor('NOT_A_TASK', '随便聊聊'), 'generic');
});

test('任务类型映射：AgentKit 任务 → 任务简报，寒暄回落到 generic', async () => {
  const { taskProfileFor, TASK_PROFILE_BY_TASK } = await import('../src/browser/dataforge/agent/taskRouting.js');
  const { AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/agent/task-routing.js');

  // 五个任务都被映射，没有漏项
  for (const taskId of Object.values(AGENTKIT_TASK_IDS)) {
    assert.ok(TASK_PROFILE_BY_TASK[taskId], `任务 ${taskId} 缺少简报映射`);
  }

  // 自由输入类任务：明确的分析问题走 analysis
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '最近 30 天各区域销售额'), 'qa');
  // 寒暄不该套流程
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '你好'), 'generic');
  // 业务名类任务：给了明确业务名才进流程，提问回落 generic
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '业务名称：Olist 交易域'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你是谁？'), 'generic');
  // 未选任务
  assert.equal(taskProfileFor(undefined, '随便聊聊'), 'generic');
  assert.equal(taskProfileFor('NOT_A_TASK', '随便聊聊'), 'generic');
});
