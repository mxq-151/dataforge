/**
 * 任务类型 → 引擎无关任务简报的纯函数映射。
 *
 * 新任务 ID 只映射到既有 TaskProfileId，供 UI 展示与通用助手的系统提示使用；
 * 真正的流程在 agents-core 的智能体内。
 */
import type { TaskProfileId } from '../../../common/agent/tasks.js';
import { AGENTKIT_TASK_IDS, resolveAgentKitTask } from '../hooks/opencode/agentKitTasks';
import { routeTaskInput } from '../hooks/opencode/taskInputRouting';

export const TASK_PROFILE_BY_TASK: Record<string, TaskProfileId> = {
  [AGENTKIT_TASK_IDS.DOCS]: 'req-doc',
  [AGENTKIT_TASK_IDS.CODE]: 'dw-dev',
  [AGENTKIT_TASK_IDS.ONTO]: 'ontology',
  [AGENTKIT_TASK_IDS.TASK]: 'diag',
  [AGENTKIT_TASK_IDS.DATA]: 'qa',
};

export function taskProfileFor(taskType: string | null | undefined, text: string): TaskProfileId {
  const task = resolveAgentKitTask(taskType);
  if (!task) return 'generic';
  const route = routeTaskInput(task, text);
  if (!route.command) return 'generic';
  return TASK_PROFILE_BY_TASK[task.id] ?? 'generic';
}
