/**
 * 任务节点的「应用名称」（appName）口径。
 *
 * 背景：Spark / Flink / MapReduce 类任务在 DolphinScheduler 里有一个「应用名称」字段，
 * 它会作为 YARN / Spark 上的 Application 名出现。按 2026-11 的命名规则，
 * **YARN 应用名与调度任务名完全一致**（`{项目编码}_{中段}_{环境}_{类名}`），
 * 便于从 YARN 上的应用直接反查调度任务，不再额外拼项目/工作流前缀。
 *
 * 该值由提交入口（单文件 / 文件夹提交调度）派生后**只读**展示，不允许手改，
 * 避免同一条工作流里出现口径不一的应用名。
 */
import type { DSTaskType, DSWorkflowTaskNode } from '../types/dolphinscheduler';

/**
 * 表单里带「应用名称」项的任务类型。
 * 与 `views/schedule-management/components/task-configs/task-forms.tsx` 的
 * SparkForm / FlinkForm / MrForm（以及单文件提交调度的 TASK_TYPE_PARAMS_CONFIG）保持一致，
 * 这些表单新增/移除「应用名称」时必须同步维护这里。
 */
export const APP_NAME_TASK_TYPES: DSTaskType[] = ['SPARK', 'FLINK', 'MR'];

/** 该任务类型是否有「应用名称」项（没有则不做自动填充，也不应该写入该参数） */
export function taskTypeHasAppName(taskType: DSTaskType | string | null | undefined): boolean {
  return !!taskType && (APP_NAME_TASK_TYPES as string[]).includes(taskType);
}

/**
 * 生成任务节点的应用名称：**就是调度任务名本身**。
 *
 * 历史口径是 `{project}.{workflow}.{task}`，与「YARN 名称 = 调度任务名称」的新规则冲突，
 * 因此这里只去首尾空白，不再拼前缀。
 */
export function buildTaskAppName(parts: { task?: string | null }): string {
  return (parts.task ?? '').trim();
}

/**
 * 把应用名称写进单个任务节点的 taskParams（仅对带「应用名称」的任务类型生效）。
 * 返回**新**节点对象（不改原对象），值未变化时原样返回，便于在 setState / map 中安全使用。
 * taskParams 不是合法 JSON 时原样返回，不阻断保存链路。
 */
export function applyAppNameToNode(node: DSWorkflowTaskNode, taskName?: string | null): DSWorkflowTaskNode {
  if (!taskTypeHasAppName(node.taskType)) return node;

  let params: Record<string, unknown>;
  try {
    const parsed = JSON.parse(node.taskParams || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return node;
    params = parsed as Record<string, unknown>;
  } catch {
    return node;
  }

  const appName = buildTaskAppName({ task: taskName ?? node.name });
  if (!appName || params.appName === appName) return node;

  return { ...node, taskParams: JSON.stringify({ ...params, appName }) };
}

/** 批量版本：每个节点的应用名称取各自的任务名 */
export function applyAppNameToNodes(nodes: DSWorkflowTaskNode[]): DSWorkflowTaskNode[] {
  let changed = false;
  const next = nodes.map(node => {
    const updated = applyAppNameToNode(node);
    if (updated !== node) changed = true;
    return updated;
  });
  return changed ? next : nodes;
}
