/**
 * S1.6 DS 实例检索（跨作业定位）。
 *
 * 真实调用 `POST /api/telemetry/v1/schedule/instances/query`：
 *   { mode:"task"|"workflow", projectCode?, workflowName?, taskName?, state?,
 *     timeRange?:{start,end}, limit }
 *   → data = { mode, resultState, itemCount, items:[{
 *        mode, taskInstanceId, taskName, taskType, workflowName, workflowInstanceName,
 *        workflowInstanceId, workflowDefinitionCode, workflowDefinitionName, state,
 *        startTime, endTime, duration, durationMs, taskCode, projectCode, host, applicationId }] }
 *
 * 不可用语义：`NOT_CONFIGURED` / `BACKEND_UNAVAILABLE` / `not_implemented` → D13 + requirements；
 * `NOT_FOUND` → unavailable（DS 可达但没有匹配实例），返回空列表 + requirements，不伪造实例。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { CODES, BUDGET, runPath } from "../lib/constants"
import { writeJsonAtomic } from "../../../shared/lib/io"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { telemetryQuery, failureOf, warningTexts } from "../lib/telemetry"
import { loadScope } from "../lib/scope"
import { spend } from "../lib/budget"
import { nowIso } from "../../../shared/lib/io"
import {
  matchProducerInstance,
  normalizeInstances,
  type RawInstance,
} from "../lib/instances"

const INSTANCES_PATH = "/api/telemetry/v1/schedule/instances/query"

type InstancesData = { mode?: string; resultState?: string; items?: RawInstance[]; itemCount?: number }

function requirementTexts(requirements: { kind?: string; key?: string; description?: string }[] | undefined): string[] {
  return (requirements ?? []).map(
    (item) => item.description ?? [item.kind, item.key].filter(Boolean).join(": "),
  ).filter((item) => item.length > 0)
}

export default tool({
  description:
    "S1.6：按工作流名/任务名/状态/时间窗检索 DS 任务实例或工作流实例，返回实例 ID、状态、起止时间、applicationId。给了 matchProducerEndedAt 时会确定性选出与生产任务结束时间最接近的实例（自动排除校验器）。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    mode: z.enum(["task", "workflow"]).optional().describe("检索任务实例或工作流实例，默认 task"),
    taskName: z.string().optional().describe("任务名，例如 produce_orders"),
    workflowName: z.string().optional().describe("工作流名，例如 record_produce"),
    projectCode: z.string().optional().describe("DS 项目 code"),
    state: z.string().optional().describe("状态过滤，例如 FAILURE / SUCCESS"),
    timeRange: z.object({ start: z.string().optional(), end: z.string().optional() }).optional(),
    matchProducerEndedAt: z.string().optional().describe("上游 producer.endedAt；用于选出同一次运行的 DS 实例"),
    excludeTaskNamePattern: z.string().optional().describe("排除的任务名正则，默认 check|validate|validator|quality|gate|audit"),
    limit: z.number().int().positive().max(100).optional(),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      if (!args.taskName && !args.workflowName && !args.projectCode && !(args.state && args.timeRange)) {
        return toolFail(
          CODES.TARGET_UNRESOLVED,
          "至少提供 taskName / workflowName / projectCode，或 state + timeRange（按失败窗口全局检索）。",
          { requirements: ["任务名 / 工作流名，或 state=FAILURE + 生产任务起止时间窗"] },
        )
      }

      const response = await telemetryQuery<InstancesData>(
        INSTANCES_PATH,
        {
          mode: args.mode ?? "task",
          ...(args.projectCode ? { projectCode: args.projectCode } : {}),
          ...(args.taskName ? { taskName: args.taskName } : {}),
          ...(args.workflowName ? { workflowName: args.workflowName } : {}),
          ...(args.state ? { state: args.state } : {}),
          ...(args.timeRange ? { timeRange: args.timeRange } : {}),
          limit: args.limit ?? 20,
        },
        BUDGET.logQueryTimeoutMs,
      )

      const failure = failureOf(response)
      if (failure) {
        const requirements = requirementTexts(failure.requirements)
        if (failure.code === "NOT_FOUND") {
          writeJsonAtomic(runPath(root, args.runId, "instances.json"), {
            runId: args.runId,
            generatedAt: nowIso(),
            query: { mode: args.mode ?? "task", taskName: args.taskName, workflowName: args.workflowName, state: args.state, timeRange: args.timeRange },
            outcome: response.outcome,
            items: [],
            requirements,
          })
          return toolOk({
            runId: args.runId,
            outcome: response.outcome,
            count: 0,
            items: [],
            matched: null,
            warnings: warningTexts(response),
            requirements,
            note: "DS 可达但没有匹配实例；检查任务名/时间窗/状态，不要凭空空转。",
          })
        }
        return toolFail(CODES.BACKEND_MISSING, `实例检索不可用：${failure.code} ${failure.message}`, {
          outcome: response.outcome,
          requirements: requirements.length > 0
            ? requirements
            : ["配置 telemetry.backends.ds-api[]（base-url + token）", "确认 DS API 可达"],
          neededInterface: "DS 任务/工作流实例检索接口",
        })
      }

      const items = normalizeInstances(response.data?.items)
      const matched = args.matchProducerEndedAt
        ? matchProducerInstance(items, {
            producerEndedAt: args.matchProducerEndedAt,
            ...(args.excludeTaskNamePattern ? { excludePattern: new RegExp(args.excludeTaskNamePattern, "i") } : {}),
          })
        : null
      const file = runPath(root, args.runId, "instances.json")
      writeJsonAtomic(file, {
        runId: args.runId,
        generatedAt: nowIso(),
        query: { mode: args.mode ?? "task", taskName: args.taskName, workflowName: args.workflowName, state: args.state, timeRange: args.timeRange },
        outcome: response.outcome,
        resultState: response.data?.resultState ?? null,
        itemCount: response.data?.itemCount ?? items.length,
        items,
        ...(args.matchProducerEndedAt
          ? {
              matchProducerEndedAt: args.matchProducerEndedAt,
              matchedTaskInstanceId: matched?.instance.taskInstanceId ?? null,
              matchDeltaMs: matched?.deltaMs ?? null,
            }
          : {}),
      })
      spend(root, args.runId, { calls: 1, bytes: 0 }, "s1.6-instances")

      return toolOk({
        runId: args.runId,
        instancesPath: file.replace(`${root}/`, ""),
        resultState: response.data?.resultState ?? null,
        count: response.data?.itemCount ?? items.length,
        items: items.slice(0, 20),
        matched: matched
          ? {
              taskInstanceId: matched.instance.taskInstanceId,
              taskName: matched.instance.taskName,
              workflowName: matched.instance.workflowName,
              workflowInstanceId: matched.instance.workflowInstanceId,
              state: matched.instance.state,
              startTime: matched.instance.startTime,
              endTime: matched.instance.endTime,
              applicationId: matched.instance.applicationId,
              deltaMs: matched.deltaMs,
            }
          : null,
        warnings: warningTexts(response),
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
