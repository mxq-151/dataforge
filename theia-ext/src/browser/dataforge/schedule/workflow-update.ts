/**
 * 更新调度工作流的统一入口：兼容 DolphinScheduler「已上线工作流不允许编辑」限制。
 *
 * DS 对 ONLINE 状态的工作流直接 update 会返回 `workflow definition ... does not allow edit`，
 * 必须先将工作流下线，更新后再按调用方期望的最终上线状态处理：
 * - 批量提交调度：最终状态取「保存后自动上线」勾选（release ? ONLINE : OFFLINE）；
 * - 单任务提交调度：保持更新前状态（更新前在线则更新后重新在线）。
 */
import type {
  DolphinSchedulerApi,
  DSWorkflowEdge,
  DSWorkflowGlobalParam,
  DSWorkflowTaskNode,
  ExecutionType
} from '../types/dolphinscheduler';
import { ReleaseState, parseReleaseState } from '../types/dolphinscheduler';

export interface WorkflowUpdatePayload {
  name: string;
  description: string;
  executionType: ExecutionType;
  timeout: number;
  globalParams: DSWorkflowGlobalParam[];
  nodes: DSWorkflowTaskNode[];
  edges: DSWorkflowEdge[];
  /** 更新完成后的目标上线状态：true=ONLINE / false=OFFLINE */
  release: boolean;
}

export interface WorkflowUpdateResult {
  /** 更新前工作流处于 ONLINE，已自动先下线再更新 */
  autoOfflined: boolean;
}

/** 更新调度工作流（已上线时先下线再更新，最终上线状态由 payload.release 决定） */
export async function updateWorkflowDefinition(
  api: DolphinSchedulerApi,
  projectCode: number,
  workflowCode: number,
  existing: { releaseState?: ReleaseState | string | number | null },
  payload: WorkflowUpdatePayload
): Promise<WorkflowUpdateResult> {
  const wasOnline = parseReleaseState(existing.releaseState) === ReleaseState.ONLINE;
  if (wasOnline) {
    const offlineRes = await api.workflowDefinition.release(projectCode, workflowCode, ReleaseState.OFFLINE);
    if (offlineRes.code !== 0) {
      throw new Error(offlineRes.msg || '工作流当前已上线且下线失败，无法更新');
    }
  }
  const res = await api.workflowDefinition.update(projectCode, workflowCode, payload);
  if (res.code !== 0) {
    throw new Error(res.msg || '更新工作流失败');
  }
  return { autoOfflined: wasOnline };
}
