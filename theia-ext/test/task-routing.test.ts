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

test('任务路由只保留 docs/code，旧专用 ID 归一化到 docs 且不发送旧 agent', () => {
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.DOCS), 'docs-agent');
  assert.equal(resolveSupportedAgent(AGENTKIT_TASK_IDS.CODE), 'code-agent');
  for (const legacy of ['AGENT_ONTO', 'AGENT_TASK', 'AGENT_DATA', 'AGENTKIT_ANALYSIS', 'onto-agent', 'task-agent', 'data-agent']) {
    assert.equal(normalizeTaskType(legacy, AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.DOCS, legacy);
    assert.equal(resolveSupportedAgent(legacy, 'task-agent'), undefined, legacy);
    assert.equal(resolveAgentKitTask(legacy)?.id, AGENTKIT_TASK_IDS.DOCS);
  }
  assert.equal(normalizeTaskType('not-a-task', AGENTKIT_TASK_IDS.CODE), AGENTKIT_TASK_IDS.CODE);
  assert.equal(normalizeTaskType('not-a-task', 'bad-fallback'), AGENTKIT_TASK_IDS.DOCS);
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DATA, '最近销售如何'), 'req-doc');
  assert.equal(taskProfileFor(AGENTKIT_TASK_IDS.DOCS, '你好'), 'generic');
});
