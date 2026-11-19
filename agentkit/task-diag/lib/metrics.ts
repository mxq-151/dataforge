/**
 * 指标语义解析（纯函数，可单测）。
 *
 * telemetry 2026-11-16 起，`metrics/query (mode=catalog)` 同时返回：
 * - `components[].metrics[]`：手工语义（如 Spark SHS 的 stage/task 指标）；
 * - `metricSemantics[]`：运行时发现 + 语义匹配后的聚合视图，带 `componentId`、
 *   `type`、`rateApplicable`、`available`、`typeKnown`。
 *
 * 两个关键事实不能靠猜：
 * 1. 同一个引擎的指标可能挂在不同组件下（Spark 作业指标在 `spark.driver` /
 *    `spark.executor`，JVM 指标在 `spark.shs`）；
 * 2. `rate=true` 只允许 counter + range；gauge 或类型未知时服务端直接 400。
 */
import { RUNTIME_COMPONENTS } from "./constants"
import type { ComponentCatalogEntryView, MetricCatalogView } from "./telemetry"

/** 与后端 RuntimeFamilies.familyOf 对齐：目录不提供 family 字段，只能按名字归类。 */
export function familyOfMetric(metricName: string): string {
  const lower = metricName.toLowerCase()
  if (lower.startsWith("jvm_") || lower.startsWith("jvm.") || lower.includes("_jvm_") || lower.includes("gc")) {
    return "jvm_gc"
  }
  if (lower.includes("checkpoint")) return "checkpoint"
  if (lower.includes("backpressure")) return "backpressure"
  if (lower.includes("shuffle") || lower.includes("spill")) return "shuffle"
  if (/restart|failed|killed|attempt|exception|error/.test(lower)) return "failures"
  return "throughput"
}

export function engineMetricSemantics(
  semantics: MetricCatalogView[] | undefined,
  engine: string,
): MetricCatalogView[] {
  return (semantics ?? []).filter((item) => (item.serviceType ?? engine) === engine)
}

export function availableMetricSemantics(
  semantics: MetricCatalogView[] | undefined,
  engine: string,
): MetricCatalogView[] {
  return engineMetricSemantics(semantics, engine).filter((item) => item.available !== false)
}

/**
 * 某指标族在目录里真实存在且可用的指标名。
 * 先取 `metricSemantics`（运行时发现），再补 `components[].metrics`（手工语义），去重。
 */
export function metricNamesForFamily(
  semantics: MetricCatalogView[] | undefined,
  components: ComponentCatalogEntryView[] | undefined,
  engine: string,
  family: string,
): string[] {
  const names = new Set<string>()
  for (const item of availableMetricSemantics(semantics, engine)) {
    if (familyOfMetric(item.name) === family) names.add(item.name)
  }
  for (const component of components ?? []) {
    if (component.serviceType !== engine) continue
    for (const metric of component.metrics ?? []) {
      if (familyOfMetric(metric.name) === family) names.add(metric.name)
    }
  }
  return [...names]
}

/**
 * 解析指标应查询的组件。
 *
 * 顺序：metricSemantics 精确命中 → components[].metrics 精确命中 →
 * metricSemantics 的同名项（即使 available=false，仍能给出组件）→ 引擎默认组件。
 */
export function resolveMetricComponent(input: {
  engine: string
  metric: string
  semantics?: MetricCatalogView[]
  components?: ComponentCatalogEntryView[]
  fallback?: string
}): string {
  const semantics = engineMetricSemantics(input.semantics, input.engine)
  const discovered = semantics.find((item) => item.name === input.metric && item.componentId)
  if (discovered?.componentId) return discovered.componentId

  for (const component of input.components ?? []) {
    if (component.serviceType !== input.engine) continue
    if ((component.metrics ?? []).some((metric) => metric.name === input.metric)) {
      return component.componentId
    }
  }

  const declared = semantics.find((item) => item.name === input.metric && item.componentId)
  if (declared?.componentId) return declared.componentId

  return input.fallback ?? RUNTIME_COMPONENTS[input.engine] ?? "cluster"
}

export type RateDecision = {
  /** 实际发给服务端的 rate 值 */
  rate: boolean
  /** 目录声明的 rate 可用性；目录没有该指标时为 null */
  rateApplicable: boolean | null
  /** 目录是否声明了类型；目录没有该指标时为 null */
  typeKnown: boolean | null
  /** 自动降级原因；没有降级时为 null */
  note: string | null
}

/**
 * 指标是否声明支持某个查询模式。
 *
 * 只看 `components[].metrics[].supportedBackends[].queryModes`；
 * 运行时发现指标（metricSemantics 有、components 没有）返回 null，表示未知，
 * 由服务端做最终判断。
 */
/** 指标是否声明支持某个查询模式。 */
export function supportsQueryMode(
  components: ComponentCatalogEntryView[] | undefined,
  engine: string,
  metric: string,
  mode: "range" | "instant",
): boolean | null {
  for (const component of components ?? []) {
    if (component.serviceType !== engine) continue
    const definition = (component.metrics ?? []).find((item) => item.name === metric)
    if (!definition) continue
    const backends = definition.supportedBackends ?? []
    if (backends.length === 0) return null
    return backends.some((backend) => {
      const modes = backend.queryModes ?? []
      return modes.length === 0 || modes.includes(mode)
    })
  }
  return null
}

/**
 * 只传指标声明需要的 ref。
 *
 * Spark 作业指标声明 `requiredRefs=["applicationId"]`，必须带；
 * Spark JVM 指标 / VM 发现指标不在 components 里，声明无 ref，传 applicationId 反而
 * 会把序列过滤空。因此未命中指标定义时返回空 ref，由后端按 target 选序列。
 */
export function refsForMetric(
  components: ComponentCatalogEntryView[] | undefined,
  engine: string,
  metric: string,
  refs: Record<string, string>,
): Record<string, string> {
  for (const component of components ?? []) {
    if (component.serviceType !== engine) continue
    const definition = (component.metrics ?? []).find((item) => item.name === metric)
    if (!definition) continue
    const required = definition.requiredRefs ?? []
    if (required.length === 0) return {}
    const selected: Record<string, string> = {}
    for (const key of required) {
      const value = refs[key] ?? (key === "applicationId" ? refs.appId : undefined)
      if (value) selected[key] = value
    }
    return selected
  }
  return {}
}

/**
 * 决定是否发送 `rate=true`。
 *
 * 目录明确说“不是 counter / 类型未知”时自动降级为 `rate=false`，并把原因带回给 agent；
 * 目录没有该指标时保持调用方请求，由服务端做最终校验。
 */
export function decideRate(input: {
  metric: string
  requested: boolean
  semantics?: MetricCatalogView[]
  components?: ComponentCatalogEntryView[]
}): RateDecision {
  const all = input.semantics ?? []
  const found = all.find((item) => item.name === input.metric)
  if (!found) {
    return {
      rate: input.requested,
      rateApplicable: null,
      typeKnown: null,
      note: null,
    }
  }

  const typeKnown = found.typeKnown ?? Boolean(found.type)
  const rateApplicable = Boolean(found.rateApplicable) || found.type === "counter"
  if (input.requested && (!rateApplicable || !typeKnown)) {
    const reason = !typeKnown
      ? `指标 ${input.metric} 类型未知，服务端禁止 rate=true；已按 rate=false 查询原值`
      : `指标 ${input.metric} 类型为 ${found.type ?? "非 counter"}，服务端禁止 rate=true；已按 rate=false 查询原值`
    return { rate: false, rateApplicable, typeKnown, note: reason }
  }

  return { rate: input.requested, rateApplicable, typeKnown, note: null }
}
