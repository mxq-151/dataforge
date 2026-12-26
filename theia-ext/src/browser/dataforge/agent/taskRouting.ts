/**
 * 任务类型 → 引擎无关任务简报的纯函数映射。
 *
 * 开发助手只保留 docs/code 两种业务模式；数据探索固定 data-agent 的 analysis 轮次。
 * 元问题/寒暄回退到 generic 提示，不再映射到已下线的专用工作流。
 */
import type { TaskProfileId } from '../../../common/agent/tasks.js';
import { AGENTKIT_TASK_IDS, resolveAgentKitTask, routeTaskInput } from './task-routing';

export const TASK_PROFILE_BY_TASK: Record<string, TaskProfileId> = {
  [AGENTKIT_TASK_IDS.DOCS]: 'req-doc',
  [AGENTKIT_TASK_IDS.CODE]: 'dw-dev',
  [AGENTKIT_TASK_IDS.DATA]: 'analysis',
};

export function taskProfileFor(taskType: string | null | undefined, text: string): TaskProfileId {
  const task = resolveAgentKitTask(taskType);
  if (!task) return 'generic';
  const route = routeTaskInput(task, text);
  if (!route.command) return 'generic';
  return TASK_PROFILE_BY_TASK[task.id] ?? 'generic';
}
