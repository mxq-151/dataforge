/**
 * S2.2 任务定义 / 执行入口取证。
 *
 * 真实调用 `POST /api/telemetry/v1/schedule/task-definition/query`
 * （服务端直接查 DS 任务定义，不再从日志回显解析）：
 *   → data = { projectCode, taskCode, taskName, taskType, version, taskInstanceId,
 *              workflowDefinitionCode, workflowDefinitionName, rawScript, sql, sqlType,
 *              datasource, mainClass, mainJar, programParameters, deployMode,
 *              resources[], taskParams, entry:{kind,value,fields}, source }
 *
 * 用于回答「这个任务到底提交了什么」：
 * - SHELL：rawScript（实际脚本）；
 * - SQL：sql + sqlType + datasource；
 * - SPARK：mainClass / mainJar / programParameters / deployMode。
 *
 * 返回前对 password/token/secret 等键脱敏；原文写证据包。
 */
import { tool } from "../../../shared/lib/opencode"
import { z } from "zod"
import { BUDGET, CODES } from "../lib/constants"
import { toolError } from "../lib/http"
import { toolFail, toolOk } from "../../../shared/lib/http"
import { failureOf, telemetryQuery, warningTexts } from "../lib/telemetry"
import { loadScope, saveEvidencePack } from "../lib/scope"
import { spend } from "../lib/budget"
import { redactJson, redactSecrets } from "../lib/definition"
import { nowIso } from "../../../shared/lib/io"
import type { EvidencePack, Gap } from "../lib/schema"

const DEFINITION_PATH = "/api/telemetry/v1/schedule/task-definition/query"

type DefinitionEntry = { kind?: string; value?: string; fields?: Record<string, string> }

type DefinitionData = {
  projectCode?: string
  taskCode?: string
  taskName?: string
  taskType?: string
  version?: number
  taskInstanceId?: string
  workflowDefinitionCode?: string
  workflowDefinitionName?: string
  rawScript?: string
  sql?: string
  sqlType?: string
  datasource?: string
  mainClass?: string
  mainJar?: string
  programParameters?: string
  deployMode?: string
  resources?: { id?: string; name?: string; resourceName?: string }[]
  taskParams?: unknown
  entry?: DefinitionEntry
  source?: string
}

function requirementTexts(requirements: { kind?: string; key?: string; description?: string }[] | undefined): string[] {
  return (requirements ?? []).map(
    (item) => item.description ?? [item.kind, item.key].filter(Boolean).join(": "),
  ).filter((item) => item.length > 0)
}

function clip(text: string | undefined, limit = 4000): string | null {
  if (!text) return null
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export default tool({
  description:
    "S2.2：直查 DS 任务定义，返回任务类型、rawScript / SQL、Spark mainClass/mainJar/programParameters/deployMode 与 entry。用于确认作业实际提交内容；查不到时按缺口处理，不猜测。",
  args: {
    runId: z.string().min(1).describe("运行 ID"),
    taskInstanceId: z.string().optional().describe("DS 任务实例 ID；默认取本次目标"),
    taskCode: z.string().optional().describe("DS 任务定义 code"),
    taskName: z.string().optional().describe("DS 任务名"),
    projectCode: z.string().optional().describe("DS 项目 code"),
    workflowInstanceId: z.string().optional().describe("DS 工作流实例 ID"),
    workflowDefinitionCode: z.string().optional().describe("DS 工作流定义 code"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const scope = loadScope(root, args.runId)
      const taskInstanceId = args.taskInstanceId || scope.target?.taskInstanceId
      if (!taskInstanceId && !args.taskCode && !args.taskName && !args.workflowInstanceId) {
        return toolFail(
          CODES.TARGET_UNRESOLVED,
          "缺少任务定义定位参数：至少提供 taskInstanceId / taskCode / taskName / workflowInstanceId 之一。",
          { requirements: ["taskInstanceId（优先），或 taskCode / taskName + projectCode"] },
        )
      }

      const response = await telemetryQuery<DefinitionData>(
        DEFINITION_PATH,
        {
          ...(taskInstanceId ? { taskInstanceId } : {}),
          ...(args.taskCode ? { taskCode: args.taskCode } : {}),
          ...(args.taskName ? { taskName: args.taskName } : {}),
          ...(args.projectCode || scope.target?.ref?.projectCode
            ? { projectCode: args.projectCode || scope.target?.ref?.projectCode }
            : {}),
          ...(args.workflowInstanceId ? { workflowInstanceId: args.workflowInstanceId } : {}),
          ...(args.workflowDefinitionCode ? { workflowDefinitionCode: args.workflowDefinitionCode } : {}),
        },
        BUDGET.logQueryTimeoutMs,
      )

      const failure = failureOf(response)
      if (failure) {
        const requirements = requirementTexts(failure.requirements)
        if (failure.code === "NOT_FOUND") {
          return toolOk({
            runId: args.runId,
            outcome: response.outcome,
            found: false,
            taskInstanceId: taskInstanceId ?? null,
            gaps: [
              {
                signal: "DS 任务定义",
                reason: `任务定义不存在或不可见：${failure.message}`,
                code: "DEFINITION_NOT_FOUND",
                requirements: requirements.length > 0
                  ? requirements
                  : ["确认 taskInstanceId / taskCode 正确，且当前 token 有该 DS 项目权限"],
                neededInterface: "DS 任务定义查询",
              } satisfies Gap,
            ],
          })
        }
        return toolFail(CODES.BACKEND_MISSING, `任务定义查询不可用：${failure.code} ${failure.message}`, {
          outcome: response.outcome,
          requirements: requirements.length > 0
            ? requirements
            : ["配置 telemetry.backends.ds-api[]（base-url + token）"],
          neededInterface: "DS 任务定义查询接口",
        })
      }

      const data = response.data ?? {}
      const rawScript = data.rawScript ? redactSecrets(data.rawScript) : undefined
      const sql = data.sql ? redactSecrets(data.sql) : undefined
      const programParameters = data.programParameters ? redactSecrets(data.programParameters) : undefined
      const entry: DefinitionEntry = {
        kind: data.entry?.kind,
        value: data.entry?.value ? redactSecrets(data.entry.value) : undefined,
        fields: data.entry?.fields ? redactJson(data.entry.fields) as Record<string, string> : undefined,
      }
      const found = Boolean(rawScript || sql || data.mainClass || data.mainJar || entry.kind)

      const gaps: Gap[] = []
      if (!found) {
        gaps.push({
          signal: "DS 任务定义",
          reason: "接口返回 ok，但 rawScript / sql / mainClass / entry 全为空；该任务可能是空脚本或定义不完整。",
          code: "DEFINITION_EMPTY",
          requirements: ["在 DS 上确认任务脚本/参数是否确实为空", "必要时用任务实例日志交叉验证"],
          neededInterface: "DS 任务定义查询",
        })
      }

      const pack: EvidencePack = {
        runId: args.runId,
        engine: scope.engine,
        step: "s2-task-definition",
        scan: { bytes: 0, lines: 0, pages: 1, truncated: false, degraded: false, degradationReason: null },
        signatures: [],
        metrics: [],
        exceptions: [],
        facts: [
          { key: "ds.taskInstanceId", value: taskInstanceId ?? data.taskInstanceId ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.taskCode", value: data.taskCode ?? args.taskCode ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.taskName", value: data.taskName ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.taskType", value: data.taskType ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.version", value: data.version ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.workflowDefinitionName", value: data.workflowDefinitionName ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.entryKind", value: entry.kind ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.entryValue", value: entry.value ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.mainClass", value: data.mainClass ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.mainJar", value: data.mainJar ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.programParameters", value: programParameters ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.deployMode", value: data.deployMode ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.rawScript", value: clip(rawScript, 8000), source: "schedule.task-definition.v1" },
          { key: "ds.sql", value: clip(sql, 8000), source: "schedule.task-definition.v1" },
          { key: "ds.sqlType", value: data.sqlType ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.datasource", value: data.datasource ?? null, source: "schedule.task-definition.v1" },
          { key: "ds.source", value: data.source ?? null, source: "schedule.task-definition.v1" },
        ],
        gaps,
        createdAt: nowIso(),
      }

      const saved = saveEvidencePack(
        root,
        args.runId,
        "s2-task-definition",
        pack,
        `definition|${taskInstanceId ?? args.taskCode ?? args.taskName ?? "-"}`,
      )
      const spent = spend(root, args.runId, { calls: 1, bytes: 0 }, "s2-task-definition")

      return toolOk({
        runId: args.runId,
        outcome: response.outcome,
        packPath: saved.path,
        reused: saved.reused,
        found,
        taskInstanceId: taskInstanceId ?? data.taskInstanceId ?? null,
        taskName: data.taskName ?? null,
        taskType: data.taskType ?? null,
        source: data.source ?? null,
        entry,
        mainClass: data.mainClass ?? null,
        mainJar: data.mainJar ?? null,
        programParameters: programParameters ?? null,
        deployMode: data.deployMode ?? null,
        rawScript: clip(rawScript, 2000),
        sql: clip(sql, 2000),
        resources: (data.resources ?? []).slice(0, 10),
        warnings: warningTexts(response),
        gaps,
        budget: { callsLeft: spent.remaining.calls, bytesLeft: spent.remaining.bytes },
      })
    } catch (error) {
      return toolError(error)
    }
  },
})
