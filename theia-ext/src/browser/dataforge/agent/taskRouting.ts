/**
 * 任务类型 → 任务简报（TaskProfile）的纯函数映射。
 *
 * 界面上的任务下拉仍然用 AgentKit 的任务 ID（opencode 模式下映射到 command + agent），
 * 在归一化链路上则只决定「这轮任务怎么做」，不改变引擎里的 agent。
 *
 * 单独抽出来是为了可单测：这里不依赖 React，也不发请求。
 */
import type { TaskProfileId } from '../../../common/agent/tasks.js';
import { AGENTKIT_TASK_IDS, resolveAgentKitTask } from '../hooks/opencode/agentKitTasks';
import { routeTaskInput } from '../hooks/opencode/taskInputRouting';

/** AgentKit 任务 ID → 引擎无关的任务简报 ID */
export const TASK_PROFILE_BY_TASK: Record<string, TaskProfileId> = {
  [AGENTKIT_TASK_IDS.REQ_DOC]: 'req-doc',
  [AGENTKIT_TASK_IDS.DW_DEV]: 'dw-dev',
  [AGENTKIT_TASK_IDS.DIAG]: 'diag',
  [AGENTKIT_TASK_IDS.ANALYSIS]: 'analysis',
  [AGENTKIT_TASK_IDS.QA]: 'qa'
};

/**
 * 解析本轮该用哪份任务简报。
 *
 * - 没选任务 → generic；
 * - 选的是「业务名类」任务但输入更像提问/寒暄 → generic（与发送前路由保持同一判定）；
 * - 其余按任务映射。
 */
export function taskProfileFor(taskType: string | null | undefined, text: string): TaskProfileId {
  const task = resolveAgentKitTask(taskType);
  if (!task) {
    return 'generic';
  }
  const route = routeTaskInput(task, text);
  if (!route.command) {
    return 'generic';
  }
  return TASK_PROFILE_BY_TASK[task.id] ?? 'generic';
}
