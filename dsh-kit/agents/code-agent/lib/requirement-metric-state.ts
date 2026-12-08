/**
 * code-load-doc 从已验证需求模型生成的 run 级指标状态。
 * 本模块不含 Markdown/正则提取；旧 doc-metrics 仅为 Task 9 前的显式测试导入器。
 */
export interface MetricChangeSet {
  added: string[]
  changed: string[]
  removed: string[]
  unchanged: string[]
  deleted: string[]
  adjusted: string[]
}

export interface DocMetricState {
  active: Set<string>
  deleted: Set<string>
  adjusted: Set<string>
  changes: MetricChangeSet
}

const cache = new Map<string, DocMetricState>()

export const EMPTY_METRIC_CHANGES: MetricChangeSet = {
  added: [],
  changed: [],
  removed: [],
  unchanged: [],
  deleted: [],
  adjusted: [],
}

export function resetDocMetrics(sessionId: string): void {
  cache.delete(sessionId)
}

/** 兼容旧调用：只登记生效编码，清空增量状态。 */
export function setDocMetrics(sessionId: string, codes: readonly string[]): Set<string> {
  const active = new Set(codes.map((code) => code.trim().toUpperCase()).filter(Boolean))
  cache.set(sessionId, { active, deleted: new Set(), adjusted: new Set(), changes: { ...EMPTY_METRIC_CHANGES } })
  return active
}

export function setDocMetricState(sessionId: string, state: DocMetricState): Set<string> {
  cache.set(sessionId, state)
  return state.active
}

export function getDocMetrics(sessionId: string): Set<string> | undefined {
  return cache.get(sessionId)?.active
}

export function getDocMetricState(sessionId: string): DocMetricState | undefined {
  return cache.get(sessionId)
}

export function getMetricChanges(sessionId: string): MetricChangeSet | undefined {
  return cache.get(sessionId)?.changes
}
