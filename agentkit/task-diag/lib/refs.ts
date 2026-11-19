/**
 * 后端 ref 映射（纯函数，可单测）。
 *
 * 从 diag-collect-logs 抽出来的原因：DS 任务日志曾经用 `target.taskName` 兜底 jobName，
 * 导致实例 132（data_read）的日志被标成 jobName=data_check。jobName 与 jobId 同时存在时，
 * jobId 才是唯一标识，禁止再用 target.taskName 推断任务名。
 */

export type RefSpec = { serviceType: string; dataTypeId: string }

export function backendRefsOf(
  spec: RefSpec,
  refs: Record<string, string>,
  taskName?: string,
): Record<string, string> {
  if (spec.serviceType === "ds") {
    const jobId = refs.taskInstanceId || refs.jobId
    // 有 jobId 时 jobId 唯一，不再用 target.taskName 兜底；否则会把同一工作流里的
    // 不同任务（data_read / data_check）标成同一个名字。
    const jobName = jobId ? refs.jobName : (refs.jobName || taskName)
    return {
      ...(jobId ? { jobId } : {}),
      ...(jobName ? { jobName } : {}),
      ...(refs.workflowInstanceId ? { workflowInstanceId: refs.workflowInstanceId } : {}),
      ...(refs.projectCode ? { projectCode: refs.projectCode } : {}),
    }
  }
  if (spec.dataTypeId !== "log.task") return { ...refs }

  const applicationId = refs.applicationId || refs.appId
  const jobIdAsApp = refs.jobId && /^application_\d+_\d+$/.test(refs.jobId) ? refs.jobId : undefined
  const taskId = refs.taskId || applicationId || jobIdAsApp
  const jobName = refs.jobName || taskName
  return {
    ...(taskId ? { taskId } : {}),
    ...(jobName ? { jobName } : {}),
  }
}
