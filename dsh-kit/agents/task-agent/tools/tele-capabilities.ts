/**
 * S1 能力画像 + 建立运行作用域（写 scope 票据；S1.8 已改为 SLOW baseline，不再建 scope）。
 *
 * 唯一事实源改为 telemetry v1：
 * - `POST /api/telemetry/v1/metrics/query`（mode=catalog）给出「数据类型 × 支持的后端」；
 * - 结构化运行态指标也走 metrics/query（spark-shs-rest / flink-rest / VM），
 *   runtime 端点族已下线；目录里没有指标定义时只能标 unverified，不能当成 0。
 *
 * 能力判定必须返回 typed code + `requirements[]`：不可用时只写「缺少能力」不算完成，
 * 必须给出要补的配置键或接口。目录里的 local-disk / elasticsearch / yarn 是 host 无关的
 * 后端声明，这里不拿诊断目标的 cluster 去比较，否则各引擎会被永久判成不可用。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import {
  BUDGET,
  CODES,
  ENGINE_PROFILES,
  SHARED_CHANNELS,
  backendTargetOf,
  channelRefStatus,
  newRunId,
  profileOf,
  targetPath,
  capabilitiesPath,
  capabilitiesFullPath,
  type ChannelSpec,
} from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import {
  failureOf,
  requirementTexts,
  telemetryQuery,
  type BackendWarningView,
  type CatalogData,
  type ComponentCatalogEntryView,
  type EngineEvidenceView,
  type LogData,
  type LogStreamDefinitionView,
  type MetricCatalogView,
} from "../lib/telemetry"
import { initBudget } from "../lib/budget"
import { buildScope, saveScope, assertWorkspace } from "../lib/scope"
import { nowIso, writeJsonAtomic } from "../../../shared/lib/io"
import {
  availableMetricSemantics,
  familyOfMetric,
  metricNamesForFamily,
} from "../lib/metrics"
import {
  AgentCapabilityReportSchema,
  CapabilityReportSchema,
  TargetSchema,
  type EngineCapability,
  type Signal,
  type Target,
} from "../lib/schema"
import { buildAgentCapability } from "../lib/capability"

const CATALOG_PATH = "/api/telemetry/v1/metrics/query"

function runtimeConfigKey(engine: string): string {
  return engine === "spark" ? "telemetry.backends.spark-shs-rest[]" : "telemetry.backends.flink-rest[]"
}

export default tool({
  description:
    "S1：生成引擎能力画像并建立本次运行的作用域票据（scope.json）。一次调用完成：读目录 → 判断每条逻辑通道可用性 → 落 capabilities.json（agent 逻辑视图）/ capabilities.full.json（运维细节）/ target.json / scope.json / budget.json → 返回 runId。编排器必须先把 runId 交给对应引擎 agent。",
  args: {
    engine: z.string().min(1).describe("引擎类型：spark / flink / doris / starrocks / clickhouse / hbase / kafka"),
    mode: z.enum(["FAILED", "SLOW"]).describe("诊断类型"),
    cluster: z.string().optional().describe("集群名，默认 default"),
    runId: z.string().optional().describe("已存在的 runId；不传则新建"),
    target: z
      .object({
        taskInstanceId: z.string().optional(),
        applicationId: z.string().optional(),
        jobId: z.string().optional(),
        taskName: z.string().optional(),
        deployMode: z.enum(["cluster", "client", "unknown"]).optional(),
        timeRange: z.object({ start: z.string().optional(), end: z.string().optional() }).optional(),
      })
      .optional()
      .describe("S0 解析出的目标；缺省时从 refs 推导"),
  },
  async execute(args, context) {
    try {
      assertWorkspace(context.directory)
      const root = context.directory
      const cluster = args.cluster || "default"
      const profile = profileOf(args.engine)
      if (!profile) {
        return toolFail(CODES.ENGINE_UNSUPPORTED, `未登记的引擎类型：${args.engine}。请走兜底报告（local-diag-unsupported-report）。`)
      }

      const refs: Record<string, string> = {
        ...(args.target?.applicationId ? { applicationId: args.target.applicationId, appId: args.target.applicationId } : {}),
        ...(args.target?.jobId ? { jobId: args.target.jobId } : {}),
        ...(args.target?.taskInstanceId ? { taskInstanceId: args.target.taskInstanceId } : {}),
      }
      const taskName = args.target?.taskName

      const problems: string[] = []
      let components: ComponentCatalogEntryView[] = []
      let metricSemantics: MetricCatalogView[] = []
      let catalogWarnings: BackendWarningView[] = []
      let catalogFailure: ReturnType<typeof failureOf> = null

      try {
        const response = await telemetryQuery<CatalogData>(
          CATALOG_PATH,
          { mode: "catalog" },
          BUDGET.apiTimeoutMs,
        )
        catalogFailure = failureOf(response)
        if (catalogFailure) {
          problems.push(`v1 目录读取失败：${catalogFailure.code} ${catalogFailure.message}`)
        } else {
          components = response.data?.components ?? []
          metricSemantics = response.data?.metricSemantics ?? []
          catalogWarnings = response.data?.warnings ?? []
        }
      } catch (error) {
        problems.push(`v1 目录调用失败：${error instanceof Error ? error.message : String(error)}`)
      }

      const signals: Signal[] = []
      const availableChannelIds: string[] = []
      const unavailable: { id: string; reason: string }[] = []

      for (const channel of profile.channels) {
        const evaluated = await evaluateLogChannel(channel, components, refs, taskName, catalogFailure)
        signals.push(evaluated.signal)
        if (evaluated.signal.status === "available") availableChannelIds.push(channel.id)
        else unavailable.push({ id: channel.id, reason: evaluated.signal.reason ?? "能力表判定不可用" })
      }

      // DS 调度侧任务日志：跨引擎共享，单独探测，不能算进引擎画像的 availableChannelIds。
      const sharedSignals: Signal[] = []
      const availableSharedChannelIds: string[] = []
      for (const channel of SHARED_CHANNELS) {
        const evaluated = await evaluateLogChannel(channel, components, refs, taskName, catalogFailure)
        sharedSignals.push(evaluated.signal)
        if (evaluated.signal.status === "available") availableSharedChannelIds.push(channel.id)
        else unavailable.push({ id: channel.id, reason: evaluated.signal.reason ?? "能力表判定不可用" })
      }

      // 结构化指标：metricSemantics 是运行时发现后的权威视图；components[].metrics 是手工语义。
      const availableSemantics = availableMetricSemantics(metricSemantics, args.engine)
      let metricsAvailable = false
      for (const family of profile.families) {
        const names = metricNamesForFamily(metricSemantics, components, args.engine, family)
        if (names.length > 0) metricsAvailable = true
        const semanticTypes = availableSemantics
          .filter((metric) => familyOfMetric(metric.name) === family)
          .map((metric) => metric.type)
          .filter(Boolean)
        signals.push({
          signal: `metrics.${family}`,
          status: names.length === 0 ? "unverified" : "available",
          via: "/api/telemetry/v1/metrics/query",
          verified: names.length > 0,
          detail:
            names.length === 0
              ? "目录与运行时发现都没有该族指标，取数时可能缺席（不等于 0）"
              : `${names.length} 个可用指标${semanticTypes.length > 0 ? `（类型：${[...new Set(semanticTypes)].join("/")}）` : ""}`,
          requirements: names.length === 0
            ? [
                `${runtimeConfigKey(args.engine)}: 配置 REST 地址或 VictoriaMetrics 抓取`,
                "确认该引擎版本暴露对应字段；不要用其他族的指标替代",
              ]
            : [],
        })
      }

      // 引擎结构化证据（当前只有 Flink exception_summary）：目录声明 + 后端 implemented 才可用。
      const evidenceSignals: Signal[] = []
      const availableEvidence: string[] = []
      const evidenceDefinitions = new Map<string, EngineEvidenceView>()
      for (const entry of components.filter((component) => component.serviceType === args.engine)) {
        for (const evidence of entry.engineEvidence ?? []) {
          if (evidence.name) evidenceDefinitions.set(evidence.name, evidence)
        }
      }
      for (const [name, evidence] of evidenceDefinitions) {
        const implemented = (evidence.supportedBackends ?? []).filter((backend) => backend.status === "implemented")
        const signal: Signal = {
          signal: `evidence.${name}`,
          status: implemented.length > 0 ? "available" : "unavailable",
          via: "/api/telemetry/v1/exceptions/query",
          detail:
            implemented.length > 0
              ? `目录声明 ${implemented.map((backend) => backend.backendId ?? backend.backendType).join(",")}；实例配置未探测，取数失败时按缺口处理`
              : "目录未声明可用的结构化证据后端",
          requirements: implemented.length > 0
            ? []
            : ["在 SeedCatalogContributor 中为该组件声明 engineEvidence 与 implemented 后端"],
        }
        evidenceSignals.push(signal)
        if (signal.status === "available") availableEvidence.push(name)
      }
      signals.push(...evidenceSignals)

      const engineAvailableSignals = signals.filter((signal) => signal.status === "available").length
      let diagnosable: EngineCapability["diagnosable"]
      if (engineAvailableSignals === 0 && availableSharedChannelIds.length === 0) diagnosable = "none"
      else if (metricsAvailable && availableChannelIds.length > 0) diagnosable = "full"
      else diagnosable = "partial"

      const runId = args.runId || newRunId(args.engine)
      const generatedAt = nowIso()

      const targetCandidate: Partial<Target> = {
        engine: args.engine,
        cluster,
        taskName,
        deployMode: args.target?.deployMode ?? "unknown",
        taskInstanceId: args.target?.taskInstanceId,
        applicationId: args.target?.applicationId,
        appId: args.target?.applicationId,
        jobId: args.target?.jobId,
        ref: refs,
        timeRange: args.target?.timeRange,
      }
      const target = TargetSchema.parse(targetCandidate)

      // scope 是 agent 可读的安全票据：不可用原因只写逻辑结论，运维细节留在完整能力表。
      const scopeUnavailable = unavailable.map((item) => ({
        id: item.id,
        reason: "能力表判定不可用",
      }))
      const scope = buildScope({
        runId,
        engine: args.engine,
        mode: args.mode,
        target,
        availableChannelIds,
        availableSharedChannelIds,
        unavailable: scopeUnavailable,
        calls: BUDGET.roundCalls,
      })

      const capability: EngineCapability = {
        engine: args.engine,
        cluster,
        diagnosable,
        signals,
        diagnosisTypes: ["FAILED", "SLOW"],
        limits: { maxLines: BUDGET.pageLines, maxBytes: BUDGET.pageBytes, maxComponents: 100, maxVertices: 20 },
        evidence: availableEvidence,
        metricSemantics: availableSemantics.slice(0, 500),
        sharedChannelIds: availableSharedChannelIds,
      }

      const fullReport = CapabilityReportSchema.parse({
        runId,
        generatedAt,
        engines: [capability],
        degraded: problems.length > 0 || catalogWarnings.length > 0,
      })

      const engineChannelSignals = profile.channels.map((channel, index) => ({
        channel,
        signal: signals[index],
      }))
      const sharedChannelSignals = SHARED_CHANNELS.map((channel, index) => ({
        channel,
        signal: sharedSignals[index],
      }))
      const catalogOk = !catalogFailure && problems.length === 0
      const agentCapability = AgentCapabilityReportSchema.parse(
        buildAgentCapability({
          runId,
          generatedAt,
          engine: args.engine,
          cluster,
          mode: args.mode,
          deployMode: target.deployMode,
          profile,
          diagnosable,
          metricsAvailable,
          availableEvidence,
          channels: engineChannelSignals,
          sharedChannels: sharedChannelSignals,
          catalogOk,
        }),
      )

      writeJsonAtomic(targetPath(root, runId), target)
      // agent 只读逻辑视图；存储后端/配置键/指标目录只写入完整能力表，供报告与运维使用。
      writeJsonAtomic(capabilitiesPath(root, runId), agentCapability)
      writeJsonAtomic(capabilitiesFullPath(root, runId), fullReport)
      saveScope(root, scope)
      initBudget(root, runId, { calls: BUDGET.roundCalls, bytes: BUDGET.scanBytes })

      return toolOk({
        runId,
        engine: args.engine,
        engineLabel: profile.label,
        diagnosable,
        catalogOk,
        deployMode: target.deployMode,
        scopeNote:
          diagnosable === "none"
            ? availableSharedChannelIds.length > 0
              ? "没有可用的引擎级通道；DS 调度侧任务日志可用，只能给调度侧结论，不得冒充引擎级证据。"
              : "没有任何可用通道：引擎 agent 只能输出 UNRESOLVED 与缺口清单，不得给出归因。"
            : availableChannelIds.length === 0
              ? "没有可用的引擎日志通道；可使用结构化指标与 DS 共享任务日志，禁止编造日志证据。"
              : "允许通道已写入 scope.json；引擎 agent 只能调用已授权的通道。",
        ceiling: profile.ceiling,
        ceilingReason: agentCapability.ceilingReason,
        evidenceTier: profile.evidenceTier,
        configOnly: profile.configOnly ?? false,
        handoffFrom: profile.handoffFrom ?? null,
        allowedChannelIds: availableChannelIds,
        allowedSharedChannelIds: availableSharedChannelIds,
        availableEvidence: agentCapability.evidence,
        channels: agentCapability.channels,
        sharedChannels: agentCapability.sharedChannels,
        metrics: agentCapability.metrics,
        gaps: agentCapability.gaps,
        notes: agentCapability.notes,
        nextAction:
          diagnosable === "none" || (availableChannelIds.length === 0 && availableSharedChannelIds.length === 0)
            ? profile.configOnly
              ? "该引擎环境未部署：只输出「无法定位 + 配置层验证路径」。"
              : metricsAvailable
                ? "派发引擎 agent：只使用结构化指标；日志缺口写进 gaps，不得编造。"
                : "无可用通道：输出 UNRESOLVED + neededInterface，不要假装有作业级证据。"
            : availableChannelIds.length === 0
              ? "派发引擎 agent：可使用指标与 DS 共享任务日志；引用 DS 日志时必须注明是调度侧证据。"
              : "派发引擎 agent（runId 必传）。",
        agent: ENGINE_PROFILES[args.engine as keyof typeof ENGINE_PROFILES]?.agent ?? null,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

type LogChannelEvaluation = {
  signal: Signal
}

async function evaluateLogChannel(
  channel: ChannelSpec,
  components: ComponentCatalogEntryView[],
  refs: Record<string, string>,
  taskName: string | undefined,
  catalogFailure: ReturnType<typeof failureOf>,
): Promise<LogChannelEvaluation> {
  const base = {
    signal: channel.id,
    dataTypeId: channel.dataTypeId,
    stream: channel.stream,
    need: channel.caveat,
  }

  if (catalogFailure) {
    return {
      signal: {
        ...base,
        status: "unavailable",
        reason: `v1 目录不可用：${catalogFailure.code}`,
        code: "SOURCE_DEGRADED",
        requirements: ["确认 dataforge-server 已启动且 /api/telemetry/v1/metrics/query（mode=catalog）可访问"],
      },
    }
  }

  const entry = components.find(
    (item) => item.serviceType === channel.serviceType && item.componentId === channel.componentId,
  )
  if (!entry) {
    return {
      signal: {
        ...base,
        status: "unavailable",
        reason: `目录未纳入 ${channel.serviceType}/${channel.componentId}`,
        code: "NOT_CONFIGURED",
        requirements: [`在 SeedCatalogContributor / 自定义目录中声明 ${channel.serviceType}/${channel.componentId}`],
      },
    }
  }

  const definition = findStream(entry, channel)
  if (!definition) {
    return {
      signal: {
        ...base,
        status: "unavailable",
        reason: `目录未声明 ${channel.dataTypeId}/${channel.stream}`,
        code: "DATA_TYPE_NOT_IMPLEMENTED",
        requirements: [`目录补充 ${channel.componentId} 的 ${channel.dataTypeId}/${channel.stream} 定义`],
      },
    }
  }

  const backends = definition.supportedBackends ?? []
  const implemented = backends.filter((backend) => backend.status === "implemented")
  const declared = backends.filter((backend) => backend.status === "declared_not_implemented")
  if (implemented.length === 0) {
    const requirements = [
      ...requirementTexts({ requirements: definition.requirements }),
      ...declared.map((backend) => `${backend.backendType ?? backend.backendId}: ${backend.notes ?? "尚未实现"}`),
    ]
    return {
      signal: {
        ...base,
        status: "unavailable",
        reason:
          declared.length > 0
            ? `${channel.dataTypeId}/${channel.stream} 已声明但尚未实现`
            : `没有可用的日志后端：${channel.dataTypeId}/${channel.stream}`,
        code: declared.length > 0 ? "DATA_TYPE_NOT_IMPLEMENTED" : "NOT_CONFIGURED",
        detail: `backends=${backends.map((backend) => `${backend.backendType ?? backend.backendId}:${backend.status ?? ""}`).join(",")}`,
        requirements: requirements.length > 0 ? requirements : ["配置 telemetry.backends 中对应的日志后端"],
      },
    }
  }

  const refStatus = channelRefStatus(channel, refs, taskName)
  if (!refStatus.ok) {
    return {
      signal: {
        ...base,
        status: "unavailable",
        reason: `缺少业务引用：${refStatus.missing.join("、")}`,
        code: "INVALID_ARGUMENT",
        requirements: refStatus.missing.map((item) => `${item}: 从任务详情或 S0 解析结果补齐`),
      },
    }
  }

  // v1 目录只声明「哪些后端类型支持该数据类型」，不暴露实例是否真的配置。
  // 用一次 64 字节、哨兵关键词的最小查询做配置探测：配置了 → ok（通常 empty），
  // 没配置 → NOT_CONFIGURED + 配置键。这样能力表不会把「目录支持」误报成「本环境可用」。
  const probe = await probeBackend(channel, refs, taskName, base)
  if (probe) return probe

  return {
    signal: {
      ...base,
      status: "available",
      via: "/api/telemetry/v1/logs/query",
      detail: `backends=${implemented.map((backend) => backend.backendType ?? backend.backendId).join(",")}（配置探测通过）`,
      requirements: [],
    },
  }
}

async function probeBackend(
  channel: ChannelSpec,
  refs: Record<string, string>,
  taskName: string | undefined,
  base: { signal: string; dataTypeId: string; stream: string; need: string | undefined },
): Promise<LogChannelEvaluation | null> {
  const probeRef = probeRefOf(channel, refs, taskName)
  if (channel.serviceType === "ds" && !probeRef.jobId) {
    return {
      signal: {
        ...base,
        status: "unverified",
        reason: "缺少 taskInstanceId，DS 任务日志探测跳过（jobName 不全局唯一，不在能力探测阶段扫描）",
        code: "INVALID_ARGUMENT",
        requirements: ["ref.taskInstanceId: 提供 DS 任务实例 ID 后再授权共享日志通道"],
      },
    }
  }
  if (channel.dataTypeId === "log.task" && !probeRef.taskId && !probeRef.jobName && !probeRef.jobId) return null

  try {
    const response = await telemetryQuery<LogData>(
      "/api/telemetry/v1/logs/query",
      {
        mode: "data",
        dataType: channel.dataTypeId,
        stream: channel.stream,
        target: backendTargetOf(channel),
        ref: probeRef,
        keywords: ["__df_capability_probe__"],
        limit: 1,
        maxBytes: 64,
        includeBackendCandidates: true,
      },
      BUDGET.probeTimeoutMs,
    )
    const failure = failureOf(response)
    if (!failure) return null
    return {
      signal: {
        ...base,
        status: failure.code === "NO_LOG_CONTENT"
          ? "available"
          : failure.outcome === "failed"
            ? "unverified"
            : "unavailable",
        reason: `${failure.code}: ${failure.message}`,
        code: failure.code,
        detail: `跳过：${(failure.backend?.skipped ?? []).map((item) => `${item.backendType ?? item.backendId}:${item.code ?? ""}`).join(",") || "无"}`,
        requirements: failure.requirements,
      },
    }
  } catch (error) {
    return {
      signal: {
        ...base,
        status: "unverified",
        reason: `配置探测失败：${error instanceof Error ? error.message : String(error)}`,
        code: "PROBE_FAILED",
        requirements: ["确认 dataforge-server 已启动且 /api/telemetry/v1/logs/query 可访问"],
      },
    }
  }
}

/** log.task 的探测 ref 按后端语义映射：Spark 用 applicationId 当 taskId，Flink 用任务名当 jobName。 */
function probeRefOf(
  channel: ChannelSpec,
  refs: Record<string, string>,
  taskName?: string,
): Record<string, string> {
  if (channel.serviceType === "ds") {
    const jobId = refs.taskInstanceId || refs.jobId
    const jobName = refs.jobName || taskName
    return {
      ...(jobId ? { jobId } : {}),
      ...(jobName ? { jobName } : {}),
      ...(refs.workflowInstanceId ? { workflowInstanceId: refs.workflowInstanceId } : {}),
      ...(refs.projectCode ? { projectCode: refs.projectCode } : {}),
    }
  }
  if (channel.dataTypeId !== "log.task") return { ...refs }
  const applicationId = refs.applicationId || refs.appId
  const jobIdAsApp = refs.jobId && /^application_\d+_\d+$/.test(refs.jobId) ? refs.jobId : undefined
  const taskId = refs.taskId || applicationId || jobIdAsApp
  const jobName = refs.jobName || taskName
  return {
    ...(taskId ? { taskId } : {}),
    ...(jobName ? { jobName } : {}),
  }
}

function findStream(entry: ComponentCatalogEntryView, channel: ChannelSpec): LogStreamDefinitionView | null {
  return (
    (entry.logStreams ?? []).find(
      (item) => item.dataType === channel.dataTypeId && item.stream === channel.stream,
    ) ?? null
  )
}


