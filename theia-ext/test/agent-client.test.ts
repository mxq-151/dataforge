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
  }), /设计审查 · 第一行任务$/);
  assert.equal(summarizeToolInput('bash', { command: 'echo hello' }, {}), 'echo hello');
});

test('校验 SQL 入参拆分：SQL 单独输出，expectations 等参数另列', async () => {
  const { splitSqlToolInput } = await import(
    '../src/browser/dataforge/components/ai/parts/tool-presentation.js'
  );
  const sql = 'WITH seller_cat AS (\n  SELECT 1\n)\nSELECT * FROM seller_cat';
  const expectations = { timeRange: { from: '2017-01-01', boundary: 'start_inclusive_end_exclusive' } };
  const split = splitSqlToolInput({ sql, expectations, empty: {}, emptyList: [], nothing: null });
  assert.equal(split.sql, sql);
  assert.deepEqual(split.params, { expectations });
  assert.deepEqual(splitSqlToolInput({ sql: 'SELECT 1' }), { sql: 'SELECT 1', params: {} });
  assert.deepEqual(splitSqlToolInput(undefined), { sql: '', params: {} });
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

test('任务类型归一化：旧 ONTO/TASK/ANALYSIS ID 安全落到 docs，问数 ID 落到 DATA', async () => {
  const { normalizeTaskType, AGENTKIT_TASK_IDS } = await import('../src/browser/dataforge/agent/task-routing.js');
  const legacyIds = [
    'AGENT_ONTO', 'AGENT_TASK',
    'AGENTKIT_ONTO', 'AGENTKIT_TASK', 'AGENTKIT_ANALYSIS',
    'onto-agent', 'task-agent'
  ];
  for (const legacyId of legacyIds) {
    assert.equal(normalizeTaskType(legacyId, AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.DOCS, legacyId);
  }
  for (const dataId of ['AGENT_DATA', 'AGENTKIT_DATA', 'data-agent']) {
    assert.equal(normalizeTaskType(dataId, AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.DATA, dataId);
  }
  assert.equal(normalizeTaskType('AGENTKIT_REQ_DOC', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType('opencode-write-req', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType(null, AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType('NOT_A_TASK', AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.CODE);
  assert.equal(normalizeTaskType('NOT_A_TASK', 'BAD_DEFAULT'), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskType('toString', AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.CODE);
  assert.equal(normalizeTaskType('  ', AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.CODE);
});

test('任务路由：docs/code/data 对应三个 agent，旧 ID 归一化且模块内不越界', async () => {
  const { taskProfileFor, TASK_PROFILE_BY_TASK } = await import('../src/browser/dataforge/agent/taskRouting.js');
  const { AGENTKIT_TASK_IDS, AGENTKIT_TASKS, resolveSupportedAgent } = await import('../src/browser/dataforge/agent/task-routing.js');
  const { DEFAULT_TASK_TYPE_BY_MODULE, DATA_EXPLORE_MODULE_ID, DEV_ASSISTANT_MODULE_ID, taskIdsForModule, normalizeTaskTypeForModule } = await import(
    '../src/browser/dataforge/agent/view-model.js'
  );

  assert.deepEqual(Object.values(AGENTKIT_TASK_IDS), [
    AGENTKIT_TASK_IDS.DOCS,
    AGENTKIT_TASK_IDS.CODE,
    AGENTKIT_TASK_IDS.DATA
  ]);
  assert.equal(AGENTKIT_TASK_IDS.ONTO, AGENTKIT_TASK_IDS.DOCS);
  assert.equal(AGENTKIT_TASK_IDS.TASK, AGENTKIT_TASK_IDS.DOCS);
  assert.equal(AGENTKIT_TASK_IDS.DATA, 'AGENT_DATA');
  assert.deepEqual(Object.keys(AGENTKIT_TASKS).sort(), [
    AGENTKIT_TASK_IDS.CODE,
    AGENTKIT_TASK_IDS.DATA,
    AGENTKIT_TASK_IDS.DOCS
  ].sort());
  for (const taskId of [AGENTKIT_TASK_IDS.DOCS, AGENTKIT_TASK_IDS.CODE, AGENTKIT_TASK_IDS.DATA]) {
    assert.ok(TASK_PROFILE_BY_TASK[taskId], `任务 ${taskId} 缺少简报映射`);
  }
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.DOCS), 'docs-agent');
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.CODE), 'code-agent');
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.DATA), 'data-agent');
  for (const legacyId of ['AGENT_ONTO', 'AGENT_TASK', 'AGENTKIT_ANALYSIS']) {
    assert.equal(resolveSupportedAgent(legacyId), 'docs-agent', legacyId);
    assert.equal(resolveSupportedAgent(legacyId, 'task-agent'), undefined, legacyId);
  }
  assert.equal(resolveSupportedAgent('AGENT_DATA'), 'data-agent');
  assert.equal(resolveSupportedAgent('AGENT_DATA', 'task-agent'), undefined);
  assert.equal(taskProfileFor('AGENT_DATA', '最近 30 天各区域销售额'), 'analysis');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.CODE, '最近 30 天各区域销售额'), 'dw-dev');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你好'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'who are you'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'Who are you?'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'what can you do'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, 'introduce yourself'), 'generic');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '业务名称：Olist 交易域'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你是谁？'), 'generic');
  assert.equal(taskProfileFor(undefined, '随便聊聊'), 'generic');
  assert.equal(taskProfileFor('NOT_A_TASK', '随便聊聊'), 'generic');
  assert.equal(DEFAULT_TASK_TYPE_BY_MODULE[DATA_EXPLORE_MODULE_ID], AGENTKIT_TASK_IDS.DATA);
  assert.equal(DEFAULT_TASK_TYPE_BY_MODULE[DEV_ASSISTANT_MODULE_ID], AGENTKIT_TASK_IDS.DOCS);
  assert.deepEqual(taskIdsForModule(DATA_EXPLORE_MODULE_ID), [AGENTKIT_TASK_IDS.DATA]);
  assert.deepEqual(taskIdsForModule(DEV_ASSISTANT_MODULE_ID), [AGENTKIT_TASK_IDS.DOCS, AGENTKIT_TASK_IDS.CODE]);
  assert.equal(normalizeTaskTypeForModule(DEV_ASSISTANT_MODULE_ID, 'AGENT_DATA', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskTypeForModule(DATA_EXPLORE_MODULE_ID, 'AGENT_CODE', AGENTKIT_TASK_IDS.DATA), AGENTKIT_TASK_IDS.DATA);
});

test('诊断提示：保留日志上下文，但不宣称可调用旧调度工具或自动读取日志', async () => {
  const { buildDiagnosisPrompt } = await import('../src/browser/dataforge/views/schedule-management/diagnosis/taskDiagnosis.js');
  const prompt = buildDiagnosisPrompt({
    mode: 'error',
    task: {
      id: 42,
      name: 'orders_sync',
      taskType: 'SQL',
      projectName: '销售域',
      projectCode: 'sales',
      processInstanceId: 7,
      processInstanceName: 'orders_daily',
      processDefinitionName: 'orders',
      startTime: '2026-12-09 10:00:00',
      endTime: '',
      duration: '5m',
      retryTimes: 0,
      workerGroup: 'default'
    } as any,
    applicationId: null,
    logLineCount: 120
  });
  assert.ok(prompt.includes('共 120 行（本轮未自动附带正文）'));
  assert.ok(prompt.includes('不能直接调用调度系统或读取 applicationId 对应日志'));
  assert.ok(prompt.includes('明确请用户补充'));
  assert.doesNotMatch(prompt, /将使用 DS 任务实例日志|自行取证据|按任务智能诊断流程/);
});
