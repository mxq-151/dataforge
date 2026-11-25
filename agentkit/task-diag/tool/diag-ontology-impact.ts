/**
 * 本体影响面：表 ↔ 任务的本体闭环（reads/writes/dependsOn），补物理血缘只有 Marquez 一侧的缺口。
 *
 * 依据 agent 对接计划 §3.2（task-diag 行）：表 entityId → 读写任务、依赖任务、质量结论；
 * 任务 jobName → 该任务的读/写表与上下游。覆盖判定（agent 对接计划 §6）：
 * 必须区分「无依赖」与「血缘未采集/不完整」，空列表不得当「无依赖」。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { toolError, toolFail, toolOk } from "../lib/http"
import { nowIso } from "../lib/constants"
import { answerContext, loadInstances, type OntologyEntityVO, type TableAnswerContextVO } from "../../shared/lib/ontology"

const MAX_PAGES = 5
const PAGE_SIZE = 200

type TaskDigest = { entityId: string; jobName: string | null; namespace: string | null }

function payloadOf(entity: OntologyEntityVO): Record<string, unknown> {
  return (entity.payload ?? {}) as Record<string, unknown>
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function relationsOf(entity: OntologyEntityVO): Record<string, string[]> {
  const raw = entity.relations
  const out: Record<string, string[]> = {}
  if (!raw || typeof raw !== "object") return out
  for (const [key, value] of Object.entries(raw)) {
    out[key] = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
  }
  return out
}

function taskDigest(entity: OntologyEntityVO): TaskDigest {
  const payload = payloadOf(entity)
  return { entityId: entity.entityId, jobName: str(payload.jobName), namespace: str(payload.namespace) }
}

/** 分页拉 DataTask（最多 MAX_PAGES 页）；血缘不完整时如实标注，不当全量。 */
async function loadTasks(projectKey: string) {
  const tasks: OntologyEntityVO[] = []
  let truncated = false
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await loadInstances({
      projectKey,
      entityTypes: ["DataTask"],
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    })
    if (result.status !== "ok") return { ok: false as const, failure: result }
    tasks.push(...result.data.entities)
    truncated = result.data.truncated
    if (!result.data.truncated) break
  }
  return { ok: true as const, tasks, truncated }
}

function coverageOf(taskCount: number, truncated: boolean): { coverage: string; note: string } {
  if (taskCount === 0) {
    return {
      coverage: "uncovered",
      note: "本体未采集任务血缘（DataTask 实体为空）：不能当作「无依赖」，影响面结论必须标注「血缘不完整」。",
    }
  }
  if (truncated) {
    return {
      coverage: "partial",
      note: `任务数超过加载上限（${MAX_PAGES * PAGE_SIZE}），上下游清单可能不完整：结论须标注「血缘不完整」。`,
    }
  }
  return { coverage: "ok", note: "DataTask 全量加载完成，关系闭环可信。" }
}

const def = tool({
  description:
    "本体影响面：按表 entityId 给出读写任务/依赖任务/质量结论，或按任务 jobName 给出读/写表与上下游任务。血缘未采集或不完整时必须在结论中标注，空列表不得当「无依赖」。",
  args: {
    projectKey: z.string().min(1).describe("项目 key（本体命名空间）"),
    tableEntityId: z.string().optional().describe("表实体 ID（如 table:{db}/{table}）"),
    jobName: z.string().optional().describe("OpenLineage job name（task:{namespace}/{jobName}）"),
  },
  async execute(args, context) {
    try {
      if (!args.tableEntityId && !args.jobName) {
        return toolFail("E_INVALID_REQUEST", "tableEntityId 与 jobName 至少给一个", {
          expected: ["tableEntityId（表影响面）", "或 jobName（任务影响面）"],
        })
      }

      // 任务侧：无论哪个入口都需要 DataTask 全集算 dependsOn 闭环。
      const tasks = await loadTasks(args.projectKey)
      if (!tasks.ok) {
        return toolFail(tasks.failure.code, tasks.failure.message, { retryable: tasks.failure.retryable })
      }
      const coverage = coverageOf(tasks.tasks.length, tasks.truncated)
      const byId = new Map(tasks.tasks.map((entity) => [entity.entityId, entity]))
      const dependsOnOf = (entity: OntologyEntityVO) => relationsOf(entity).dependsOn ?? []

      if (args.jobName) {
        const matched = tasks.tasks.filter(
          (entity) => payloadOf(entity).jobName === args.jobName || entity.entityId.endsWith(`/${args.jobName}`),
        )
        if (matched.length === 0) {
          return toolOk({
            projectKey: args.projectKey,
            mode: "task",
            jobName: args.jobName,
            resolved: false,
            coverage: coverage.coverage,
            note: coverage.note,
            message: `本体中没有 jobName 为 ${args.jobName} 的 DataTask（血缘覆盖 ${coverage.coverage}）。`,
            next: "确认 jobName / namespace 是否正确，或改用 tableEntityId 查表影响面。",
          })
        }
        if (matched.length > 1) {
          return toolOk({
            projectKey: args.projectKey,
            mode: "task",
            jobName: args.jobName,
            resolved: false,
            ambiguous: true,
            candidates: matched.map(taskDigest),
            next: "多个任务命中该 jobName（不同 namespace）：把候选列给用户选，不要自行挑一个。",
          })
        }
        const task = matched[0]
        const relations = relationsOf(task)
        const upstream = dependsOnOf(task).map((id) => byId.get(id) ?? null).filter(Boolean).map(taskDigest)
        const downstream = tasks.tasks
          .filter((entity) => dependsOnOf(entity).includes(task.entityId))
          .map(taskDigest)
        return toolOk({
          projectKey: args.projectKey,
          mode: "task",
          resolved: true,
          task: taskDigest(task),
          readsTables: relations.reads ?? [],
          writesTables: relations.writes ?? [],
          upstreamTasks: upstream,
          downstreamTasks: downstream,
          coverage: coverage.coverage,
          coverageNote: coverage.note,
          at: nowIso(),
          next: "表级影响面（字段/质量结论/读写任务）请再用 tableEntityId 调本工具。",
        })
      }

      // 表影响面：answer-context 给字段/域/质量结论/读写任务；DataTask 全集补 dependsOn 闭环。
      const tableId = args.tableEntityId as string
      const contextResult = await answerContext("table", { projectKey: args.projectKey, entityId: tableId })
      if (contextResult.status === "not_found") {
        return toolOk({
          projectKey: args.projectKey,
          mode: "table",
          tableEntityId: tableId,
          available: false,
          treatAs: "gap",
          code: contextResult.code,
          message: contextResult.message,
          coverage: coverage.coverage,
          note: "本体 confirmed 图中没有该表实体：作为缺口转述，不要换名字猜实体。",
        })
      }
      if (contextResult.status !== "ok") {
        return toolFail(contextResult.code, contextResult.message, { retryable: contextResult.retryable })
      }
      const vo = contextResult.data as TableAnswerContextVO
      const payload = payloadOf(vo)
      const touchIds = new Set(vo.tasks.map((task) => task.entityId))
      const upstreamIds = new Set<string>()
      for (const id of touchIds) {
        const entity = byId.get(id)
        if (!entity) continue
        for (const target of dependsOnOf(entity)) {
          if (!touchIds.has(target)) upstreamIds.add(target)
        }
      }
      const downstreamIds = new Set<string>()
      for (const entity of tasks.tasks) {
        if (touchIds.has(entity.entityId)) continue
        if (dependsOnOf(entity).some((target) => touchIds.has(target))) downstreamIds.add(entity.entityId)
      }
      const resolveTasks = (ids: Iterable<string>) =>
        [...ids].map((id) => {
          const entity = byId.get(id)
          return entity ? taskDigest(entity) : { entityId: id, jobName: null, namespace: null }
        })
      const mappedNote =
        vo.tasks.length === 0
          ? "本体覆盖范围内没有记录该表的读写任务（unmapped ≠ 无依赖）：结论须标注「血缘不完整」。"
          : coverage.note
      return toolOk(
        {
          projectKey: args.projectKey,
          mode: "table",
          available: true,
          table: {
            entityId: vo.entityId,
            entityType: vo.entityType,
            table: str(payload.table),
            database: str(payload.database) ?? str(payload.db),
          },
          fields: vo.fields.map((field) => {
            const item = payloadOf(field)
            return { entityId: field.entityId, column: str(item.column) ?? str(item.display) ?? str(item.name) }
          }),
          domains: vo.domains.map((domain) => ({
            entityId: domain.entityId,
            name: str(payloadOf(domain).name),
          })),
          qualityConclusions: vo.qualityConclusions.map((qcon) => {
            const item = payloadOf(qcon)
            return {
              entityId: qcon.entityId,
              status: str(item.status),
              ruleCount: typeof item.ruleCount === "number" ? item.ruleCount : null,
              problemRuleCount: typeof item.problemRuleCount === "number" ? item.problemRuleCount : null,
            }
          }),
          readTasks: resolveTasks(vo.tasks.filter((task) => task.reads).map((task) => task.entityId)),
          writeTasks: resolveTasks(vo.tasks.filter((task) => task.writes).map((task) => task.entityId)),
          upstreamTasks: resolveTasks(upstreamIds),
          downstreamTasks: resolveTasks(downstreamIds),
          coverage: vo.tasks.length === 0 && coverage.coverage === "ok" ? "unmapped" : coverage.coverage,
          coverageNote: mappedNote,
          at: nowIso(),
          next: "报告里的影响面必须带上 coverage 与 coverageNote；不要把空列表说成「无依赖」。",
        },
        { maxBytes: 12 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default def
