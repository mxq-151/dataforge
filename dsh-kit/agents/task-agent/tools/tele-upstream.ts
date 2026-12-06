/**
 * S1.7 上游取证（复合工作流工具，确定性）。
 *
 * 把原 diag-upstream 子 Agent 的「主路径」固化为一次编排动作：
 *   gate 生成 → 血缘（hive → kafka 回退）→ DS 实例对齐 → 任务定义 → 生产任务日志
 * → upstream.json。
 *
 * 输出契约（方案 §2.6）：
 *   { status: resolved|backend_missing|unresolved,
 *     upstreamPath, ambiguities: [{type, detail, candidates?}], gaps: [] }
 *
 * ambiguities 语义：只有「diag-upstream 子 Agent 能通过继续取证解决的分支」才进
 * ambiguities（实例对不上 / 多 producer 冲突）；需要用户给信息的（无数据集上下文、
 * 血缘查不到且无提示）与后端缺接口的（backend_missing）都只进 gaps，不派子 Agent。
 *
 * 预算口径：本工具对外计 1 次编排动作；内部原子调用如实记入 budget.json
 * （典型 5–7 次）。禁止编排器绕过本工具直接编排原子取证序列（硬约束 12）。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { gatePath, upstreamResultPath } from "../lib/constants"
import { readJson } from "../../../shared/lib/io"
import { toolError } from "../lib/http"
import { toolOk } from "../../../shared/lib/http"
import { loadScope } from "../lib/scope"
import { nowIso, writeJsonAtomic } from "../../../shared/lib/io"
import type { GateContext } from "../lib/gate"
import type { Gap } from "../lib/schema"
import type { UpstreamJob, UpstreamResult } from "../lib/audit"
import collectLogs from "./tele-logs"
import traceUpstream from "./tele-lineage"
import listInstances from "./tele-instances"
import collectDefinition from "./tele-task-definition"

type GateFile = { gate?: GateContext }

export type UpstreamAmbiguity = {
  type: "producer_instance_unmatched" | "ambiguous_producers"
  detail: string
  candidates?: { taskInstanceId?: string; taskName?: string; state?: string; endTime?: string }[]
}

type TraceResult = {
  ok?: boolean
  status?: "resolved" | "backend_missing" | "unresolved"
  outcome?: string
  dataset?: { type?: string; name?: string; partition?: string | null }
  producers?: UpstreamJob[]
  gaps?: Gap[]
}

type InstanceItem = {
  taskInstanceId?: string | null
  taskName?: string | null
  workflowName?: string | null
  workflowInstanceId?: string | null
  state?: string | null
  startTime?: string | null
  endTime?: string | null
  applicationId?: string | null
}

type InstancesResult = {
  ok?: boolean
  count?: number
  items?: InstanceItem[]
  matched?: InstanceItem & { deltaMs?: number | null } | null
}

type DefinitionResult = {
  ok?: boolean
  found?: boolean
  taskInstanceId?: string | null
  taskType?: string | null
  rawScript?: string | null
  mainClass?: string | null
  mainJar?: string | null
  packPath?: string
  gaps?: Gap[]
}

type LogsResult = { ok?: boolean; packPath?: string; lines?: number }

function parse<T>(result: unknown): T | null {
  if (typeof result !== "string") return (result as T) ?? null
  try {
    return JSON.parse(result) as T
  } catch {
    return null
  }
}

function minutesAround(startIso?: string, endIso?: string, padMinutes = 10) {
  const pad = padMinutes * 60_000
  const end = Date.parse(endIso ?? "")
  const start = Date.parse(startIso ?? "")
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  return {
    start: new Date(Math.max(0, start - pad)).toISOString(),
    end: new Date(end + pad).toISOString(),
  }
}

/** FAILED 优先、结束时间最晚的 producer 作为主追查对象。 */
function primaryProducerOf(producers: UpstreamJob[]): UpstreamJob | null {
  if (producers.length === 0) return null
  const failed = producers.filter((item) => /FAIL|ERROR|KILLED/i.test(item.state ?? ""))
  const pool = failed.length > 0 ? failed : producers
  return [...pool].sort((a, b) => Date.parse(b.endedAt ?? b.lastRunAt ?? "") - Date.parse(a.endedAt ?? a.lastRunAt ?? ""))[0]
}

function failedAndSucceededBoth(producers: UpstreamJob[]): boolean {
  return (
    producers.some((item) => /FAIL|ERROR|KILLED/i.test(item.state ?? ""))
    && producers.some((item) => /SUCCESS|COMPLETED/i.test(item.state ?? ""))
  )
}

export default tool({
  description:
    "S1.7：上游取证复合工具（确定性主路径，1 次编排动作）：生成校验器上下文 → 血缘反查生产任务（hive 查不到自动回退 kafka topic）→ DS 实例对齐 → 任务定义与生产任务日志。产出 upstream.json 与 ambiguities[]；ambiguities 为空时不得再派 diag-upstream 子 Agent。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    datasetType: z.enum(["hive_table", "kafka_topic", "jfs_path", "unknown"]).optional(),
    datasetName: z.string().optional().describe("数据集名；缺省从 gate.json 推断"),
    partition: z.string().optional().describe("目标分区；缺省从 gate.json 推断"),
    upstreamWriterHint: z.string().optional().describe("已知上游写入/生产任务名；血缘查不到时按名字检索实例的兜底"),
    upstreamTaskInstanceId: z.string().optional().describe("用户/编排器已知的生产任务实例 ID；提供时跳过实例检索"),
    skipProducerLog: z.boolean().optional().describe("跳过生产任务日志取证（默认 false）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      const ambiguities: UpstreamAmbiguity[] = []
      const evidence: string[] = []
      const gaps: Gap[] = []

      // ── 1. 校验器上下文（gate.json）与数据集标识 ─────────────────────────
      let gate: GateContext | null = readJson<GateFile>(gatePath(root, args.runId))?.gate ?? null
      if (!gate && scope.target?.taskInstanceId) {
        const gateLog = parse<LogsResult>(
          await collectLogs.execute({ runId: args.runId, channelId: "ds-task-stdout" } as never, context),
        )
        if (gateLog?.ok) {
          gate = readJson<GateFile>(gatePath(root, args.runId))?.gate ?? null
        }
      }
      const datasetType =
        args.datasetType ?? (gate?.topic && !gate?.table ? "kafka_topic" : gate?.table ? "hive_table" : "unknown")
      const datasetName = args.datasetName ?? gate?.table ?? gate?.topic
      const partition = args.partition ?? gate?.partition

      if (!datasetName) {
        const result: UpstreamResult = {
          runId: args.runId,
          generatedAt: nowIso(),
          status: "unresolved",
          producers: [],
          gaps: [
            {
              signal: "数据集标识",
              reason: "没有 gate.json（校验器日志未抽取到表/分区/topic），也没有显式 datasetName。",
              code: "DATASET_CONTEXT_MISSING",
              requirements: [
                "提供 datasetName（Hive 表名或 Kafka topic）",
                "或先由 tele-logs 取校验器日志生成 gate.json",
              ],
              neededInterface: "校验器日志抽取 / 数据集标识",
            },
          ],
          evidence: ["dataset=unknown:missing"],
        }
        writeJsonAtomic(upstreamResultPath(root, args.runId), result)
        return toolOk({
          runId: args.runId,
          status: result.status,
          upstreamPath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
          ambiguities,
          dataset: null,
          producers: [],
          gaps: result.gaps,
          note: "缺数据集上下文：向用户索要表名/topic 或生产任务实例 ID，不要派 diag-upstream（它同样拿不到）。",
        })
      }
      evidence.push(
        `dataset=${datasetType}:${datasetName}${partition ? ` partition=${partition}` : ""}`,
        ...(gate
          ? [`gate: partition_exists=${String(gate.partitionExists)} actual_rows=${gate.actualRows ?? "?"} snapshots=${gate.snapshots.length}`]
          : []),
      )

      // ── 2. 血缘反查（hive → kafka 确定性回退）───────────────────────────
      const trace = parse<TraceResult>(
        await traceUpstream.execute(
          {
            runId: args.runId,
            datasetType,
            datasetName,
            ...(partition ? { partition } : {}),
          } as never,
          context,
        ),
      )
      let producers: UpstreamJob[] = trace?.producers ?? []
      let status: UpstreamResult["status"] =
        producers.length > 0 ? "resolved" : trace?.status === "backend_missing" ? "backend_missing" : "unresolved"
      let datasetEcho = trace?.dataset ?? { type: datasetType, name: datasetName, partition }

      if (producers.length === 0 && status === "unresolved" && datasetType === "hive_table" && gate?.topic) {
        // Hive 写入侧不一定上报 OpenLineage；Kafka 生产者通常有记录——确定性回退。
        const topicTrace = parse<TraceResult>(
          await traceUpstream.execute(
            { runId: args.runId, datasetType: "kafka_topic", datasetName: gate.topic } as never,
            context,
          ),
        )
        producers = topicTrace?.producers ?? []
        status = producers.length > 0 ? "resolved" : topicTrace?.status === "backend_missing" ? "backend_missing" : "unresolved"
        if (producers.length > 0) {
          evidence.push(`lineage.fallback dataset=kafka_topic:${gate.topic}`)
        }
      }
      // resolved（含 kafka 回退命中）时，「未命中」类缺口失效：回退路径已在 evidence 里留痕。
      gaps.push(...(trace?.gaps ?? []).filter((gap) =>
        status !== "resolved"
        || !["LINEAGE_BACKEND_MISSING", "NO_PRODUCER_IN_LINEAGE", "DATASET_NOT_IN_LINEAGE"].includes(gap.code ?? "")
      ))

      // ── 3. 血缘未命中时的提示兜底（writerHint / 已知实例 ID）─────────────
      let matched: (InstanceItem & { deltaMs?: number | null }) | null = null
      if (producers.length === 0 && status === "unresolved") {
        if (args.upstreamTaskInstanceId) {
          producers = [
            {
              jobName: args.upstreamWriterHint ?? "unknown",
              taskInstanceId: args.upstreamTaskInstanceId,
              state: "UNKNOWN",
            },
          ]
          matched = { taskInstanceId: args.upstreamTaskInstanceId, state: "UNKNOWN" }
          status = "resolved"
          evidence.push(`producer matched by given taskInstanceId=${args.upstreamTaskInstanceId}（血缘未确认）`)
        } else if (args.upstreamWriterHint) {
          const hinted = parse<InstancesResult>(
            await listInstances.execute(
              {
                runId: args.runId,
                mode: "task",
                taskName: args.upstreamWriterHint,
                state: "FAILURE",
                limit: 5,
              } as never,
              context,
            ),
          )
          const items = hinted?.items ?? []
          if (items.length === 1) {
            const [only] = items
            producers = [
              {
                jobName: args.upstreamWriterHint,
                taskInstanceId: only.taskInstanceId ?? undefined,
                workflowInstanceId: only.workflowInstanceId ?? undefined,
                workflowName: only.workflowName ?? undefined,
                state: only.state ?? "UNKNOWN",
                endedAt: only.endTime ?? undefined,
                startedAt: only.startTime ?? undefined,
              },
            ]
            matched = { ...only, deltaMs: null }
            status = "resolved"
            evidence.push(`producer matched by writerHint=${args.upstreamWriterHint} taskInstanceId=${only.taskInstanceId ?? "?"}（血缘未确认）`)
          } else if (items.length > 1) {
            ambiguities.push({
              type: "producer_instance_unmatched",
              detail: `writerHint=${args.upstreamWriterHint} 命中 ${items.length} 个失败实例，无法唯一对齐。`,
              candidates: items.slice(0, 5).map((item) => ({
                taskInstanceId: item.taskInstanceId ?? undefined,
                taskName: item.taskName ?? undefined,
                state: item.state ?? undefined,
                endTime: item.endTime ?? undefined,
              })),
            })
          } else {
            gaps.push({
              signal: "上游生产任务",
              reason: `血缘未命中，且按提示任务名 ${args.upstreamWriterHint} 未检索到失败实例（只说明血缘/实例检索缺失，不等于调度未触发）。`,
              code: "LINEAGE_MISS",
              requirements: ["向用户索要生产任务实例 ID", "或确认写入任务名/时间窗"],
              neededInterface: "上游生产任务实例",
            })
          }
        }
      }

      // ── 4. 实例对齐（血缘 resolved 但缺 taskInstanceId 时）────────────────
      const primary = primaryProducerOf(producers)
      if (primary && !matched) {
        if (args.upstreamTaskInstanceId) {
          matched = { taskInstanceId: args.upstreamTaskInstanceId, state: primary.state ?? "UNKNOWN" }
          primary.taskInstanceId = args.upstreamTaskInstanceId
        } else if (primary.taskInstanceId) {
          matched = { taskInstanceId: primary.taskInstanceId, state: primary.state ?? "UNKNOWN" }
          evidence.push(`producer already has taskInstanceId=${primary.taskInstanceId}`)
        } else {
          const timeRange = minutesAround(primary.startedAt, primary.endedAt ?? primary.lastRunAt)
          if (timeRange) {
            const byWindow = parse<InstancesResult>(
              await listInstances.execute(
                {
                  runId: args.runId,
                  mode: "task",
                  state: "FAILURE",
                  timeRange,
                  matchProducerEndedAt: primary.endedAt ?? primary.lastRunAt,
                } as never,
                context,
              ),
            )
            if (byWindow?.matched?.taskInstanceId) {
              matched = byWindow.matched
            } else {
              const byName = parse<InstancesResult>(
                await listInstances.execute(
                  {
                    runId: args.runId,
                    mode: "task",
                    taskName: primary.jobName,
                    timeRange,
                    limit: 10,
                  } as never,
                  context,
                ),
              )
              if (byName?.matched?.taskInstanceId) {
                matched = byName.matched
              } else if ((byName?.items ?? []).length === 1) {
                const [only] = byName.items as InstanceItem[]
                matched = { ...only, deltaMs: null }
              } else {
                const windowItems = byWindow?.items ?? []
                const nameItems = byName?.items ?? []
                const pool = windowItems.length > 0 ? windowItems : nameItems
                const candidates = pool.slice(0, 5).map((item) => ({
                  taskInstanceId: item.taskInstanceId ?? undefined,
                  taskName: item.taskName ?? undefined,
                  state: item.state ?? undefined,
                  endTime: item.endTime ?? undefined,
                }))
                if (candidates.length === 0) {
                  // 没有候选实例时不存在「歧义可裁决」，派 diag-upstream 也没有输入；
                  // 直接落 PRODUCER_NOT_INSTANTIATED 缺口，交由调度侧判断是否未触发。
                  gaps.push({
                    signal: "上游生产任务实例",
                    reason:
                      `血缘 producer ${primary.jobName} 在失败窗口与按名检索中都没有 DS 实例`
                      + "（生产任务未实例化或被调度跳过）。",
                    code: "PRODUCER_NOT_INSTANTIATED",
                    requirements: ["向用户确认生产任务是否被调度触发", "或提供生产任务实例 ID"],
                    neededInterface: "上游生产任务实例",
                  })
                } else {
                  ambiguities.push({
                    type: "producer_instance_unmatched",
                    detail:
                      `血缘 producer ${primary.jobName}（endedAt=${primary.endedAt ?? primary.lastRunAt ?? "?"}）`
                      + "在失败窗口与按名检索中都没有唯一对齐的 DS 实例；Spark 应用名与 DS 任务名可能不同。",
                    candidates,
                  })
                }
              }
            }
          } else {
            ambiguities.push({
              type: "producer_instance_unmatched",
              detail: `血缘 producer ${primary.jobName} 缺少可解析的起止时间，无法做实例时间对齐。`,
              candidates: [],
            })
          }
        }
      }

      // 多 producer 且失败/成功并存 → 冲突交由 diag-upstream 裁决。
      if (producers.length > 1 && failedAndSucceededBoth(producers)) {
        ambiguities.push({
          type: "ambiguous_producers",
          detail: `血缘返回 ${producers.length} 个 producer，失败与成功并存；需要按血缘方向与时间窗裁决主因。`,
          candidates: producers.slice(0, 5).map((item) => ({
            taskInstanceId: item.taskInstanceId,
            taskName: item.jobName,
            state: item.state,
            endTime: item.endedAt,
          })),
        })
      }

      // ── 5. 任务定义 + 生产任务日志（实例已对齐时）─────────────────────────
      let definitionPath: string | null = null
      let producerLogPath: string | null = null
      if (matched?.taskInstanceId) {
        const definition = parse<DefinitionResult>(
          await collectDefinition.execute(
            { runId: args.runId, taskInstanceId: matched.taskInstanceId } as never,
            context,
          ),
        )
        if (definition?.found) {
          definitionPath = definition.packPath ?? null
          evidence.push(
            `definition taskInstanceId=${matched.taskInstanceId} type=${definition.taskType ?? "?"}`
            + `${definition.mainClass ? ` mainClass=${definition.mainClass}` : ""}`
            + `${definition.rawScript ? ` rawScript=${definition.rawScript.slice(0, 120)}` : ""}`,
          )
        } else {
          gaps.push(...(definition?.gaps ?? []))
        }

        if (!args.skipProducerLog) {
          const producerLog = parse<LogsResult>(
            await collectLogs.execute(
              {
                runId: args.runId,
                channelId: "ds-task-stdout",
                ref: {
                  taskInstanceId: matched.taskInstanceId,
                  ...(matched.workflowInstanceId ? { workflowInstanceId: matched.workflowInstanceId } : {}),
                },
              } as never,
              context,
            ),
          )
          if (producerLog?.ok) {
            producerLogPath = producerLog.packPath ?? null
            evidence.push(`producer log taskInstanceId=${matched.taskInstanceId} lines=${producerLog.lines ?? "?"} path=${producerLogPath}`)
          }
        }
      }

      // ── 6. 合并落盘 upstream.json ────────────────────────────────────────
      const producersFinal: UpstreamJob[] = producers.map((item) => {
        if (!matched?.taskInstanceId || item.taskInstanceId) return item
        const isPrimary = primary != null && item.jobName === primary.jobName
        return isPrimary
          ? {
              ...item,
              taskInstanceId: matched.taskInstanceId,
              workflowInstanceId: item.workflowInstanceId ?? matched.workflowInstanceId ?? undefined,
              workflowName: item.workflowName ?? matched.workflowName ?? undefined,
            }
          : item
      })
      if (matched?.taskInstanceId && !producersFinal.some((item) => item.taskInstanceId === matched.taskInstanceId)) {
        producersFinal.push({
          jobName: matched.taskName ?? "unknown",
          taskInstanceId: matched.taskInstanceId,
          workflowInstanceId: matched.workflowInstanceId ?? undefined,
          workflowName: matched.workflowName ?? undefined,
          state: matched.state ?? "UNKNOWN",
          startedAt: matched.startTime ?? undefined,
          endedAt: matched.endTime ?? undefined,
        })
      }

      const uniqueGaps: Gap[] = []
      for (const gap of [...gaps, ...(ambiguities.length > 0
        ? [{
            signal: "上游实例对齐",
            reason: ambiguities.map((item) => `${item.type}: ${item.detail}`).join("; "),
            code: "UPSTREAM_AMBIGUOUS",
            requirements: ["由 diag-upstream 子 Agent 解析歧义（≤4 次调用）"],
            neededInterface: "上游生产任务实例对齐",
          } satisfies Gap]
        : [])]) {
        if (!uniqueGaps.some((item) => item.signal === gap.signal)) uniqueGaps.push(gap)
      }

      const result: UpstreamResult = {
        runId: args.runId,
        generatedAt: nowIso(),
        status,
        dataset: {
          type: (datasetEcho.type as "hive_table" | "kafka_topic" | "jfs_path" | "unknown") ?? datasetType,
          name: datasetEcho.name ?? datasetName,
          partition: datasetEcho.partition ?? partition,
        },
        producers: producersFinal,
        gaps: uniqueGaps,
        evidence,
      }
      writeJsonAtomic(upstreamResultPath(root, args.runId), result)

      const summary: Record<string, unknown> = {
        runId: args.runId,
        status,
        upstreamPath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
        ambiguities,
        dataset: result.dataset,
        producers: producersFinal.slice(0, 10).map((item) => ({
          jobName: item.jobName,
          state: item.state ?? "unknown",
          taskInstanceId: item.taskInstanceId ?? null,
          errorClass: item.errorClass ?? null,
          endedAt: item.endedAt ?? item.lastRunAt ?? null,
        })),
        matched: matched?.taskInstanceId
          ? {
              taskInstanceId: matched.taskInstanceId,
              taskName: matched.taskName ?? null,
              workflowName: matched.workflowName ?? null,
              workflowInstanceId: matched.workflowInstanceId ?? null,
              state: matched.state ?? null,
              endTime: matched.endTime ?? null,
            }
          : null,
        definitionPath,
        producerLogPath,
        gaps: uniqueGaps,
        note:
          ambiguities.length === 0
            ? status === "resolved"
              ? "上游取证完成：不需要派 diag-upstream 子 Agent，直接把结果交给引擎 agent 定稿。"
              : "未 resolved：缺口已列出，把 requirements 转给用户，不要派 diag-upstream（它同样拿不到）。"
            : "存在歧义：派 diag-upstream 子 Agent（≤4 次）解析 ambiguities 并定稿 upstream.json。",
      }
      if (ambiguities.length > 0) {
        summary.dispatch = {
          subagentType: "diag-upstream",
          budget: 4,
          input: {
            ambiguities,
            evidencePath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
          },
        }
      }
      return toolOk(summary)
    } catch (error) {
      return toolError(error)
    }
  },
})
