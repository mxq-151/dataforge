/**
 * S2.3 运行态前后对比（telemetry v1）。
 *
 * runtime/compare 已下线，改为复用 `POST /api/telemetry/v1/metrics/query`：
 * - mode=range + rate=true，由指标后端（VictoriaMetrics / flink-rest checkpoint 序列）计算每秒增量；
 * - Spark SHS 完成态快照只支持 instant，不能拿来做趋势；需要趋势时用 spark.shs 的 JVM 指标；
 * - 空序列必须如实报告，不能推断「无变化」。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET, CLUSTER_HOST, CODES, profileOf, runtimeTargetOf } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import {
  failureOf,
  telemetryQuery,
  warningTexts,
  type CatalogData,
  type MetricData,
} from "../lib/telemetry"
import { decideRate, familyOfMetric, refsForMetric, resolveMetricComponent, supportsQueryMode } from "../lib/metrics"
import { sanitizeAgentText } from "../lib/capability"
import { assertEngine, loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso } from "../../../shared/lib/io"
import type { EvidencePack, Fact, Gap, MetricPoint } from "../lib/schema"

const METRICS_PATH = "/api/telemetry/v1/metrics/query"

export default tool({
  description:
    "S2.3：取一段指标并计算每秒增量与样本。只有 spark/flink 的结构化指标支持；空结果必须如实报告，不能推断「无变化」。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    metric: z.string().min(1).describe("语义指标名，如 spark_executor_gc_seconds_total / flink_checkpoint_completed_total"),
    timeRange: z
      .object({ start: z.string().min(1), end: z.string().min(1) })
      .optional()
      .describe("RFC3339 时间窗；缺省为最近 15 分钟"),
    step: z.string().min(1).optional().describe("range 步长，如 30s / PT30S，默认 30s"),
    labelMatchers: z.record(z.string(), z.string()).optional().describe("可选标签过滤，如 stage_id / vertex_id"),
    rate: z.boolean().optional().describe("是否按每秒增量计算，默认 true；只有 counter 可用"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      assertEngine(scope, scope.engine)
      const profile = profileOf(scope.engine)
      if (!profile || profile.families.length === 0) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          `引擎 ${scope.engine} 没有结构化指标通道，无法做前后对比。`,
          { gaps: profile?.gaps ?? [] },
        )
      }

      const fallbackTarget = runtimeTargetOf(scope.engine)
      if (!fallbackTarget) {
        return toolFail(CODES.CHANNEL_UNAVAILABLE, `metrics/query 只覆盖 spark / flink，不支持 ${scope.engine}`)
      }

      const ref: Record<string, string> = { ...(scope.target?.ref ?? {}) }
      if (!ref.applicationId && scope.target?.applicationId) ref.applicationId = scope.target.applicationId
      if (!ref.jobId && scope.target?.jobId) ref.jobId = scope.target.jobId
      if (!ref.applicationId && !ref.jobId) {
        return toolFail(CODES.CHANNEL_UNAVAILABLE, "缺少 applicationId / jobId：请先解析目标或显式传入")
      }

      const catalog = await telemetryQuery<CatalogData>(
        METRICS_PATH,
        { mode: "catalog", target: { serviceType: scope.engine } },
        BUDGET.apiTimeoutMs,
      )
      const semantics = failureOf(catalog) ? [] : catalog.data?.metricSemantics ?? []
      const components = failureOf(catalog) ? [] : catalog.data?.components ?? []
      const componentId = resolveMetricComponent({
        engine: scope.engine,
        metric: args.metric,
        semantics,
        components,
        fallback: fallbackTarget.componentId,
      })
      const target = { serviceType: scope.engine, componentId, hostId: CLUSTER_HOST }
      const rangeSupported = supportsQueryMode(components, scope.engine, args.metric, "range")
      if (rangeSupported === false) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          `指标 ${args.metric} 的目录后端只声明 instant 快照，不支持 range/趋势查询。`,
          {
            runId: args.runId,
            metric: args.metric,
            componentId,
            backendCode: "QUERY_MODE_UNSUPPORTED",
            requirements: [
              "改用 counter 的 JVM / VM 指标做趋势（Spark 的 spark_stage_* 只支持 instant）",
              "或改用 tele-metrics 取 instant 快照",
            ],
          },
        )
      }
      const requestedRate = args.rate ?? true
      const decision = decideRate({ metric: args.metric, requested: requestedRate, semantics, components })
      const rate = decision.rate
      const metricRef = refsForMetric(components, scope.engine, args.metric, ref)

      const end = args.timeRange?.end ?? new Date().toISOString()
      const start = args.timeRange?.start ?? new Date(Date.now() - 15 * 60_000).toISOString()
      const step = args.step ?? "30s"

      const response = await telemetryQuery<MetricData>(
        METRICS_PATH,
        {
          mode: "range",
          metric: args.metric,
          target,
          ref: metricRef,
          labelMatchers: args.labelMatchers ?? {},
          timeRange: { start, end },
          step,
          rate,
        },
        BUDGET.apiTimeoutMs,
      )

      const failure = failureOf(response)
      if (failure) {
        return toolFail(
          failure.outcome === "failed" ? CODES.QUERY_FAILED : CODES.CHANNEL_UNAVAILABLE,
          `metrics/query 对比失败：${failure.code} ${failure.message}`,
          {
            runId: args.runId,
            metric: args.metric,
            outcome: failure.outcome,
            backendCode: failure.code,
            retryable: failure.retryable,
            requirements: failure.requirements,
            backend: failure.backend,
          },
        )
      }

      const data = response.data ?? {}
      const series = data.series ?? []
      const comparable = data.resultState === "data" && series.length > 0
      const metrics: MetricPoint[] = series.slice(0, 200).map((item) => {
        const samples = item.samples ?? []
        const last = samples[samples.length - 1]
        return {
          family: familyOfMetric(args.metric),
          name: item.metric?.name || args.metric,
          scope: Object.entries(item.labels ?? {}).map(([key, value]) => `${key}=${value}`).join(",") || undefined,
          component: target.componentId,
          value: last?.value ?? null,
          unit: item.metric?.unit ?? undefined,
          availability: comparable ? "AVAILABLE" : "UNAVAILABLE",
          reason: comparable ? null : "range 查询没有返回序列",
          verified: comparable,
          unavailable: !comparable,
        }
      })

      const facts: Fact[] = [
        { key: "metrics.comparable", value: comparable, source: "metrics.query" },
        { key: "metrics.metric", value: args.metric, source: "metrics.query" },
        { key: "metrics.component", value: componentId, source: "catalog" },
        { key: "metrics.mode", value: "range", source: "metrics.query" },
        { key: "metrics.rate", value: rate, source: "metrics.query" },
        { key: "metrics.rateRequested", value: requestedRate, source: "metrics.query" },
        { key: "metrics.rateApplicable", value: decision.rateApplicable, source: "catalog" },
        { key: "metrics.typeKnown", value: decision.typeKnown, source: "catalog" },
        { key: "metrics.seriesCount", value: series.length, source: "metrics.query" },
        { key: "metrics.resultState", value: data.resultState ?? null, source: "metrics.query" },
        { key: "metrics.timeRange.start", value: start, source: "metrics.query" },
        { key: "metrics.timeRange.end", value: end, source: "metrics.query" },
      ]

      const gaps: Gap[] = []
      if (decision.note) {
        gaps.push({
          signal: "metrics.compare",
          reason: decision.note,
          code: "RATE_NOT_APPLICABLE",
          requirements: ["改用 counter 指标，或显式传 rate=false 查询原值"],
        })
      }
      if (!comparable) {
        gaps.push({
          signal: "metrics.compare",
          reason: "该指标在时间窗内没有可用序列",
          code: "NOT_ENOUGH_SAMPLES",
          requirements: [
            "确认指标名与 ref 正确",
            "完成态快照只支持 instant；趋势请改用作业级时间序列指标",
            "扩大时间窗或确认指标通道已配置",
          ],
        })
      }
      for (const warning of warningTexts(response.meta)) {
        gaps.push({
          signal: "metrics.compare",
          reason: sanitizeAgentText(warning),
          code: CODES.SOURCE_DEGRADED,
          requirements: [],
        })
      }

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-compare",
        fingerprintVersion: undefined,
        scan: {
          bytes: Buffer.byteLength(JSON.stringify(data), "utf8"),
          lines: 0,
          pages: 1,
          truncated: Boolean(response.meta?.truncated),
          degraded: Boolean(response.meta?.degraded),
          degradationReason: warningTexts(response.meta).join("; ") || null,
        },
        signatures: [],
        metrics,
        exceptions: [],
        facts,
        gaps,
        createdAt: nowIso(),
      }

      const dedupeKey = `metrics:compare|${scope.engine}|${target.componentId}|${args.metric}|${start}|${end}|${step}|${rate}`
      const saved = saveEvidencePack(root, args.runId, "s2-compare", pack, dedupeKey)
      const spent = spend(root, args.runId, { calls: 1, bytes: pack.scan.bytes }, "s2-compare")

      return toolOk({
        runId: args.runId,
        metric: args.metric,
        componentId,
        comparable,
        resultState: data.resultState ?? null,
        seriesCount: series.length,
        timeRange: { start, end },
        step,
        rate,
        rateRequested: requestedRate,
        rateApplicable: decision.rateApplicable,
        typeKnown: decision.typeKnown,
        rateFallback: requestedRate && !rate,
        rateNote: decision.note,
        packPath: saved.path,
        reused: saved.reused,
        backend: response.backend ?? null,
        metrics: metrics.filter((metric) => metric.value !== null).slice(0, 15),
        warnings: response.meta?.warnings ?? [],
        gaps,
        note: comparable
          ? rate
            ? "value 是步长内的每秒增量；请结合时间窗与作业阶段解释。"
            : "value 是序列最后一个样本；range 模式本身不计算差分。"
          : "空序列不能推断「无变化」，必须把原因写进报告。",
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
