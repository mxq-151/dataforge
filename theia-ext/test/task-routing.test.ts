import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENTKIT_TASK_IDS,
  normalizeTaskType,
  resolveAgentKitTask,
  resolveSupportedAgent,
  validateAgentKitTaskInput,
} from '../src/browser/dataforge/agent/task-routing.js';
import { taskProfileFor } from '../src/browser/dataforge/agent/taskRouting.js';

test('CODE 任务只校验文档路径 token，正文含 INSERT...SELECT 不应被当成路径穿越', async () => {
  const codeTask = resolveAgentKitTask(AGENTKIT_TASK_IDS.CODE)!;
  const ok = await validateAgentKitTaskInput(
    codeTask,
    'docs/olist/olist_数仓设计.md 请生成 DDL + INSERT...SELECT 并落盘',
    undefined,
  );
  assert.equal(ok.ok, true);
  const absolute = await validateAgentKitTaskInput(codeTask, '/etc/passwd 请生成代码', undefined);
  assert.equal(absolute.ok, false);
  const traversal = await validateAgentKitTaskInput(codeTask, '../secret/olist.md 请生成代码', undefined);
  assert.equal(traversal.ok, false);
});

test('任务路由：docs/code/data 分别对应 docs-agent/code-agent/data-agent，旧专用 ID 归一化不发送旧 agent', () => {
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.DOCS), 'docs-agent');
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.CODE), 'code-agent');
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.DATA), 'data-agent');
  for (const legacy of ['AGENT_ONTO', 'AGENT_TASK', 'AGENTKIT_ANALYSIS', 'onto-agent', 'task-agent']) {
    assert.equal(normalizeTaskType(legacy, AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.DOCS, legacy);
    assert.equal(resolveSupportedAgent(legacy, 'task-agent'), undefined, legacy);
    assert.equal(resolveAgentKitTask(legacy)?.id, AGENTKIT_TASK_IDS.DOCS);
  }
  for (const legacyData of ['AGENT_DATA', 'AGENTKIT_DATA', 'data-agent']) {
    assert.equal(normalizeTaskType(legacyData, AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DATA, legacyData);
    assert.equal(resolveAgentKitTask(legacyData)?.id, AGENTKIT_TASK_IDS.DATA, legacyData);
  }
  assert.equal(normalizeTaskType('not-a-task', AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.CODE);
  assert.equal(normalizeTaskType('not-a-task', 'bad-fallback'), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '最近销售如何'), 'analysis');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你好'), 'generic');
});

test('模块 agent 范围：数据探索仅智能问数，开发助手仅数仓设计与数据开发', async () => {
  const { AGENTKIT_TASKS } = await import('../src/browser/dataforge/agent/task-routing.js');
  const { DATA_EXPLORE_MODULE_ID, DEV_ASSISTANT_MODULE_ID, taskIdsForModule, normalizeTaskTypeForModule } = await import(
    '../src/browser/dataforge/agent/view-model.js'
  );
  assert.equal(AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DATA].label, '智能问数');
  assert.equal(AGENTKIT_TASKS[AGENTKIT_TASK_IDS.DOCS].label, '数仓设计');
  assert.equal(AGENTKIT_TASKS[AGENTKIT_TASK_IDS.CODE].label, '数据开发');
  assert.deepEqual(taskIdsForModule(DATA_EXPLORE_MODULE_ID), [AGENTKIT_TASK_IDS.DATA]);
  assert.deepEqual(taskIdsForModule(DEV_ASSISTANT_MODULE_ID), [AGENTKIT_TASK_IDS.DOCS, AGENTKIT_TASK_IDS.CODE]);
  // 旧持久化任务类型按模块收敛，不越界到模块外 agent。
  assert.equal(normalizeTaskTypeForModule(DEV_ASSISTANT_MODULE_ID, 'AGENT_DATA', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(normalizeTaskTypeForModule(DEV_ASSISTANT_MODULE_ID, 'AGENT_CODE', AGENTKIT_TASK_IDS.DOCS), AGENTKIT_TASK_IDS.CODE);
  assert.equal(normalizeTaskTypeForModule(DATA_EXPLORE_MODULE_ID, 'AGENT_CODE', AGENTKIT_TASK_IDS.DATA), AGENTKIT_TASK_IDS.DATA);
  assert.equal(normalizeTaskTypeForModule(DATA_EXPLORE_MODULE_ID, null, AGENTKIT_TASK_IDS.DATA), AGENTKIT_TASK_IDS.DATA);
});
