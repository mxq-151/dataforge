/**
 * dataforge-server `POST /api/telemetry/v1/**` 的响应契约与调用出口。
 *
 * 当前服务端（2026-11-16 telemetry 重组后）有四个查询端点：
 * - `metrics/query`：instant / range / catalog，目录里新增 `metricSemantics[]` 与 `warnings[]`；
 * - `logs/query`：data / catalog，支持 log.service / log.task；
 * - `exceptions/query`：引擎结构化异常摘要（当前 Flink）；
 * - `metadata/query`：version / config / both / metrics / targets，响应外壳是
 *   `MetadataQueryResponse`（`targets` + `providers`，不是 `backend`）。
 *
 * metrics / logs / exceptions 共用 `{ outcome, retryable, backend, data, error, meta }`；
 * metadata 的外壳字段略有差异，但 `data` / `error` / `meta` 语义一致。把「非 ok 一律带
 * typed code + requirements」的判断收敛在这里，避免各工具各写一遍后语义漂移。
 *
 * 契约来源：dataforge-server `docs/任务诊断取数接口设计-v2-2026-11-15.md` 与
 * `docs/telemetry-模块重组方案-2026-11-16.md` 第 9–13 节。
 */
import { CODES } from "./constants"
import { diagError, requestJson } from "./http"

export type TelemetryOutcome = "ok" | "unavailable" | "not_implemented" | "failed"

export type RequirementView = {
  kind?: string
  key?: string
  description?: string
}

export type BackendWarningView = {
  code?: string
  message?: string
}

export type BackendSkipView = {
  backendId?: string
  backendType?: string
  code?: string
  reason?: string
}

export type BackendAttemptView = {
  backendId?: string
  backendType?: string
  code?: string
  elapsedMs?: number
  retryable?: boolean
}

export type BackendView = {
  selected?: {
    backendId?: string
    backendType?: string
    queryMode?: string
    fallback?: boolean
  } | null
  preferred?: string | null
  fallback?: boolean
  skipped?: BackendSkipView[]
  attempts?: BackendAttemptView[]
  candidates?: unknown[]
}

export type MetaView = {
  elapsedMs?: number
  partial?: boolean
  degraded?: boolean
  warnings?: BackendWarningView[]
  retryAfterMs?: number | null
  collectedAt?: string | null
  cursor?: string | null
  truncated?: boolean
  scan?: { files?: number; bytes?: number; lines?: number; matched?: number } | null
}

export type ErrorView = {
  code?: string
  message?: string
  requirements?: RequirementView[]
}

export type TelemetryResponse<T> = {
  outcome: TelemetryOutcome
  retryable?: boolean
  target?: { serviceType?: string; componentId?: string; hostId?: string } | null
  mode?: string
  backend?: BackendView | null
  data?: T | null
  error?: ErrorView | null
  meta?: MetaView | null
}

/** 发起一次 v1 POST；只做外壳校验，不把非 ok 当成异常（交给调用方映射成 D10/D09）。 */
export async function telemetryQuery<T>(
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<TelemetryResponse<T>> {
  const response = await requestJson<TelemetryResponse<T>>(path, {
    method: "POST",
    body,
    timeoutMs,
  })
  if (!response || typeof response !== "object" || typeof response.outcome !== "string") {
    throw diagError(CODES.API_UNAVAILABLE, `${path} 响应不是 telemetry v1 外壳`)
  }
  return response
}

/** 把 error.requirements 转成可读字符串数组；不可用时不允许为空。 */
export function requirementTexts(error?: ErrorView | null): string[] {
  const items = error?.requirements ?? []
  const texts = items
    .map((item) => {
      const key = item.key ? `${item.key}: ` : ""
      const description = item.description || item.kind || ""
      return `${key}${description}`.trim()
    })
    .filter((item) => item.length > 0)
  // 后端部分错误只给 message（例如「未配置 local-disk 实例（配置键 ...）」），
  // 不能因此让 requirements 变成空数组；message 本身就是可执行的补齐项。
  if (texts.length === 0 && error?.message) return [error.message]
  return texts
}

export function warningTexts(meta?: MetaView | null): string[] {
  return (meta?.warnings ?? [])
    .map((item) => [item.code, item.message].filter(Boolean).join(": "))
    .filter((item) => item.length > 0)
}

export type TelemetryFailure = {
  outcome: Exclude<TelemetryOutcome, "ok">
  code: string
  message: string
  requirements: string[]
  retryable: boolean
  backend: BackendView | null
}

/** 非 ok 结果统一成可上报的失败描述；ok 返回 null。 */
export function failureOf<T>(
  response: {
    outcome: TelemetryOutcome
    error?: ErrorView | null
    retryable?: boolean
    backend?: BackendView | null
  },
): TelemetryFailure | null {
  if (response.outcome === "ok") return null
  return {
    outcome: response.outcome,
    code: response.error?.code || response.outcome,
    message: response.error?.message || `telemetry 返回 ${response.outcome}`,
    requirements: requirementTexts(response.error),
    retryable: Boolean(response.retryable),
    backend: response.backend ?? null,
  }
}

export function isUnavailableFailure(failure: TelemetryFailure): boolean {
  return failure.outcome === "unavailable" || failure.outcome === "not_implemented"
}

// ── 目录 ────────────────────────────────────────────────────────────────
export type BackendBindingView = {
  backendId?: string
  backendType?: string
  status?: string
  priority?: number
  queryModes?: string[]
  sampling?: string[]
  authoritative?: boolean
  equivalenceGroup?: string | null
  notes?: string | null
}

export type MetricDefinitionView = {
  name: string
  type?: string
  unit?: string
  scope?: string
  requiredRefs?: string[]
  labels?: { name?: string; required?: boolean; description?: string }[]
  supportedBackends?: BackendBindingView[]
  rawMetric?: string | null
  endpoint?: string | null
  verified?: boolean | null
  note?: string | null
}

export type LogStreamDefinitionView = {
  dataType?: "log.service" | "log.task"
  stream?: string
  requiredRefs?: string[]
  requiredAnyRefs?: string[]
  supportedBackends?: BackendBindingView[]
  requirements?: RequirementView[]
}

export type ComponentCatalogEntryView = {
  serviceType: string
  componentId: string
  metrics?: MetricDefinitionView[]
  logStreams?: LogStreamDefinitionView[]
  engineEvidence?: EngineEvidenceView[]
  metricCatalogStatus?: string
  metricRequirements?: RequirementView[]
}

/** 引擎结构化证据声明（如 Flink exception_summary）；只有目录声明，不等于实例已配置。 */
export type EngineEvidenceView = {
  name?: string
  supportedBackends?: BackendBindingView[]
}

/**
 * 单个指标语义的聚合视图（telemetry 2026-11-16 新增）。
 * `available=false` 表示运行时发现没有该指标；`typeKnown=false` 表示
 * 发现了名字但没有语义模式命中，可查但 `rate=true` 会被服务端拒绝。
 */
export type MetricCatalogView = {
  serviceType?: string
  componentId?: string
  name: string
  type?: string | null
  unit?: string | null
  rateApplicable?: boolean
  pattern?: string | null
  discoveryMode?: string
  available?: boolean
  typeKnown?: boolean
  discoverySource?: string | null
  manual?: boolean
  note?: string | null
}

export type CatalogData = {
  catalogVersion?: string
  components?: ComponentCatalogEntryView[]
  metadata?: unknown[]
  metricSemantics?: MetricCatalogView[]
  warnings?: BackendWarningView[]
}

// ── 日志 ────────────────────────────────────────────────────────────────
export type LogEntryView = {
  timestamp?: string | null
  stream?: string
  hostId?: string
  message?: string
  fields?: Record<string, string>
}

export type LogData = {
  dataType?: string
  stream?: string
  resultState?: "data" | "empty" | "partial"
  entries?: LogEntryView[]
  entryCount?: number
}

// ── 指标 ────────────────────────────────────────────────────────────────
export type SeriesView = {
  metric?: { name?: string; type?: string; unit?: string }
  labels?: Record<string, string>
  samples?: { timestamp?: string; value?: number }[]
  sampleCount?: number
}

export type MetricData = {
  mode?: string
  resultState?: "data" | "empty" | "partial"
  series?: SeriesView[]
  seriesCount?: number
}

export type TargetView = {
  serviceType?: string
  componentId?: string
  ref?: Record<string, string>
  name?: string
  state?: string
}

export type TargetsData = {
  scope?: string
  targets?: TargetView[]
}

// ── 元数据（version / config / metrics / targets）──────────────────────
/**
 * `metadata/query` 的响应外壳与 metrics/logs 不同：顶层是请求 `targets` 与 `providers`，
 * 不是 `backend`。`data.targets` 才是 scope=targets 的作业清单。
 */
export type MetadataTargetView = {
  target?: { serviceType?: string; componentId?: string; hostId?: string }
  ref?: Record<string, string>
}

export type MetadataData = {
  scope?: string
  capturedAt?: number
  versions?: VersionView[]
  configs?: ConfigEntryView[]
  warnings?: BackendWarningView[]
  metrics?: { name?: string; type?: string; unit?: string }[]
  targets?: TargetView[]
}

export type VersionView = {
  target?: MetadataTargetView
  providerId?: string
  componentId?: string
  hostId?: string
  rawVersion?: string | null
  normalized?: unknown
  buildHash?: string | null
  vendor?: string | null
  distribution?: string | null
  availability?: string
  reason?: string | null
  source?: string | null
  capturedAt?: number
}

export type ConfigEntryView = {
  target?: MetadataTargetView
  providerId?: string
  section?: string
  key?: string
  value?: string | null
  valueType?: string | null
  sensitive?: boolean
  redacted?: boolean
  source?: string | null
  capturedAt?: number
}

export type MetadataQueryResponse<T = MetadataData> = {
  outcome: TelemetryOutcome
  retryable?: boolean
  targets?: MetadataTargetView[]
  mode?: string
  providers?: {
    selected?: unknown[]
    attempts?: unknown[]
    skipped?: unknown[]
  } | null
  data?: T | null
  error?: ErrorView | null
  meta?: MetaView | null
}

/** 兼容：metadata 响应没有 backend 字段，失败描述里把它当 null。 */
export function backendOf(response: { backend?: BackendView | null }): BackendView | null {
  return response.backend ?? null
}

// ── 异常摘要（Flink）────────────────────────────────────────────────────
export type ConcurrentExceptionView = {
  exceptionName?: string | null
  rootCause?: string | null
  taskName?: string | null
  timestamp?: string | null
  taskManagerId?: string | null
  endpoint?: string | null
  stackTrace?: string | null
  stackTraceTruncated?: boolean
  stackTraceChars?: number
}

export type ExceptionEntryView = ConcurrentExceptionView & {
  serverTruncated?: boolean
  failureLabels?: Record<string, string>
  concurrentExceptions?: ConcurrentExceptionView[]
}

export type ExceptionData = {
  jobId?: string
  resultState?: "data" | "empty" | "partial"
  empty?: boolean
  exceptions?: ExceptionEntryView[]
  exceptionCount?: number
  concurrentExceptionCount?: number
  truncated?: boolean
  truncatedCode?: string | null
  serverTruncated?: boolean
  requestedMaxExceptions?: number
  warnings?: BackendWarningView[]
}



