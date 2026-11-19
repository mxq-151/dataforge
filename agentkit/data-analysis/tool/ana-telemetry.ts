import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { CODES, LIMITS, evidenceDir } from "../lib/constants"
import { aError, toolError, toolOk, toolFail, v1Query } from "../lib/client"
import { spend } from "../lib/budget"
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import { TimeRangeSchema, type Fact, type Gap, type Stat } from "../lib/schema"
import {
  assertChannel,
  assertOwner,
  channelKeyFor,
  loadEvidencePackByKey,
  loadScope,
  saveEvidencePack,
} from "../lib/scope"

const TELEMETRY_CHANNELS = [
  "metrics",
  "logs",
  "metadata.service",
] as const

const TelemetryArgs = z
  .object({
    runId: z.string().min(1),
    channelId: z.enum(TELEMETRY_CHANNELS),
    target: z
      .object({
        serviceType: z.string().min(1),
        componentId: z.string().min(1).optional(),
        hostId: z.string().min(1).optional(),
      })
      .strict(),
    owner: z.string().min(1).default("ana-runtime"),
    // metrics
    mode: z.string().min(1).optional(),
    metric: z.string().min(1).optional(),
    labelMatchers: z.record(z.string(), z.string()).optional(),
    time: z.string().min(1).optional(),
    step: z.string().min(1).optional(),
    rate: z.boolean().optional(),
    // logs
    dataType: z.enum(["log.service", "log.task"]).optional(),
    stream: z.string().min(1).optional(),
    keywords: z.array(z.string().min(1)).max(10).optional(),
    excludeKeywords: z.array(z.string().min(1)).max(10).optional(),
    matchMode: z.enum(["all", "any"]).optional(),
    regex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    cursor: z.string().optional(),
    limit: z.number().int().positive().max(LIMITS.maxRows).optional(),
    maxBytes: z.number().int().positive().optional(),
    // metadata
    scope: z.enum(["version", "config", "both", "metrics", "targets"]).optional(),
    taskName: z.string().min(1).optional(),
    sections: z.array(z.string().min(1)).max(50).optional(),
    keys: z.array(z.string().min(1)).max(50).optional(),
    // common
    timeRange: TimeRangeSchema.optional(),
    ref: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().int().positive().max(60_000).optional(),
  })
  .strict()

type Args = z.infer<typeof TelemetryArgs>

function bodyFor(args: Args): Record<string, unknown> {
  const target = {
    serviceType: args.target.serviceType,
    componentId: args.target.componentId,
    hostId: args.target.hostId,
  }
  const timeoutMs = args.timeoutMs ?? LIMITS.apiTimeoutMs

  switch (args.channelId) {
    case "metrics": {
      if (!args.mode) throw aError(CODES.SCHEMA_INVALID, "metrics 需要 mode（instant / range / catalog）")
      if (args.mode !== "catalog" && !args.metric) {
        throw aError(CODES.SCHEMA_INVALID, "metrics 非 catalog 模式需要 metric")
      }
      return {
        mode: args.mode,
        target,
        metric: args.metric,
        labelMatchers: args.labelMatchers,
        time: args.time,
        timeRange: args.timeRange,
        step: args.step,
        rate: args.rate,
        ref: args.ref,
        timeoutMs,
      }
    }
    case "logs": {
      if (!args.dataType) throw aError(CODES.SCHEMA_INVALID, "logs 需要 dataType（log.service / log.task）")
      if (!args.stream) throw aError(CODES.SCHEMA_INVALID, "logs 需要 stream")
      if (!args.keywords || args.keywords.length === 0) {
        throw aError(CODES.SCHEMA_INVALID, "logs 需要至少 1 个 keyword：禁止无关键词全量拉日志")
      }
      return {
        mode: "data",
        target,
        dataType: args.dataType,
        stream: args.stream,
        timeRange: args.timeRange,
        keywords: args.keywords,
        excludeKeywords: args.excludeKeywords,
        matchMode: args.matchMode,
        regex: args.regex,
        caseSensitive: args.caseSensitive,
        cursor: args.cursor,
        limit: args.limit,
        maxBytes: args.maxBytes,
        ref: args.ref,
        timeoutMs,
        includeBackendCandidates: true,
      }
    }
    case "metadata.service":
      return {
        targets: args.scope === "targets" ? undefined : [target],
        scope: args.scope,
        taskName: args.taskName,
        sections: args.sections,
        keys: args.keys,
        limit: args.limit,
      }
    default:
      throw aError(CODES.CHANNEL_UNAVAILABLE, `不支持的通道：${String(args.channelId)}`)
  }
}

function identityFor(args: Args): {
  dataTypeId: string
  stream: string
  ref: Record<string, string>
} {
  const stream =
    args.channelId === "logs"
      ? args.stream ?? "unknown"
      : args.channelId === "metrics"
        ? args.mode ?? "instant"
        : args.scope ?? "version"

  const dataTypeId =
    args.channelId === "logs" ? args.dataType ?? "log.service" : args.channelId === "metrics" ? "metrics" : "metadata"

  // 幂等键必须覆盖全部查询条件：否则同通道不同时间窗/关键词/游标会命中错误缓存。
  const ref: Record<string, string> = {}
  if (args.metric) ref.metric = args.metric
  if (args.time) ref.time = args.time
  if (args.step) ref.step = args.step
  if (args.rate !== undefined) ref.rate = String(args.rate)
  const labelMatchers = args.labelMatchers
  if (labelMatchers) {
    ref.labels = Object.keys(labelMatchers)
      .sort()
      .map((key) => `${key}=${labelMatchers[key]}`)
      .join(",")
  }
  if (args.timeRange) ref.timeRange = `${args.timeRange.start ?? ""}~${args.timeRange.end ?? ""}`
  if (args.keywords && args.keywords.length > 0) ref.keywords = [...args.keywords].sort().join(",")
  if (args.excludeKeywords && args.excludeKeywords.length > 0) {
    ref.excludeKeywords = [...args.excludeKeywords].sort().join(",")
  }
  if (args.matchMode) ref.matchMode = args.matchMode
  if (args.regex !== undefined) ref.regex = String(args.regex)
  if (args.caseSensitive !== undefined) ref.caseSensitive = String(args.caseSensitive)
  if (args.cursor) ref.cursor = args.cursor
  if (args.limit !== undefined) ref.limit = String(args.limit)
  if (args.maxBytes !== undefined) ref.maxBytes = String(args.maxBytes)
  if (args.scope) ref.scope = args.scope
  if (args.taskName) ref.taskName = args.taskName
  if (args.sections && args.sections.length > 0) ref.sections = [...args.sections].sort().join(",")
  if (args.keys && args.keys.length > 0) ref.keys = [...args.keys].sort().join(",")
  return { dataTypeId, stream, ref }
}

type LooseData = Record<string, unknown> | null | undefined

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function countArrays(data: LooseData): { name: string; value: number }[] {
  if (!data) return []
  const counts: { name: string; value: number }[] = []
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) counts.push({ name: `${key}.count`, value: value.length })
  }
  return counts
}

function logSamples(data: LooseData): Record<string, string | number | boolean | null>[] {
  if (!data) return []
  const entries = asArray(data.entries ?? data.logs ?? data.items)
  return entries.slice(0, LIMITS.logEntriesReturned).map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>
    const message = String(item.message ?? item.line ?? item.content ?? "")
    return {
      timestamp: String(item.timestamp ?? item.time ?? ""),
      level: String(item.level ?? item.severity ?? ""),
      message: message.length > 300 ? `${message.slice(0, 300)}…` : message,
    }
  })
}

// ── 工具返回用摘要：日志/指标只回有界切片，完整数据落盘供复核 ───────────
const PREVIEW_SERIES = 3
const PREVIEW_POINTS = 60

function downsample<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items
  const step = (items.length - 1) / (max - 1)
  return Array.from({ length: max }, (_, index) => items[Math.round(index * step)])
}

function metricPreview(data: LooseData): Record<string, unknown> {
  const record = (data ?? {}) as Record<string, unknown>
  const series = asArray(record.series)
  const shown = series.slice(0, PREVIEW_SERIES)
  return {
    mode: record.mode ?? null,
    resultState: record.resultState ?? null,
    seriesCount: typeof record.seriesCount === "number" ? record.seriesCount : series.length,
    series: shown.map((entry) => {
      const item = (entry ?? {}) as Record<string, unknown>
      const samples = asArray(item.samples)
      return {
        metric: item.metric ?? null,
        labels: item.labels ?? null,
        sampleCount: typeof item.sampleCount === "number" ? item.sampleCount : samples.length,
        samples: downsample(samples, PREVIEW_POINTS),
        downsampled: samples.length > PREVIEW_POINTS,
      }
    }),
    omittedSeries: Math.max(0, series.length - shown.length),
  }
}

/** metadata（版本/配置/作业清单）本身就是要读的内容，保留原样；日志与指标只回摘要。 */
function previewOf(channelId: Args["channelId"], data: LooseData): Record<string, unknown> | null {
  if (channelId === "metrics") return metricPreview(data)
  if (channelId !== "logs") return null
  const record = (data ?? {}) as Record<string, unknown>
  return { entryCount: asArray(record.entries ?? record.logs ?? record.items).length }
}

function rawFilePath(root: string, runId: string, channelId: string, channelKey: string): string {
  const hash = crypto.createHash("sha1").update(channelKey).digest("hex").slice(0, 12)
  return path.join(evidenceDir(root, runId), `raw-${channelId.replace(/\./g, "-")}-${hash}.json`)
}

export default tool({
  description:
    "查询 telemetry v1（metrics / logs / metadata 服务版本、配置与 scope=targets 作业清单）。日志返回采样摘要、指标返回降采样摘要（preview），完整数据落盘到 rawPath；metadata 原样返回。只允许这 3 个通道；非 ok 结果原样返回 typed code 与 requirements，不做默认值填充。",
  args: TelemetryArgs.shape,
  async execute(args, context) {
    try {
      const root = context.directory || context.worktree || process.cwd()
      const scope = loadScope(root, args.runId)
      const spec = assertChannel(scope, args.channelId)
      assertOwner(spec, args.owner)

      const body = bodyFor(args)
      const identity = identityFor(args)
      const step = args.channelId.replace(/\./g, "-")
      const channelKey = channelKeyFor({
        channelId: args.channelId,
        serviceType: args.target.serviceType,
        componentId: args.target.componentId,
        hostId: args.target.hostId,
        dataTypeId: identity.dataTypeId,
        stream: identity.stream,
        ref: identity.ref,
      })

      // 同条件重复调用直接复用证据包与落盘原始数据，不再请求后端、不再重复喂上下文。
      const cached = loadEvidencePackByKey(root, scope.runId, step, channelKey)
      if (cached) {
        const rawFile = rawFilePath(root, scope.runId, args.channelId, channelKey)
        const raw = fs.existsSync(rawFile) ? readJson<{ data?: LooseData }>(rawFile) : null
        return toolOk({
          outcome: "ok",
          channelId: args.channelId,
          channelKey,
          evidencePath: cached.path,
          reused: true,
          stats: cached.pack.stats,
          samples: cached.pack.samples,
          facts: cached.pack.facts,
          gaps: cached.pack.gaps,
          preview: previewOf(args.channelId, raw?.data ?? null),
          data: args.channelId === "metadata.service" ? raw?.data ?? null : null,
          rawPath: fs.existsSync(rawFile) ? rawFile.replace(`${root}/`, "") : null,
          note: "命中同条件证据包：未发起新的后端请求，也未追加预算消耗。",
        })
      }

      const response = await v1Query<LooseData>(spec.endpoint, body, args.timeoutMs ?? LIMITS.apiTimeoutMs)

      if (response.outcome !== "ok") {
        // 后端 error.requirements 可能为空，但 backend.skipped 里写了缺哪些配置；
        // 如实把它们抬到 requirements，避免「NOT_CONFIGURED 却没有缺口说明」。
        const declared = (response.error?.requirements ?? [])
          .map((item) => item.description ?? item.key ?? "")
          .filter(Boolean)
        const skipped = (response.backend?.skipped ?? [])
          .map((item) => `${item.backendId}（${item.backendType}）: ${item.reason}`)
          .filter(Boolean)
        return toolFail(response.error?.code ?? CODES.CHANNEL_UNAVAILABLE, response.error?.message ?? "后端返回非 ok", {
          outcome: response.outcome,
          retryable: response.retryable ?? false,
          channelId: args.channelId,
          requirements: declared.length > 0 ? declared : skipped,
          backend: {
            selected: response.backend?.selected ?? null,
            fallback: Boolean(response.backend?.fallback),
          },
          meta: response.meta,
        })
      }

      const data = (response.data ?? null) as LooseData
      const scanRaw = response.meta?.scan ?? null
      const stats: Stat[] = [
        ...countArrays(data).map((item) => ({ name: item.name, value: item.value, unit: "count" })),
        ...(scanRaw
          ? [
              { name: "scan.files", value: scanRaw.files ?? null, unit: "files" },
              { name: "scan.bytes", value: scanRaw.bytes ?? null, unit: "bytes" },
              { name: "scan.lines", value: scanRaw.lines ?? null, unit: "lines" },
              { name: "scan.matched", value: scanRaw.matched ?? null, unit: "rows" },
            ]
          : []),
      ]

      const gaps: Gap[] = (response.meta?.warnings ?? []).map((warning) => ({
        code: warning.code ?? "BACKEND_WARNING",
        detail: warning.message ?? "后端告警",
        requirements: [],
      }))
      if (response.meta?.degraded) {
        gaps.push({
          code: "BACKEND_DEGRADED",
          detail: "后端处于降级路径，结果可能不完整",
          requirements: [],
        })
      }

      const facts: Fact[] = [
        { key: "outcome", value: response.outcome, source: spec.endpoint },
        { key: "backend.selected", value: response.backend?.selected?.backendId ?? null, source: spec.endpoint },
        { key: "backend.fallback", value: Boolean(response.backend?.fallback), source: spec.endpoint },
        { key: "meta.partial", value: Boolean(response.meta?.partial), source: spec.endpoint },
        { key: "meta.truncated", value: Boolean(response.meta?.truncated), source: spec.endpoint },
      ]

      const samples = args.channelId === "logs" ? logSamples(data) : []
      const returnedRows = args.channelId === "logs" ? samples.length : 0

      // 完整数据落盘用于审计/复核；返回给模型的只有有界摘要（preview）。
      let rawPath: string | null = null
      let rawBytes: number | null = null
      if (data) {
        const rawFile = rawFilePath(root, scope.runId, args.channelId, channelKey)
        writeJsonAtomic(rawFile, {
          channelId: args.channelId,
          channelKey,
          capturedAt: nowIso(),
          query: args,
          data,
        })
        rawPath = rawFile.replace(`${root}/`, "")
        rawBytes = fs.statSync(rawFile).size
      }

      const saved = saveEvidencePack(
        root,
        scope.runId,
        step,
        {
          runId: scope.runId,
          analysisType: scope.analysisType,
          owner: args.owner,
          step: args.channelId,
          channel: {
            id: args.channelId,
            serviceType: args.target.serviceType,
            componentId: args.target.componentId,
            hostId: args.target.hostId,
            dataTypeId: identity.dataTypeId,
            stream: identity.stream,
            ref: identity.ref,
          },
          channelKey,
          scopeTicketId: scope.runId,
          query: {
            rowLimit: args.limit,
            returnedRows,
            truncated: Boolean(response.meta?.truncated),
          },
          scan: {
            bytes: scanRaw?.bytes ?? null,
            bytesUnavailable: scanRaw?.bytes === undefined || scanRaw?.bytes === null,
            lines: scanRaw?.lines,
            durationMs: response.meta?.elapsedMs,
            degraded: Boolean(response.meta?.degraded),
            degradationReason: response.meta?.degraded ? "backend-degraded" : null,
          },
          indicatorRefs: scope.indicators,
          stats,
          samples,
          facts,
          gaps,
          createdAt: nowIso(),
        },
        channelKey,
      )

      spend(root, scope.runId, { queries: 1, rows: returnedRows }, `ana_telemetry:${args.channelId}`)

      return toolOk({
        outcome: "ok",
        channelId: args.channelId,
        channelKey,
        evidencePath: saved.path,
        reused: saved.reused,
        stats,
        samples,
        facts,
        gaps,
        preview: previewOf(args.channelId, data),
        data: args.channelId === "metadata.service" ? data : null,
        rawPath,
        rawBytes,
        meta: response.meta ?? null,
        note: "完整返回已落盘到 rawPath；日志/指标响应只含摘要，metadata 保留原样。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
