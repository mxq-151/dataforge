// @ts-nocheck
/**
 * 任务级约束与任务简报：
 * - 读取宿主写入的任务简报（$DSH_HOME/dataforge-tasks/<sessionId>.json）；
 * - systemPrompt 注入任务简报；
 * - tools/pre-execute 按 TaskProfile 拦 df_* 工具；
 * - agent/turn-stopping 要求本体任务先提交规格。
 *
 * 简报的信任边界：文件由宿主进程（DshAdapter）在 `session/prompt` 之前写入，
 * 模型既读不到也不参与写入；插件只在工具注册/执行期读取，模型无法改判。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TaskContextFile {
  taskProfile: string;
  label?: string;
  systemPrompt: string;
  outputContract?: string;
  dataTools?: string[];
  context?: string;
}

export function taskDir(): string {
  return join(process.env.DSH_HOME || process.cwd(), 'dataforge-tasks');
}

export function readTask(sessionId: string): TaskContextFile | null {
  try {
    return JSON.parse(readFileSync(join(taskDir(), `${sessionId}.json`), 'utf8')) as TaskContextFile;
  } catch {
    return null;
  }
}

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

/** 插件内按 ACP session 隔离的轻量状态。 */
interface RunState {
  submittedSpec: unknown;
  submittedAt: number;
  denials: number;
  steers: number;
}

const runs = new Map<string, RunState>();

export function stateOf(sessionId: string): RunState {
  let state = runs.get(sessionId);
  if (!state) {
    state = { submittedSpec: null, submittedAt: 0, denials: 0, steers: 0 };
    runs.set(sessionId, state);
  }
  return state;
}

export function sessionIdOf(agent: unknown): string {
  const value = (agent as { session?: { id?: string } } | undefined)?.session?.id;
  return String(value ?? 'root');
}

export function registerGuard(ctx) {
  ctx.systemPrompt.section({
    name: 'dataforge:task',
    order: 2900,
    text: assembly => readTask(sessionIdOf(assembly?.agent))?.systemPrompt ?? ''
  });

  ctx.systemPrompt.context({
    name: 'dataforge:facts',
    order: 300,
    interpolate: false,
    text: assembly => readTask(sessionIdOf(assembly?.agent))?.context ?? ''
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!exec.name.startsWith('df_')) {
      return next();
    }
    const task = readTask(sessionIdOf(exec.agent));
    const allowed = task?.dataTools ?? [];
    if (allowed.length > 0 && !allowed.includes(exec.name)) {
      const state = stateOf(sessionIdOf(exec.agent));
      state.denials += 1;
      return {
        kind: 'deny',
        reason: `TASK-GATE: 当前任务「${task?.label ?? task?.taskProfile ?? '未指定'}」只允许 ${allowed.join(' / ')}（收到 ${exec.name}）。`
      };
    }
    return next();
  });

  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const task = readTask(sessionIdOf(agent));
    if (!task?.outputContract?.includes('df_submit_ontology_spec')) {
      return;
    }
    const state = stateOf(sessionIdOf(agent));
    if (state.submittedSpec || state.steers >= 2) {
      return;
    }
    state.steers += 1;
    agent.steer({
      role: 'user',
      id: `dataforge-spec-steer-${sessionIdOf(agent)}-${state.steers}`,
      content: [
        {
          type: 'text',
          text: 'TURN-BLOCKED: 本体建模任务还没有成功调用 df_submit_ontology_spec。请先提交包含 metrics/cleaning/quality/questions 的规格，再结束本轮。'
        }
      ],
      source: { kind: 'user' }
    });
  });
}
