import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENTKIT_TASK_IDS,
  normalizeTaskType,
  resolveAgentKitTask,
  resolveSupportedAgent,
} from '../src/browser/dataforge/agent/task-routing.js';
import { taskProfileFor } from '../src/browser/dataforge/agent/taskRouting.js';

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
