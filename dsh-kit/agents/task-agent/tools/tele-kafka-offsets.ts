/**
 * S2.3 Kafka 生产/消费位点窗口差分。
 *
 * 失败案例里的关键混淆：校验器打印 `produced_total=63000`，但这是 topic **生命周期累计**
 * （历史演练未清理 topic），本次生产只写了 18000 条。用绝对值会得出错误的时间边界。
 *
 * 结论只允许基于：
 * - 窗口内 produced_total 增量；
 * - 逐分区 end-offset 增量；
 * - 与消费组 committed offset 的对照。
 *
 * 数据源：`POST /api/telemetry/v1/metrics/query`（kafka exporter → VictoriaMetrics），
 * gauge 指标，禁止 rate=true。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolOk } from "../../../shared/lib/http"
import { failureOf, telemetryQuery, type MetricData, type SeriesView } from "../lib/telemetry"
import { loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso } from "../../../shared/lib/io"
import type { EvidencePack, Gap, MetricPoint } from "../lib/schema"

const METRICS_PATH = "/api/telemetry/v1/metrics/query"

type Point = { at: string; value: number }

function pointsOf(series: SeriesView): Point[] {
  return (series.samples ?? [])
    .filter((sample) => typeof sample.value === "number" && Number.isFinite(sample.value))
    .map((sample) => ({ at: sample.timestamp ?? "", value: sample.value as number }))
}

function secondsBetween(a?: string, b?: string): number | undefined {
  if (!a || !b) return undefined
  const start = Date.parse(a)
  const end = Date.parse(b)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined
  return Math.max(0, Math.round((end - start) / 1000))
}

function summarizeSeries(series: SeriesView[]) {
  const perPartition = series.map((item) => {
    const points = pointsOf(item)
    const first = points[0]
    const last = points[points.length - 1]
    return {
      partition: item.labels?.partition ?? item.labels?.["partition"] ?? "all",
      first: first?.value ?? null,
      last: last?.value ?? null,
      delta: first && last ? last.value - first.value : null,
      samples: points.length,
    }
  })
  const withData = perPartition.filter((item) => item.delta !== null)
  const delta = withData.length > 0 ? withData.reduce((sum, item) => sum + (item.delta ?? 0), 0) : null
  const lastTotal = perPartition.reduce<number | null>(
    (sum, item) => (item.last === null ? sum : (sum ?? 0) + item.last),
    null,
  )
  const timestamps = series
    .flatMap((item) => pointsOf(item).map((point) => point.at))
    .filter((item) => item.length > 0)
    .sort()
  return {
    perPartition,
    delta,
    lastTotal,
    samples: series.length > 0 ? Math.min(...series.map((item) => pointsOf(item).length)) : 0,
    windowSeconds: secondsBetween(timestamps[0], timestamps[timestamps.length - 1]),
  }
}

async function queryMetric(input: {
  metric: string
  topic: string
  group?: string
  timeRange?: { start?: string; end?: string }
  step?: string
}): Promise<{ series: SeriesView[]; failure: ReturnType<typeof failureOf> }> {
  const labelMatchers: Record<string, string> = { topic: input.topic }
  if (input.group) labelMatchers.consumergroup = input.group
  const response = await telemetryQuery<MetricData>(
    METRICS_PATH,
    {
      mode: "range",
      target: { serviceType: "kafka", componentId: "kafka.broker", hostId: "cluster" },
      metric: input.metric,
      labelMatchers,
      ...(input.timeRange ? { timeRange: input.timeRange } : {}),
      step: input.step ?? "60s",
      rate: false,
      includeBackendCandidates: true,
    },
    BUDGET.logQueryTimeoutMs,
  )
  return { series: response.data?.series ?? [], failure: failureOf(response) }
}

export default tool({
  description:
    "S2.3：取 Kafka topic 生产位点 / 消费组位点，并计算窗口内增量与逐分区增量。绝对 offset 是 topic 生命周期累计，不能当成本次产量；单样本不下『已停止』结论。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    topic: z.string().min(1).describe("Kafka topic，例如 order-events-drill"),
    group: z.string().optional().describe("消费组，例如 order-hive-drill-consumer"),
    timeRange: z.object({ start: z.string().optional(), end: z.string().optional() }).optional(),
    step: z.string().optional().describe("range 步长，默认 60s（受 exporter 抓取间隔限制）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)

      const produced = await queryMetric({
        metric: "kafka_topic_partition_current_offset",
        topic: args.topic,
        timeRange: args.timeRange,
        step: args.step,
      })
      const gaps: Gap[] = []
      if (produced.failure || produced.series.length === 0) {
        gaps.push({
          signal: "Kafka 生产位点",
          reason: produced.failure
            ? `指标查询失败：${produced.failure.code} ${produced.failure.message}`
            : "指标 kafka_topic_partition_current_offset 未返回任何序列",
          code: produced.failure?.code ?? "METRIC_NOT_EXPOSED",
          requirements: [
            "部署并配置 kafka_exporter，使 topic/partition offset 指标可查",
            "确认 metrics/query 的 kafka 指标目录包含 kafka_topic_partition_current_offset",
          ],
          neededInterface: "Kafka 生产/消费位点指标",
        })
      }

      const consumed = args.group
        ? await queryMetric({
            metric: "kafka_consumergroup_current_offset",
            topic: args.topic,
            group: args.group,
            timeRange: args.timeRange,
            step: args.step,
          })
        : null
      const lag = args.group
        ? await queryMetric({
            metric: "kafka_consumergroup_lag",
            topic: args.topic,
            group: args.group,
            timeRange: args.timeRange,
            step: args.step,
          })
        : null

      const producedSummary = summarizeSeries(produced.series)
      const consumedSummary = consumed ? summarizeSeries(consumed.series) : null
      const lagSummary = lag ? summarizeSeries(lag.series) : null

      // 只有 ≥2 个采样点且增量全为 0 才允许说“窗口内没有新增”。
      const stalled = producedSummary.samples >= 2 && producedSummary.delta === 0
      const metricPoints: MetricPoint[] = []
      for (const item of producedSummary.perPartition) {
        metricPoints.push({
          family: "throughput",
          name: "kafka_topic_partition_current_offset_delta",
          scope: `partition=${item.partition}`,
          component: "kafka.broker",
          value: item.delta,
          unit: "messages",
          availability: item.delta === null ? "UNAVAILABLE" : "AVAILABLE",
        })
      }
      if (lagSummary) {
        metricPoints.push({
          family: "throughput",
          name: "kafka_consumergroup_lag_delta",
          component: "kafka.broker",
          value: lagSummary.delta,
          unit: "messages",
          availability: lagSummary.delta === null ? "UNAVAILABLE" : "AVAILABLE",
        })
      }

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-kafka-offsets",
        scan: { bytes: 0, lines: 0, pages: 1, truncated: false, degraded: false, degradationReason: null },
        signatures: [],
        metrics: metricPoints,
        exceptions: [],
        facts: [
          { key: "kafka.topic", value: args.topic, source: "metrics.query.v1" },
          { key: "kafka.group", value: args.group ?? null, source: "metrics.query.v1" },
          { key: "kafka.produced.total_absolute", value: producedSummary.lastTotal, source: "metrics.query.v1" },
          { key: "kafka.produced.delta", value: producedSummary.delta, source: "metrics.query.v1" },
          { key: "kafka.produced.window_seconds", value: producedSummary.windowSeconds ?? null, source: "metrics.query.v1" },
          { key: "kafka.produced.samples", value: producedSummary.samples, source: "metrics.query.v1" },
          { key: "kafka.produced.stalled", value: stalled ? true : producedSummary.samples < 2 ? null : false, source: "metrics.query.v1" },
          { key: "kafka.consumed.total_absolute", value: consumedSummary?.lastTotal ?? null, source: "metrics.query.v1" },
          { key: "kafka.consumed.delta", value: consumedSummary?.delta ?? null, source: "metrics.query.v1" },
          { key: "kafka.lag.delta", value: lagSummary?.delta ?? null, source: "metrics.query.v1" },
          {
            key: "kafka.total_note",
            value: "绝对 offset 是 topic 生命周期累计值（含历史运行），只有 delta 能说明本次窗口是否新增",
            source: "metrics.query.v1",
          },
        ],
        gaps,
        createdAt: nowIso(),
      }

      const saved = saveEvidencePack(
        root,
        args.runId,
        "s2-kafka-offsets",
        pack,
        `kafka|${args.topic}|${args.group ?? "-"}|${JSON.stringify(args.timeRange ?? {})}`,
      )
      const spent = spend(root, args.runId, { calls: 1 + (consumed ? 1 : 0) + (lag ? 1 : 0), bytes: 0 }, "s2-kafka-offsets")

      return toolOk({
        runId: args.runId,
        packPath: saved.path,
        reused: saved.reused,
        available: gaps.length === 0,
        topic: args.topic,
        group: args.group ?? null,
        windowSeconds: producedSummary.windowSeconds ?? null,
        samples: producedSummary.samples,
        produced: {
          totalAbsolute: producedSummary.lastTotal,
          delta: producedSummary.delta,
          perPartition: producedSummary.perPartition,
        },
        consumed: consumedSummary
          ? { totalAbsolute: consumedSummary.lastTotal, delta: consumedSummary.delta }
          : null,
        lag: lagSummary ? { delta: lagSummary.delta } : null,
        stalled: producedSummary.samples < 2 ? null : stalled,
        note:
          producedSummary.samples < 2
            ? "采样点不足 2 个：不能判断是否停止，请扩大时间窗或降低 step。"
            : "totalAbsolute 为 topic 生命周期累计，结论只引用 delta。",
        gaps,
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
