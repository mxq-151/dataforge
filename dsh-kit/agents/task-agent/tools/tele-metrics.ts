/**
 * S2 运行态指标采集（telemetry v1）。
 *
 * runtime/snapshot 已下线，改为复用 `POST /api/telemetry/v1/metrics/query`：
 * - mode=instant，按语义指标名逐条取数；
 * - 未显式给 metrics 时，用 mode=catalog 列出该引擎的指标并按 families 过滤；
 * - Spark SHS 完成态快照只支持 instant；需要趋势用 tele-compare 的 range + rate。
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
import { familyOfMetric, metricNamesForFamily, refsForMetric, resolveMetricComponent } from "../lib/metrics"
import { sanitizeAgentText } from "../lib/capability"
import { assertEngine, loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso } from "../../../shared/lib/io"
import type { EvidencePack, Fact, Gap, MetricPoint } from "../lib/schema"

const METRICS_PATH = "/api/telemetry/v1/metrics/query"

export default tool({
  description:
    "S2：采集 instant 结构化指标。可显式传 metrics，或按 families 过滤；空结果必须如实报告，不能当成 0。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    metrics: z.array(z.string().min(1)).max(20).optional().describe("语义指标名列表"),
    families: z.array(z.string().min(1)).max(10).optional().describe("指标族过滤，如 checkpoint / shuffle / failures"),
    time: z.string().optional().describe("instant 时间（RFC3339），缺省由后端取当前"),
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
          `引擎 ${scope.engine} 没有结构化指标通道。`,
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

      const families = args.families?.length ? args.families : profile.families
      const catalog = await telemetryQuery<CatalogData>(
        METRICS_PATH,
        { mode: "catalog", target: { serviceType: scope.engine } },
        BUDGET.apiTimeoutMs,
      )
      const catalogFailure = failureOf(catalog)
      if (catalogFailure && (args.metrics ?? []).length === 0) {
        return toolFail(
          catalogFailure.outcome === "failed" ? CODES.API_UNAVAILABLE : CODES.CHANNEL_UNAVAILABLE,
          `指标目录读取失败：${catalogFailure.code} ${catalogFailure.message}`,
          { requirements: catalogFailure.requirements },
        )
      }
      const semantics = catalogFailure ? [] : catalog.data?.metricSemantics ?? []
      const components = catalogFailure ? [] : catalog.data?.components ?? []

      let metricNames = args.metrics ?? []
      // 服务进程自身指标（如 spark.shs）不代表作业 executor/driver，
      // 自动选择时排除，避免把 JVM buffer pool 之类噪声当成作业证据。
      const processComponents = new Set([`${scope.engine}.shs`])
      let excludedProcessMetrics = 0
      let omittedMetrics = 0

      if (metricNames.length === 0) {
        // 取证优先级：先失败/资源类，再性能类；jvm_gc 放最后，避免一次 auto 调用被噪声占满。
        const priority = scope.mode === "FAILED"
          ? ["failures", "shuffle", "throughput", "jvm_gc"]
          : ["shuffle", "throughput", "jvm_gc", "failures"]
        const orderedFamilies = [...families].sort(
          (a, b) => priority.indexOf(a) - priority.indexOf(b),
        )
        const names = new Set<string>()
        for (const family of orderedFamilies) {
          for (const name of metricNamesForFamily(semantics, components, scope.engine, family)) {
            names.add(name)
          }
        }
        const all = [...names]
        const jobScoped = all.filter(
          (name) =>
            !processComponents.has(
              resolveMetricComponent({
                engine: scope.engine,
                metric: name,
                semantics,
                components,
                fallback: fallbackTarget.componentId,
              }),
            ),
        )
        excludedProcessMetrics = all.length - jobScoped.length
        omittedMetrics = Math.max(0, jobScoped.length - BUDGET.maxAutoMetrics)
        metricNames = jobScoped.slice(0, BUDGET.maxAutoMetrics)
      }

      if (metricNames.length === 0) {
        return toolFail(
          CODES.CHANNEL_UNAVAILABLE,
          "目录与运行时发现里没有匹配的指标；请显式传 metrics 或调整 families。",
          { families },
        )
      }

      const metrics: MetricPoint[] = []
      const gaps: Gap[] = []
      const facts: Fact[] = []
      const metricTargets: Record<string, string> = {}
      let bytes = 0
      let calls = 0

      if (omittedMetrics > 0) {
        gaps.push({
          signal: "metrics.autoSelect",
          reason: `自动选指标按 failures/shuffle 优先只取 ${metricNames.length} 个，另有 ${omittedMetrics} 个未查（需为日志与补取保留预算）`,
          code: "METRICS_TRUNCATED",
          requirements: ["需要更多指标时显式传 metrics，并注意派发块给定的引擎预算（8~18 次，按路径分配）"],
        })
      }
      if (excludedProcessMetrics > 0) {
        gaps.push({
          signal: "metrics.componentFilter",
          reason: `自动选指标时排除了 ${excludedProcessMetrics} 个服务进程自身指标；它们不代表作业 executor`,
          code: "PROCESS_METRICS_EXCLUDED",
          requirements: ["需要作业级 JVM 指标时请显式传 metrics，并确认 component 为 spark.executor / spark.driver"],
        })
      }

      for (const metric of metricNames) {
        calls++
        const componentId = resolveMetricComponent({
          engine: scope.engine,
          metric,
          semantics,
          components,
          fallback: fallbackTarget.componentId,
        })
        const target = { serviceType: scope.engine, componentId, hostId: CLUSTER_HOST }
        const metricRef = refsForMetric(components, scope.engine, metric, ref)
        metricTargets[metric] = componentId
        facts.push({ key: `metrics.component.${metric}`, value: componentId, source: "catalog" })

        const response = await telemetryQuery<MetricData>(
          METRICS_PATH,
          { mode: "instant", metric, target, ref: metricRef, time: args.time },
          BUDGET.apiTimeoutMs,
        )
        bytes += Buffer.byteLength(JSON.stringify(response.data ?? {}), "utf8")
        const failure = failureOf(response)
        if (failure) {
          gaps.push({
            signal: `metrics.${metric}`,
            reason: `${failure.code}: ${failure.message}`,
            code: failure.code,
            requirements: failure.requirements,
          })
          continue
        }
        const series = response.data?.series ?? []
        if (series.length === 0) {
          gaps.push({
            signal: `metrics.${metric}`,
            reason: "instant 查询没有返回序列",
            code: "EMPTY_SERIES",
            requirements: ["确认 ref 与指标名；完成态指标只覆盖已结束的 stage / task"],
          })
          continue
        }
        for (const item of series.slice(0, 50)) {
          const samples = item.samples ?? []
          const last = samples[samples.length - 1]
          metrics.push({
            family: familyOfMetric(metric),
            name: item.metric?.name || metric,
            scope: Object.entries(item.labels ?? {}).map(([key, value]) => `${key}=${value}`).join(",") || undefined,
            component: target.componentId,
            value: last?.value ?? null,
            unit: item.metric?.unit ?? undefined,
            availability: "AVAILABLE",
            reason: null,
            verified: true,
            unavailable: false,
          })
        }
        facts.push({ key: `metrics.${metric}.seriesCount`, value: series.length, source: "metrics.query" })
        for (const warning of warningTexts(response.meta)) {
          gaps.push({
            signal: `metrics.${metric}`,
            reason: sanitizeAgentText(warning),
            code: CODES.SOURCE_DEGRADED,
            requirements: [],
          })
        }
      }

      facts.push(
        { key: "metrics.queryCount", value: calls, source: "metrics.query" },
        { key: "metrics.seriesCount", value: metrics.length, source: "metrics.query" },
        { key: "metrics.mode", value: "instant", source: "metrics.query" },
      )

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-runtime",
        fingerprintVersion: undefined,
        scan: {
          bytes,
          lines: 0,
          pages: calls,
          truncated: false,
          degraded: gaps.length > 0,
          degradationReason: gaps.map((gap) => gap.reason).join("; ") || null,
        },
        signatures: [],
        metrics: metrics.slice(0, 200),
        exceptions: [],
        facts,
        gaps,
        createdAt: nowIso(),
      }

      const saved = saveEvidencePack(
        root,
        args.runId,
        "s2-runtime",
        pack,
        `metrics:snapshot|${scope.engine}|${Object.entries(metricTargets)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([metric, component]) => `${metric}@${component}`)
          .join(",")}|${args.time ?? "now"}`,
      )
      const spent = spend(root, args.runId, { calls, bytes }, "s2-runtime")

      return toolOk({
        runId: args.runId,
        mode: "instant",
        metricsQueried: metricNames,
        metricTargets,
        seriesCount: metrics.length,
        packPath: saved.path,
        reused: saved.reused,
        metrics: metrics.filter((metric) => metric.value !== null).slice(0, 20),
        gaps,
        note: "value 是 instant 单点；完成态指标不是时间序列。",
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
