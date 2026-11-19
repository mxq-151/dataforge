/**
 * DS 实例列表归一化与「生产任务 → 实例」确定性匹配（纯函数，可单测）。
 *
 * 真实案例：Marquez producer `order_producer` 没有 taskInstanceId，只有
 * startedAt/endedAt；DS 实例名是 `produce_orders`。按名字查不到，只能按
 * 失败时间窗检索后，用 endTime 与 producer.endedAt 最接近来对齐。
 */
export type RawInstance = {
  mode?: string
  taskInstanceId?: string | number
  taskName?: string
  taskType?: string
  workflowName?: string
  workflowInstanceName?: string
  workflowInstanceId?: string | number
  workflowDefinitionCode?: string | number
  workflowDefinitionName?: string
  state?: string
  startTime?: string
  endTime?: string
  duration?: string
  durationMs?: number
  taskCode?: string | number
  projectCode?: string | number
  host?: string
  applicationId?: string
}

export type NormalizedInstance = {
  mode: string | null
  taskInstanceId: string | null
  taskName: string | null
  taskType: string | null
  workflowName: string | null
  workflowInstanceName: string | null
  workflowInstanceId: string | null
  workflowDefinitionCode: string | null
  workflowDefinitionName: string | null
  state: string | null
  startTime: string | null
  endTime: string | null
  duration: string | null
  durationMs: number | null
  taskCode: string | null
  projectCode: string | null
  host: string | null
  applicationId: string | null
}

const VALIDATOR_NAME = /check|validate|validator|quality|\bgate\b|audit/i

function text(value: unknown): string | null {
  return value === undefined || value === null || value === "" ? null : String(value)
}

export function normalizeInstances(items: RawInstance[] | undefined): NormalizedInstance[] {
  return (items ?? []).map((item) => ({
    mode: text(item.mode),
    taskInstanceId: text(item.taskInstanceId),
    taskName: text(item.taskName),
    taskType: text(item.taskType),
    workflowName: text(item.workflowName),
    workflowInstanceName: text(item.workflowInstanceName),
    workflowInstanceId: text(item.workflowInstanceId),
    workflowDefinitionCode: text(item.workflowDefinitionCode),
    workflowDefinitionName: text(item.workflowDefinitionName),
    state: text(item.state),
    startTime: text(item.startTime),
    endTime: text(item.endTime),
    duration: text(item.duration),
    durationMs: item.durationMs === undefined || item.durationMs === null ? null : item.durationMs,
    taskCode: text(item.taskCode),
    projectCode: text(item.projectCode),
    host: text(item.host),
    applicationId: text(item.applicationId),
  }))
}

export type InstanceMatch = {
  instance: NormalizedInstance
  deltaMs: number | null
}

/**
 * 按 producer 的 endedAt 选最接近的 DS 任务实例。
 * - 默认排除校验器任务（否则会选中失败的下游 data_check）；
 * - endTime 缺失的实例不参与时间匹配；全部缺失时返回 null，交由调用方补证。
 *
 * 时区前提：DS 返回的 startTime/endTime 是无时区的服务器本地时间，而 Marquez 的
 * endedAt 是 UTC ISO。这里按运行机本地时区解析前者，因此要求诊断进程与 DS 同处
 * 一个时区（当前同机部署成立）。跨时区部署时需后端补 epoch 或显式偏移量。
 */
export function matchProducerInstance(
  items: NormalizedInstance[],
  input: { producerEndedAt: string; excludePattern?: RegExp },
): InstanceMatch | null {
  const target = Date.parse(input.producerEndedAt)
  if (!Number.isFinite(target)) return null
  const exclude = input.excludePattern ?? VALIDATOR_NAME
  const candidates = items
    .filter((item) => !(item.taskName && exclude.test(item.taskName)))
    .filter((item) => item.endTime && Number.isFinite(Date.parse(item.endTime)))
  if (candidates.length === 0) return null

  let best: InstanceMatch | null = null
  for (const item of candidates) {
    const deltaMs = Math.abs(Date.parse(item.endTime as string) - target)
    if (!best || deltaMs < (best.deltaMs ?? Number.POSITIVE_INFINITY)) {
      best = { instance: item, deltaMs }
    }
  }
  return best
}
