/**
 * S1.7 上游追溯（数据缺失 → 生产端）。
 *
 * 真实调用 `POST /api/telemetry/v1/lineage/query`（服务端代理 Marquez）：
 *   data.dataset  = { type, name, partition, matches:[{namespace,name}] }
 *   data.producers[] = { jobName, namespace, state, errorClass, errorMessage,
 *                        lastRunAt, startedAt, endedAt, durationMs, hop, type,
 *                        taskInstanceId?, workflowInstanceId?, workflowName? }
 *
 * 语义：
 * - 服务端 `ok` + producers → status=resolved；
 * - `ok` + 空 producers → unresolved（NO_PRODUCER_IN_LINEAGE 告警，不伪造）；
 * - `unavailable/NOT_FOUND` → unresolved（数据集不在血缘库）；
 * - `unavailable/NOT_CONFIGURED|BACKEND_UNAVAILABLE`、`not_implemented` → backend_missing。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET, CODES, gatePath, upstreamResultPath } from "../lib/constants"
import { readJson } from "../../../shared/lib/io"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { telemetryQuery, failureOf, warningTexts } from "../lib/telemetry"
import { loadScope } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso, writeJsonAtomic } from "../../../shared/lib/io"
import type { GateContext } from "../lib/gate"
import type { Gap } from "../lib/schema"
import type { UpstreamJob, UpstreamResult } from "../lib/audit"

const LINEAGE_PATH = "/api/telemetry/v1/lineage/query"

type LineageData = {
  dataset?: {
    type?: string
    name?: string
    partition?: string
    matches?: { namespace?: string; name?: string }[]
  }
  producers?: UpstreamJob[]
  resultState?: string
  partitionFallback?: boolean
  truncated?: boolean
}

type GateFile = { gate?: GateContext }

/** 与 UpstreamResult.dataset.type 同一套取值；后端新增类型时必须同步，避免静默降级成 unknown。 */
type DatasetType = NonNullable<UpstreamResult["dataset"]>["type"]

const DATASET_TYPES: readonly DatasetType[] = ["hive_table", "kafka_topic", "jfs_path", "unknown"]

function datasetTypeOf(value: string | undefined): DatasetType | undefined {
  return value && (DATASET_TYPES as readonly string[]).includes(value) ? (value as DatasetType) : undefined
}

const BACKEND_GAP: Gap = {
  signal: "数据集上游生产任务（血缘）",
  reason:
    "血缘后端不可用或未配置：服务端无法按数据集返回 producer job 与最近运行状态，"
    + "因此不能确定是哪个工作流/实例在写这个 topic/表。",
  code: "LINEAGE_BACKEND_MISSING",
  requirements: [
    "确认 telemetry.lineage.marquez.base-url 指向可用的 Marquez（默认 http://127.0.0.1:5000）",
    "确认 Marquez 已接收该链路的 OpenLineage 事件",
  ],
  neededInterface: "数据集血缘 / 上游生产任务查询接口",
}

export default tool({
  description:
    "S1.7：按数据集（Hive 表分区 / Kafka topic）反查上游 producer job 及最近运行状态（state/errorClass/errorMessage/taskInstanceId）。数据缺失但写入作业正常时必须先用它追生产端。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    datasetType: z.enum(["hive_table", "kafka_topic", "jfs_path", "unknown"]).optional(),
    datasetName: z.string().optional().describe("例如 alert_drill.ods_order_events 或 order-events-drill"),
    partition: z.string().optional().describe("例如 dt=2026-11-19/hour=00/minute=10"),
    maxHops: z.number().int().min(1).max(3).optional().describe("默认 1（只追一跳）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      loadScope(root, args.runId)

      const gateFile = readJson<GateFile>(gatePath(root, args.runId))
      const gate = gateFile?.gate ?? null
      const datasetType: DatasetType =
        datasetTypeOf(args.datasetType)
        ?? (gate?.topic && !gate?.table ? "kafka_topic" : gate?.table ? "hive_table" : "unknown")
      const datasetName = args.datasetName ?? gate?.table ?? gate?.topic
      const partition = args.partition ?? gate?.partition

      if (!datasetName) {
        return toolFail(CODES.TARGET_UNRESOLVED, "缺少数据集标识：无法反查上游生产任务。", {
          requirements: [
            "提供 datasetName（Hive 表名或 Kafka topic）",
            "或先由 tele-logs 取校验器日志，生成 gate.json",
          ],
        })
      }

      const baseResult: UpstreamResult = {
        runId: args.runId,
        generatedAt: nowIso(),
        status: "unresolved",
        dataset: { type: datasetType, name: datasetName, partition },
        producers: [],
        gaps: [],
        evidence: [
          `dataset=${datasetType}:${datasetName}${partition ? ` partition=${partition}` : ""}`,
          ...(gate ? [`gate: partition_exists=${String(gate.partitionExists)} actual_rows=${gate.actualRows ?? "?"} snapshots=${gate.snapshots.length}`] : []),
        ],
      }

      let response
      try {
        response = await telemetryQuery<LineageData>(
          LINEAGE_PATH,
          {
            mode: "upstream",
            dataset: { type: datasetType, name: datasetName, ...(partition ? { partition } : {}) },
            maxHops: args.maxHops ?? 1,
            includeRunState: true,
          },
          BUDGET.logQueryTimeoutMs,
        )
      } catch (error) {
        const result: UpstreamResult = {
          ...baseResult,
          status: "backend_missing",
          gaps: [BACKEND_GAP],
          evidence: [...baseResult.evidence, `lineage.query 不可用：${error instanceof Error ? error.message : String(error)}`],
        }
        writeJsonAtomic(upstreamResultPath(root, args.runId), result)
        spend(root, args.runId, { calls: 1, bytes: 0 }, "s1.7-upstream-trace")
        return toolOk({
          runId: args.runId,
          status: result.status,
          upstreamPath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
          dataset: result.dataset,
          producers: [],
          gaps: result.gaps,
          note: "血缘后端不可用；不得把『上游停止』写成确定根因，必须保留缺口。",
        })
      }

      const failure = failureOf(response)
      if (failure) {
        const requirements = (failure.requirements ?? []).map(
          (item) => item.description ?? [item.kind, item.key].filter(Boolean).join(": "),
        )
        const notFound = failure.code === "NOT_FOUND"
        const result: UpstreamResult = {
          ...baseResult,
          status: notFound ? "unresolved" : "backend_missing",
          gaps: [
            notFound
              ? {
                  signal: "数据集上游生产任务（血缘）",
                  reason: `${failure.code}: ${failure.message}`,
                  code: "DATASET_NOT_IN_LINEAGE",
                  requirements:
                    requirements.length > 0
                      ? requirements
                      : ["确认该数据集已上报 OpenLineage，或改用生产者任务名/实例 ID 检索"],
                  neededInterface: "数据集血缘 / 上游生产任务查询接口",
                }
              : {
                  ...BACKEND_GAP,
                  reason: `${BACKEND_GAP.reason}（${failure.code}: ${failure.message}）`,
                  requirements: requirements.length > 0 ? requirements : BACKEND_GAP.requirements,
                },
          ],
        }
        writeJsonAtomic(upstreamResultPath(root, args.runId), result)
        spend(root, args.runId, { calls: 1, bytes: 0 }, "s1.7-upstream-trace")
        return toolOk({
          runId: args.runId,
          status: result.status,
          outcome: response.outcome,
          upstreamPath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
          dataset: result.dataset,
          producers: [],
          gaps: result.gaps,
        })
      }

      const producers: UpstreamJob[] = (response.data?.producers ?? []).map((item) => ({
        ...item,
        taskInstanceId: item.taskInstanceId == null ? undefined : String(item.taskInstanceId),
        workflowInstanceId: item.workflowInstanceId == null ? undefined : String(item.workflowInstanceId),
      }))
      const result: UpstreamResult = {
        ...baseResult,
        status: producers.length > 0 ? "resolved" : "unresolved",
        dataset: {
          type: datasetTypeOf(response.data?.dataset?.type) ?? datasetType,
          name: response.data?.dataset?.name ?? datasetName,
          partition: response.data?.dataset?.partition ?? partition,
        },
        producers,
        gaps:
          producers.length > 0
            ? []
            : [
                {
                  signal: "上游生产任务",
                  reason: warningTexts(response).join("; ").length > 0
                    ? warningTexts(response).join("; ")
                    : "血缘接口可达但该数据集没有 producer job：可能写入侧未上报 OpenLineage，或数据集命名不一致。",
                  code: "NO_PRODUCER_IN_LINEAGE",
                  requirements: [
                    "确认 Marquez 已接收该链路的 OpenLineage 事件（Kafka source / Hive sink）",
                    "或提供生产者任务名/实例 ID，用 tele-instances 检索",
                  ],
                  neededInterface: "上游生产任务血缘",
                },
              ],
        evidence: [
          ...baseResult.evidence,
          ...(response.data?.dataset?.matches ?? []).map(
            (item) => `lineage.match namespace=${item.namespace ?? "?"} dataset=${item.name ?? "?"}`,
          ),
          ...producers.map(
            (item) =>
              `producer job=${item.jobName} namespace=${item.namespace ?? "?"} state=${item.state ?? "unknown"}`
              + `${item.taskInstanceId ? ` taskInstanceId=${item.taskInstanceId}` : ""}`
              + `${item.workflowInstanceId ? ` workflowInstanceId=${item.workflowInstanceId}` : ""}`
              + `${item.errorClass ? ` error=${item.errorClass}` : ""}`
              + `${item.lastRunAt ? ` lastRunAt=${item.lastRunAt}` : ""}`,
          ),
        ],
      }
      writeJsonAtomic(upstreamResultPath(root, args.runId), result)
      spend(root, args.runId, { calls: 1, bytes: 0 }, "s1.7-upstream-trace")

      return toolOk({
        runId: args.runId,
        status: result.status,
        outcome: response.outcome,
        upstreamPath: upstreamResultPath(root, args.runId).replace(`${root}/`, ""),
        dataset: result.dataset,
        resultState: response.data?.resultState ?? null,
        partitionFallback: response.data?.partitionFallback ?? false,
        producers: producers.slice(0, 10),
        warnings: warningTexts(response),
        gaps: result.gaps,
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
