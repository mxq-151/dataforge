// @ts-nocheck
/**
 * 任务级约束：
 * - systemPrompt 注入任务简报；
 * - tools/pre-execute 按 TaskProfile 拦 df_* 工具；
 * - agent/turn-stopping 要求本体任务先提交规格。
 */
import { readTask } from '../lib/task';
import { sessionIdOf, stateOf } from '../lib/task-state';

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
