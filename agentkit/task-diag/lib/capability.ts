/**
 * 能力视图分层：agent 只看到「逻辑通道」，运维细节只进完整能力表与报告。
 *
 * 背景：通道定义里的 `caveat` / `requires` 是写给运维的（local-disk、ES、YARN 聚合、
 * NM 目录、telemetry.backends.*）。它们不应进入 agent 的推理上下文：agent 只需要知道
 * 某条逻辑通道是否可用、覆盖什么证据；配置补齐由 diag_save_report 在报告层确定性合并。
 */
import { BUDGET, type ChannelSpec, type EngineGap, type EngineProfile } from "./constants"
import type {
  AgentCapabilityGap,
  AgentCapabilityReport,
  AgentChannel,
  CapabilityReport,
  Gap,
  Signal,
} from "./schema"

const COVERAGE: Record<string, string> = {
  "yarn-am": "AM / executor 文本日志",
  "yarn-generic": "AM / executor 文本日志",
  "spark-driver-log": "driver 文本日志",
  "spark-executor-log": "executor 文本日志",
  "flink-jm-log": "JobManager 文本日志",
  "flink-tm-log": "TaskManager 文本日志",
  "flink-tm-stdout": "TaskManager 文本日志",
  "flink-task-log": "Flink 任务日志",
  "ds-task-stdout": "调度侧任务日志",
  "ds-task-stderr": "调度侧任务日志",
  "doris-fe-log": "Doris FE 文本日志",
  "doris-be-log": "Doris BE 文本日志",
  "doris-audit": "Doris 审计 / 慢查询",
  "sr-fe-log": "StarRocks FE 文本日志",
  "sr-be-log": "StarRocks BE 文本日志",
  "sr-audit": "StarRocks 审计 / 慢查询",
  "ck-server-log": "ClickHouse server 文本日志",
  "ck-error-log": "ClickHouse 错误日志",
  "hbase-master-log": "HBase Master 文本日志",
  "hbase-rs-log": "HBase RegionServer 文本日志",
  "kafka-broker-log": "Kafka broker 文本日志",
  "kafka-controller-log": "Kafka controller 文本日志",
  "pulsar-broker-log": "Pulsar broker 文本日志",
  "pulsar-bk-log": "BookKeeper 文本日志",
}

export function coverageOf(channelId: string): string {
  return COVERAGE[channelId] ?? "服务进程文本日志"
}

/** 把运维/后端措辞收敛成 agent 能理解的逻辑能力描述。 */
export function sanitizeAgentText(text: string): string {
  return text
    .replace(/local-disk\s*\/\s*es/gi, "外部日志采集通道")
    .replace(/local-disk/gi, "外部日志采集通道")
    .replace(/elasticsearch/gi, "外部日志采集通道")
    .replace(/yarn\s+日志聚合|yarn\s+聚合日志|yarn\s+聚合|yarn\s+后端/gi, "任务日志通道")
    .replace(/node-log-root/gi, "运行中容器日志采集路径")
    .replace(/nm\s+本地目录|nm\s+日志目录|node-local/gi, "运行中容器日志采集通道")
    .replace(/telemetry\.backends\.[a-z0-9-]+(\[\])?/gi, "对应的证据采集通道")
    .replace(/telemetry\s+v1/gi, "平台")
    .replace(/shs\s+的\s*\/logs\s*返回事件日志 zip(（二进制）)?/gi, "历史服务不提供文本日志通道")
    .replace(/shs\s+的日志接口返回事件日志 zip/gi, "历史服务不提供文本日志通道")
    .replace(/shs\s+文本日志/gi, "历史服务文本日志")
    .replace(/shs/gi, "历史服务")
    .replace(/prometheus/gi, "外部指标仓库")
    .replace(/metriccatalog|runtime adapter/gi, "运行态指标接口")
    .replace(/dataforge-server/gi, "服务端")
    .replace(/__internal_schema\.audit_log|fe\.audit\.log|audit_log/gi, "审计 / 慢查询数据源")
    .replace(/system\.(query_log|parts|errors)/gi, "查询级证据接口")
    .replace(/kafka\s+adminclient/gi, "Kafka 管理接口")
    .replace(/pulsar\s+admin\s+http\s+客户端/gi, "Pulsar 管理接口")
    .replace(/hbase\s+admin\s+通道/gi, "HBase 管理接口")
    .replace(/jmx/gi, "运行态指标")
    .replace(/flink-rest|spark-shs-rest|vm-local/gi, "指标通道")
    .replace(/primary_backend_unavailable/gi, "首选指标源不可用")
    .replace(/\s+/g, " ")
    .trim()
}

function logicalReason(signal?: Signal): string {
  if (!signal) return "通道可用性未验证"
  if (signal.code === "INVALID_ARGUMENT") return signal.reason ?? "缺少业务引用"
  if (signal.code === "PROBE_FAILED" || signal.status === "unverified") return "通道可用性未验证"
  if (
    signal.code === "NOT_CONFIGURED"
    || signal.code === "DATA_TYPE_NOT_IMPLEMENTED"
    || signal.code === "BACKEND_UNAVAILABLE"
    || signal.code === "SOURCE_DEGRADED"
  ) {
    return "该证据通道当前不可用，按缺口处理"
  }
  return "该证据通道当前不可用"
}

function agentChannelOf(channel: ChannelSpec, signal: Signal | undefined): AgentChannel {
  const status = signal?.status ?? "unverified"
  return {
    id: channel.id,
    status,
    stream: channel.stream,
    coverage: coverageOf(channel.id),
    refKey: channel.refKey,
    note: status === "available" ? undefined : logicalReason(signal),
  }
}

function agentGapOf(gap: EngineGap): AgentCapabilityGap {
  return {
    signal: sanitizeAgentText(gap.signal),
    reason: sanitizeAgentText(gap.reason),
    neededCapability: sanitizeAgentText(gap.neededInterface),
  }
}

export function buildAgentCapability(input: {
  runId: string
  generatedAt: string
  engine: string
  cluster: string
  mode: "FAILED" | "SLOW"
  deployMode: "cluster" | "client" | "unknown"
  profile: EngineProfile
  diagnosable: "full" | "partial" | "none"
  metricsAvailable: boolean
  availableEvidence: string[]
  channels: { channel: ChannelSpec; signal: Signal }[]
  sharedChannels: { channel: ChannelSpec; signal: Signal }[]
  catalogOk: boolean
}): AgentCapabilityReport {
  const channels = input.channels.map((item) => agentChannelOf(item.channel, item.signal))
  const sharedChannels = input.sharedChannels.map((item) => agentChannelOf(item.channel, item.signal))

  const gaps = input.profile.gaps.map(agentGapOf)
  const addGap = (gap: AgentCapabilityGap) => {
    if (!gaps.some((item) => item.signal === gap.signal)) gaps.push(gap)
  }
  for (const item of input.channels) {
    if (item.signal.status === "available") continue
    addGap({
      signal: item.channel.id,
      reason: logicalReason(item.signal),
      code: item.signal.code,
      neededCapability: `${coverageOf(item.channel.id)}通道不可用，需要补齐对应的采集/查询能力`,
    })
  }
  for (const item of input.sharedChannels) {
    if (item.signal.status === "available") continue
    addGap({
      signal: item.channel.id,
      reason: logicalReason(item.signal),
      code: item.signal.code,
      neededCapability: `${coverageOf(item.channel.id)}通道不可用`,
    })
  }
  if (!input.metricsAvailable) {
    addGap({
      signal: "metrics",
      reason: "没有可用的结构化指标",
      neededCapability: "需要作业级指标查询能力",
    })
  }

  return {
    runId: input.runId,
    generatedAt: input.generatedAt,
    engine: input.engine,
    cluster: input.cluster,
    mode: input.mode,
    deployMode: input.deployMode,
    diagnosable: input.diagnosable,
    ceiling: input.profile.ceiling,
    ceilingReason: sanitizeAgentText(input.profile.ceilingReason),
    evidenceTier: input.profile.evidenceTier,
    evidence: input.availableEvidence,
    channels,
    sharedChannels,
    metrics: {
      available: input.metricsAvailable,
      families: input.profile.families,
      autoLimit: BUDGET.maxAutoMetrics,
    },
    gaps,
    notes: [
      "能力表只暴露逻辑通道；不要推断、复述或写入存储后端/配置键。",
      "DS 共享通道只提供调度侧证据，不能替代引擎日志。",
      input.metricsAvailable
        ? "只有指标时结论上限 L2；没有引擎日志时不要假装有行级证据。"
        : "当前没有可用的结构化指标；结论上限按 ceiling 执行。",
      ...(input.catalogOk ? [] : ["能力目录不可用，通道状态可能不完整。"]),
    ],
  }
}

/**
 * 报告阶段确定性合并：把完整能力表里的运维细节补进 findings.gaps。
 *
 * - agent 写的 gap 保留其（逻辑）reason；
 * - 同一 signal 的 neededInterface/requirements 由完整能力表补齐；
 * - agent 漏写的不可用通道/结构性缺口由这里补全。
 */
export function mergeReportGaps(
  findingGaps: Gap[],
  full: CapabilityReport | null,
  profileGaps: EngineGap[],
): Gap[] {
  const merged: Gap[] = findingGaps.map((gap) => ({
    ...gap,
    requirements: [...gap.requirements],
  }))

  const upsert = (gap: Gap) => {
    const existing = merged.find((item) => item.signal === gap.signal)
    if (!existing) {
      merged.push(gap)
      return
    }
    existing.requirements = [...new Set([...existing.requirements, ...gap.requirements])]
    existing.neededInterface = gap.neededInterface ?? existing.neededInterface
    existing.code = existing.code ?? gap.code
  }

  for (const engine of full?.engines ?? []) {
    for (const signal of engine.signals) {
      if (signal.status === "available") continue
      const needed = signal.requirements?.[0] ?? signal.reason ?? "补齐该能力"
      upsert({
        signal: signal.signal,
        reason: signal.reason ?? "能力不可用",
        code: signal.code,
        requirements: signal.requirements ?? [],
        neededInterface: needed,
      })
    }
  }

  for (const gap of profileGaps) {
    upsert({
      signal: gap.signal,
      reason: gap.reason,
      requirements: gap.neededInterface ? [gap.neededInterface] : [],
      neededInterface: gap.neededInterface,
    })
  }

  // 展示兜底：neededInterface 缺失时用 requirements[0]，避免报告出现「（未给出）」。
  for (const gap of merged) {
    if (!gap.neededInterface && gap.requirements.length > 0) {
      gap.neededInterface = gap.requirements[0]
    }
  }

  return merged.slice(0, 30)
}
