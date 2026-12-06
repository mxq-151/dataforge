/**
 * S0 目标解析。
 *
 * 显式强引用（applicationId / jobId）→ exact；
 * 任务名 → `POST /api/telemetry/v1/metadata/query { scope:"targets", taskName }`
 * （Spark SHS / Flink REST 作业清单，精确优先、必要时模糊）。
 * 多条命中返回 D02 并列出候选，不自行挑一条；没有命中返回 D01。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET, CODES, channelsOf, profileOf } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { failureOf, telemetryQuery, type TargetsData } from "../lib/telemetry"
import { discoveredStatus, normalizeDiscoveredTargets } from "../lib/targets"

const METADATA_PATH = "/api/telemetry/v1/metadata/query"

function componentFor(engine: string): string | null {
  if (engine === "flink") return "flink.jobmanager"
  if (engine === "spark") return "spark.driver"
  return null
}

/** DS 的 taskType → 引擎；只映射能唯一确定的类型，SQL/Shell 等不猜。 */
const TASK_TYPE_ENGINE: Record<string, string> = {
  spark: "spark",
  flink: "flink",
  doris: "doris",
  starrocks: "starrocks",
  clickhouse: "clickhouse",
  hbase: "hbase",
  hudi: "hudi",
  kafka: "kafka",
  pulsar: "pulsar",
}

function engineOfTaskType(taskType?: string): string | undefined {
  if (!taskType) return undefined
  return TASK_TYPE_ENGINE[taskType.trim().toLowerCase()]
}

type Candidate = {
  engine: string
  cluster: string
  confidence: "exact" | "derived" | "guessed"
  source: string
  refs: Record<string, string>
  channels: {
    serviceType: string
    componentId: string
    hostId: string
    dataTypeId: string
    stream: string
    refKey?: string
    requiredAnyRefs?: string[]
    label: string
  }[]
  deployMode: "cluster" | "client" | "unknown"
  evidence?: string
}



function channelsFor(engine: string) {
  return channelsOf(engine).map((channel) => ({
    serviceType: channel.serviceType,
    componentId: channel.componentId,
    hostId: channel.hostId,
    dataTypeId: channel.dataTypeId,
    stream: channel.stream,
    refKey: channel.refKey,
    requiredAnyRefs: channel.requiredAnyRefs,
    label: channel.label,
  }))
}

export default tool({
  description:
    "S0：把用户给的任务引用解析成引擎与作业标识（engine + cluster + refs + deployMode）。支持显式 applicationId / jobId，或按任务名解析；歧义返回 D02，解析不到返回 D01，不要自行猜测。",
  args: {
    taskInstanceId: z.union([z.string(), z.number()]).optional().describe("DS 任务实例 ID（仅记录）"),
    integrationTaskId: z.union([z.string(), z.number()]).optional().describe("数据集成任务 ID（后端无详情接口，通常解析不到）"),
    applicationId: z.string().optional().describe("YARN application id，形如 application_1730000000000_0042"),
    jobId: z.string().optional().describe("引擎作业 ID（Flink 为 32 位十六进制）"),
    engine: z.string().optional().describe("用户已明确的引擎类型，用于收窄候选"),
    taskType: z.string().optional().describe("DS 任务类型（如 SPARK / FLINK），仅用于 taskInstanceId 的引擎推导"),
    deployMode: z
      .enum(["cluster", "client", "unknown"])
      .optional()
      .describe("部署模式；未从 DS 任务定义确认时传 unknown，不要默认 cluster"),
    cluster: z.string().optional().describe("集群名，默认 default"),
    taskName: z.string().optional().describe("任务名，经 metadata/query scope=targets 精确/模糊匹配"),
    timeRange: z
      .object({ start: z.string().optional(), end: z.string().optional() })
      .optional()
      .describe("时间窗，形如 2026-11-15T09:00:00"),
  },
  async execute(args) {
    try {
      const cluster = args.cluster || "default"
      const candidates: Candidate[] = []
      const missing: string[] = []

      if (args.applicationId) {
        candidates.push({
          engine: "spark",
          cluster,
          confidence: "exact",
          source: "explicit.applicationId",
          refs: { applicationId: args.applicationId, appId: args.applicationId },
          channels: channelsFor("spark"),
          deployMode: args.deployMode ?? "unknown",
          evidence: "调用方直接提供了 applicationId",
        })
      }

      if (args.jobId) {
        candidates.push({
          engine: "flink",
          cluster,
          confidence: "exact",
          source: "explicit.jobId",
          refs: { jobId: args.jobId },
          channels: channelsFor("flink"),
          deployMode: "unknown",
          evidence: "调用方直接提供了 jobId",
        })
      }

      const taskInstanceId =
        args.taskInstanceId !== undefined && args.taskInstanceId !== null
          ? String(args.taskInstanceId)
          : undefined
      const derivedEngine = args.engine || engineOfTaskType(args.taskType)
      // 未登记引擎也要能解析出 target：S1 capabilities 会返回 D03，再走 unsupported 兜底报告。
      // 这里只判断“是否已确定引擎”，不判断“是否已登记”；否则 hudi / pulsar 会卡在 S0。
      const canResolveByTaskInstance = Boolean(taskInstanceId) && Boolean(derivedEngine)

      if (candidates.length === 0 && args.taskName && !canResolveByTaskInstance) {
        const body: Record<string, unknown> = {
          scope: "targets",
          taskName: args.taskName,
          matchMode: "auto",
          limit: 20,
        }
        if (args.engine) {
          const componentId = componentFor(args.engine)
          if (componentId) {
            body.targets = [{
              target: {
                serviceType: args.engine,
                componentId,
                hostId: "cluster",
              },
            }]
          }
        }

        const response = await telemetryQuery<TargetsData>(METADATA_PATH, body, BUDGET.apiTimeoutMs)
        const failure = failureOf(response)
        if (failure) {
          if (failure.code === "AMBIGUOUS_REFERENCE") {
            return toolFail(CODES.TARGET_AMBIGUOUS, failure.message, {
              code: failure.code,
              requirements: failure.requirements,
              hint: "列出候选让用户确认，不要自行选择。",
            })
          }
          if (failure.code === "NOT_FOUND") {
            return toolFail(CODES.TARGET_UNRESOLVED, failure.message, {
              code: failure.code,
              requirements: failure.requirements,
              missing,
            })
          }
          return toolFail(CODES.CHANNEL_UNAVAILABLE,
            `metadata/query scope=targets 不可用：${failure.code} ${failure.message}`, {
              requirements: failure.requirements,
            })
        }

        const found = normalizeDiscoveredTargets(response.data?.targets ?? [])
        const status = discoveredStatus(found)
        if (status === "ambiguous") {
          return toolOk({
            resolved: false,
            ambiguous: true,
            code: CODES.TARGET_AMBIGUOUS,
            candidates: found,
            message: `任务名「${args.taskName}」命中 ${found.length} 条作业，必须先向用户确认。`,
          })
        }
        const target = found[0]
        if (status === "none" || !target) {
          missing.push(`metadata/query scope=targets 没有返回任务名「${args.taskName}」的作业`)
        } else {
          candidates.push({
            engine: target.engine,
            cluster,
            confidence: "derived",
            source: "metadata.targets",
            refs: target.refs,
            channels: channelsFor(target.engine),
            deployMode: args.deployMode ?? "unknown",
            evidence: `metadata/query scope=targets 匹配到「${target.name || args.taskName}」`
              + ` state=${target.state}；报告中标注为 derived`,
          })
        }
      }

      // 只有 taskInstanceId 时，若任务类型能唯一映射到引擎，仍可继续：
      // 引擎级证据需要 applicationId / jobId，但 DS 调度侧任务日志是共享通道，可直接取证。
      if (taskInstanceId && candidates.length === 0 && derivedEngine) {
        candidates.push({
          engine: derivedEngine,
          cluster,
          confidence: "derived",
          source: args.engine ? "explicit.taskInstanceId+engine" : "explicit.taskInstanceId+taskType",
          refs: {
            taskInstanceId,
            ...(args.taskName ? { jobName: args.taskName } : {}),
          },
          channels: channelsFor(derivedEngine),
          deployMode: "unknown",
          evidence:
            `taskInstanceId=${taskInstanceId}；引擎由 ${args.engine ? "engine" : `taskType=${args.taskType}`} 推导；`
            + "DS 调度侧任务日志作为共享通道，引擎级证据仍需 applicationId / jobId",
        })
      }

      if (taskInstanceId && candidates.length === 0) {
        missing.push(
          `taskInstanceId=${taskInstanceId}：已拿到调度侧任务实例，但无法确定引擎；`
          + "请提供 taskType / engine / applicationId / jobId 中的任意一个。DS 任务日志会作为共享通道使用",
        )
      }

      if (args.integrationTaskId !== undefined && args.integrationTaskId !== null && candidates.length === 0) {
        missing.push("集成任务详情接口未确认，无法从 integrationTaskId 解析 jobId")
      }

      const filtered = args.engine
        ? candidates.filter((candidate) => candidate.engine === args.engine)
        : candidates

      if (filtered.length === 0) {
        return toolFail(
          CODES.TARGET_UNRESOLVED,
          "无法解析出唯一的诊断目标。请向用户补问：任务实例 ID / applicationId / jobId / taskType 中的任意一个，或提供任务名与时间窗。",
          {
            missing,
            hint: "不要自行选择一个引擎或作业继续下结论。",
          },
        )
      }

      if (filtered.length > 1) {
        return toolOk({
          resolved: false,
          ambiguous: true,
          code: CODES.TARGET_AMBIGUOUS,
          candidates: filtered,
          message: "存在多个候选，必须先向用户确认是哪一个。",
        })
      }

      const chosen = filtered[0]
      const profile = profileOf(chosen.engine)
      return toolOk({
        resolved: true,
        ambiguous: false,
        candidate: chosen,
        engine: chosen.engine,
        engineLabel: profile?.label ?? chosen.engine,
        ceiling: profile?.ceiling ?? "L4",
        ceilingReason: profile?.ceilingReason ?? "未登记引擎",
        evidenceTier: profile?.evidenceTier ?? "none",
        degradeChain: profile?.degradeChain ?? [],
        taskName: args.taskName,
        timeRange: args.timeRange,
        missing,
        note:
          chosen.confidence === "exact"
            ? "强引用可直接进入能力判定与路由。"
            : "derived/guessed 级别：报告中必须标注为推测来源，结论最高 L3；若只有 taskInstanceId，DS 任务日志属于调度侧证据，不能冒充引擎级证据。",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
