/**
 * 任务预设（preset）：由父进程写入的任务简报决定本轮可用的工具集。
 *
 * 载体的信任边界：
 * - 任务简报文件由宿主进程（DshAdapter）在 `session/prompt` 之前写入
 *   `$DSH_HOME/dataforge-tasks/<acpSessionId>.json`，模型既读不到也不参与写入；
 * - 文件按 ACP 会话 id 索引，用户在界面切换任务 = 父进程改写同一个文件；
 * - 插件只在工具注册期（每个模型 step 解析一次）读取，模型无法在对话里改判。
 *
 * 这与「session id 自带 df:<task> 前缀」等价，只是 id 由 dsh 生成、无法由客户端指定，
 * 所以用同样受信的旁路文件承载。
 */
import { readTask } from './task';

export interface TaskPreset {
  taskProfile: string;
  label: string;
  /** 本轮允许的 df_* 工具；空数组表示一个都不允许（通用对话/诊断） */
  dataTools: string[];
}

/** 会话没有任务简报时的兜底预设：通用对话，不给业务工具。 */
const GENERIC: TaskPreset = { taskProfile: 'generic', label: '通用对话', dataTools: [] };

/** 取 agent 的会话 id（tools 的 when 给的是 agent 本身，systemPrompt 给的是 assembly） */
export function sessionIdFrom(agent: unknown): string {
  const value =
    (agent as { session?: { id?: string }; id?: string } | undefined)?.session?.id ??
    (agent as { id?: string } | undefined)?.id;
  return String(value ?? 'root');
}

/** 读取该会话的任务预设。 */
export function presetOf(agent: unknown): TaskPreset {
  const task = readTask(sessionIdFrom(agent));
  if (!task) {
    return GENERIC;
  }
  return {
    taskProfile: task.taskProfile || 'generic',
    label: task.label || task.taskProfile || '通用对话',
    dataTools: Array.isArray(task.dataTools) ? task.dataTools : []
  };
}

/** 该预设是否允许某个具体工具。 */
export function presetAllows(preset: TaskPreset, toolName: string): boolean {
  return preset.dataTools.includes(toolName);
}
