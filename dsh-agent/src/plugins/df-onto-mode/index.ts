/**
 * df-onto-mode：业务本体建模 v2 任务级插件。
 *
 * 编排由宿主（前端控制器）确定性驱动；本插件只做两件事：
 * 1. 向模型提供当前任务输入（onto_getTaskInput）；
 * 2. 校验并原子落盘模型提交的结构化结果（onto_submitBlueprint / onto_submitUnit / onto_submitReconciliation）。
 */
import fs from "node:fs"
import path from "node:path"
import {
  containsManualMarker,
  extractFactBase,
  sha256Hex,
  taskFileKey,
  validateBlueprint,
  validateUnitOutput
} from "@dataforge/contracts/ontology"
import type {
  Blueprint,
  DdlContext,
  ReconciliationPatch,
  UnitInput,
  UnitOutput
} from "@dataforge/contracts/ontology"
import { ErrCodes, ToolFailure } from "../../shared/errors"
import { defineTool, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { workspaceForCurrentCall } from "../../runtime/session-runtime"
import { isOntoAgent } from "../../sdk/mode"

const ONTO_SYSTEM_PROMPT = `你是 DataForge onto-agent v2。用户消息会内联单个建模任务 JSON（含 runId/taskId/taskType 与 input，input 内已有 outputContract）。直接基于 input 调用对应提交工具提交 payload，不要调用 onto_getTaskInput（仅在输入缺失时可用），禁止 bash/read/grep/glob。
规则：
- 只使用 input 中真实存在的 tableAssetId/fieldAssetId/constraintName/注释原文；严禁编造。
- 禁止 manual_confirmed；ddl_comment.quote 用支撑结论的最短连续原文片段（列注释带 column，表注释不带 column）。
- definition 写简洁业务定义（不复制整段注释）；可省略空字段；输出紧凑 JSON。
- 单元任务：columnScope 每列恰好进 columnBindings 或 ignoredColumns；必须采纳 derivedAttributeHints；identityAttributes 只放业务稳定标识；关系仅输出 blueprintSlice.relations 中的 owner 关系且单向；declared_fk 需匹配真实外键并用机械推导 cardinality/optional；非外键用 comment_inferred/join_key+note+evidence。
- 提交失败返回 issues，按 issues 修正后同会话重提（最多 3 次）；成功后不要再输出冗余正文。`

const MAX_SUBMISSIONS = 3
const submissions = new Map<string, number>()

export const name = "df-onto-mode"
export const inject = ["tools"]

function ok(data: unknown) {
  return { ok: true as const, data }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function resolveRunRoot(config: Record<string, unknown> | undefined, runId: string): string {
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(runId)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_ARGS: runId 非法：${runId}`)
  }
  const root = workspaceForCurrentCall(config)
  const ontoRoot = path.join(root, ".vds", "onto")
  const runRoot = path.resolve(ontoRoot, "runs", runId)
  if (!runRoot.startsWith(path.resolve(ontoRoot) + path.sep)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 非法工作区路径")
  }
  return runRoot
}

interface TaskRecord {
  taskId: string
  taskType: "blueprint" | "group" | "merge" | "unit" | "reconcile" | "structuralRerun"
  runId: string
  blueprintRevision: number
  unitId?: string
  inputDigest?: string
  input?: unknown
}

function loadTask(runRoot: string, taskId: string): TaskRecord {
  const safeKey = taskFileKey(taskId)
  const file = path.join(runRoot, "tasks", `${safeKey}.json`)
  if (!fs.existsSync(file)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_TASK_NOT_FOUND: 任务不存在：${taskId}`)
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as TaskRecord
  } catch (error) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_TASK_INVALID: 任务文件不可解析：${error instanceof Error ? error.message : String(error)}`)
  }
}

function loadContext(runRoot: string): DdlContext {
  const file = path.join(runRoot, "ddl-context.json")
  if (!fs.existsSync(file)) throw new ToolFailure(ErrCodes.E_ARGS, "E_CONTEXT_MISSING: 缺少 ddl-context.json")
  return JSON.parse(fs.readFileSync(file, "utf8")) as DdlContext
}

function loadBlueprint(runRoot: string): Blueprint | undefined {
  const file = path.join(runRoot, "blueprint.json")
  if (!fs.existsSync(file)) return undefined
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Blueprint
  } catch {
    return undefined
  }
}

/** 归一化 openQuestions 的确定性结构（补齐 target.kind/status/blocking 默认，不改变业务语义）。 */
function normalizeOpenQuestionsPayload(record: Record<string, unknown>): void {
  const questions = Array.isArray(record.openQuestions) ? record.openQuestions : []
  for (const question of questions) {
    const q = asRecord(question)
    if (!q) continue
    if (!q.status) q.status = "open"
    if (typeof q.blocking !== "boolean") q.blocking = false
    const target = asRecord(q.target)
    if (target && !target.kind) {
      if (target.attributeCode && target.entityCode) target.kind = "attribute"
      else if (target.entityCode) target.kind = "entity"
      else if (target.relationCode) target.kind = "relation"
      else if (target.candidateId) target.kind = "relation_candidate"
      else if (target.tableAssetId && target.column) target.kind = "column"
      else if (target.tableAssetId) target.kind = "table"
      else target.kind = "model"
    }
  }
}

/** 归一化 LLM 单元输出中的确定性信封字段/数值边界格式（不改变业务语义）。 */
function normalizeUnitPayload(payload: Record<string, unknown>, task: TaskRecord): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
  if (!next.runId) next.runId = task.runId
  if (typeof next.blueprintRevision !== "number") next.blueprintRevision = task.blueprintRevision
  if (!next.unitId && task.unitId) next.unitId = task.unitId
  normalizeOpenQuestionsPayload(next)
  const attributes = Array.isArray(next.attributes) ? next.attributes : []
  for (const attribute of attributes) {
    const attr = asRecord(attribute)
    const valueDomain = asRecord(attr?.valueDomain)
    const range = asRecord(valueDomain?.range)
    if (range) {
      if (typeof range.min === "number") range.min = String(range.min)
      if (typeof range.max === "number") range.max = String(range.max)
    }
  }
  return next
}

function normalizeBlueprintPayload(payload: Record<string, unknown>, task: TaskRecord, context: DdlContext): Record<string, unknown> {
  const next = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
  if (!next.schemaVersion) next.schemaVersion = "blueprint/v2"
  if (typeof next.revision !== "number") next.revision = task.blueprintRevision
  if (!next.status) next.status = "draft"
  normalizeOpenQuestionsPayload(next)
  // 补齐 identityHints 缺失的 tableAssetId（模型偶尔只写 column/note）：按实体映射表 + 列存在性确定性推断
  const dispositions = Array.isArray(next.tableDispositions) ? next.tableDispositions.map(item => asRecord(item)).filter(Boolean) as Array<Record<string, unknown>> : []
  const tablesByEntity = new Map<string, string[]>()
  const tableNameById = new Map<string, string>()
  for (const disposition of dispositions) {
    const tableId = typeof disposition.tableAssetId === "string" ? disposition.tableAssetId : ""
    const tableName = typeof disposition.tableName === "string" ? disposition.tableName : ""
    if (tableId && tableName) tableNameById.set(tableId, tableName)
    const codes = Array.isArray(disposition.entityCodes) ? disposition.entityCodes.map(String) : []
    for (const code of codes) {
      const list = tablesByEntity.get(code) ?? []
      if (tableId && !list.includes(tableId)) list.push(tableId)
      tablesByEntity.set(code, list)
    }
  }
  const columnTableIndex = new Map<string, string[]>()
  for (const table of context.tables ?? []) {
    for (const column of table.columns ?? []) {
      const key = `${String(column.name).trim().toLowerCase()}`
      const list = columnTableIndex.get(key) ?? []
      list.push(table.tableAssetId)
      columnTableIndex.set(key, list)
    }
  }
  const entities = Array.isArray(next.entities) ? next.entities : []
  for (const rawEntity of entities) {
    const entity = asRecord(rawEntity)
    if (!entity) continue
    const code = typeof entity.code === "string" ? entity.code : ""
    const mappedTables = tablesByEntity.get(code) ?? []
    const hints = Array.isArray(entity.identityHints) ? entity.identityHints : []
    for (const rawHint of hints) {
      const hint = asRecord(rawHint)
      if (!hint || typeof hint.tableAssetId === "string" && hint.tableAssetId.trim() && context.tables?.some(t => t.tableAssetId === hint.tableAssetId)) continue
      const column = typeof hint.column === "string" ? hint.column.trim().toLowerCase() : ""
      const tableHintName = typeof hint.tableName === "string" ? hint.tableName.trim().toLowerCase() : ""
      let resolved = ""
      if (tableHintName) {
        for (const [id, name] of tableNameById.entries()) {
          if (name.trim().toLowerCase() === tableHintName) { resolved = id; break }
        }
      }
      if (!resolved && column) {
        const candidates = (columnTableIndex.get(column) ?? []).filter(id => mappedTables.length === 0 || mappedTables.includes(id))
        const inMapped = candidates.filter(id => mappedTables.includes(id))
        if (inMapped.length === 1) resolved = inMapped[0]
        else if (inMapped.length > 1) resolved = inMapped[0]
        else if (mappedTables.length === 1) resolved = mappedTables[0]
      }
      if (resolved) hint.tableAssetId = resolved
    }
  }
  return next
}

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

function submitCountKey(runRoot: string, taskId: string): string {
  return `${runRoot}::${taskId}`
}

function sessionKeyOf(exec: { agent?: { id?: string; session?: { id?: string; header?: { id?: string } } } }): string {
  return exec.agent?.session?.id ?? exec.agent?.session?.header?.id ?? exec.agent?.id ?? 'local'
}

function bumpSubmission(runRoot: string, taskId: string, sessionId?: string): { key: string; count: number } {
  const key = `${submitCountKey(runRoot, taskId)}::${sessionId ?? 'local'}`
  const count = (submissions.get(key) ?? 0) + 1
  submissions.set(key, count)
  return { key, count }
}

function rejectList(issues: Array<{ code: string; severity: string; path?: string; message: string }>): {
  accepted: false
  issues: Array<{ code: string; severity: string; path?: string; message: string }>
} {
  return {
    accepted: false,
    issues: issues.filter(issue => issue.severity === "error" || issue.severity === "conflict").slice(0, 60)
  }
}

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const systemPrompt = (typeof ctx.get === "function" ? ctx.get("systemPrompt") : (ctx as Record<string, unknown>).systemPrompt) as
    | { section(input: { name: string; order?: number; text: string | ((context: { agent?: unknown }) => string) }): void }
    | undefined
  systemPrompt?.section({
    name: "df-onto-mode",
    order: 70,
    text: (context) => isOntoAgent(context as { agent?: never }) ? ONTO_SYSTEM_PROMPT : "",
  })

  const tools = [
    defineTool<Record<string, unknown>>({
      name: "onto_getTaskInput",
      description: "读取宿主分配的建模任务输入（蓝图/单元/语义校对）。必须首先调用；返回 taskId/taskType/runId/blueprintRevision/instruction 与 input。",
      parameters: objSchema({
        runId: str,
        taskId: str,
      }, ["runId", "taskId"]),
      execute: async (args) => {
        const runId = String(args.runId ?? "").trim()
        const taskId = String(args.taskId ?? "").trim()
        if (!runId || !taskId) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 缺少 runId/taskId")
        const runRoot = resolveRunRoot(config, runId)
        const task = loadTask(runRoot, taskId)
        return ok({
          taskId: task.taskId,
          taskType: task.taskType,
          runId: task.runId,
          blueprintRevision: task.blueprintRevision,
          ...(task.unitId ? { unitId: task.unitId } : {}),
          input: task.input,
        })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_submitBlueprint",
      description: "提交全局蓝图任务结果。payload 必须是合法 Blueprint v2 对象（schemaVersion=blueprint/v2）。提交前校验 schema 与 B1–B10；失败返回结构化 issues，修正后可在同一会话重新提交。",
      parameters: objSchema({
        runId: str,
        taskId: str,
        payload: { type: "object" },
      }, ["runId", "taskId", "payload"]),
      execute: async (args, exec) => {
        const runId = String(args.runId ?? "").trim()
        const taskId = String(args.taskId ?? "").trim()
        const payload = asRecord(args.payload)
        if (!runId || !taskId || !payload) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 缺少 runId/taskId/payload")
        const runRoot = resolveRunRoot(config, runId)
        const task = loadTask(runRoot, taskId)
        if (task.taskType !== "blueprint" && task.taskType !== "group" && task.taskType !== "merge") {
          throw new ToolFailure(ErrCodes.E_ARGS, `E_TASK_TYPE: 当前任务不是蓝图任务：${task.taskType}`)
        }
        const { key: submitKey, count } = bumpSubmission(runRoot, taskId, sessionKeyOf(exec))
        if (count > MAX_SUBMISSIONS) {
          return ok({ accepted: false, code: "E_TOOL_SUBMIT_LIMIT", issues: [{ code: "E_TOOL_SUBMIT_LIMIT", severity: "error", message: "单会话提交超过 3 次" }] })
        }
        if (containsManualMarker(payload)) {
          return ok({ accepted: false, code: "E_MANUAL_EVIDENCE_FORBIDDEN", issues: [{ code: "E_MANUAL_EVIDENCE_FORBIDDEN", severity: "error", message: "LLM 蓝图禁止包含 manual_confirmed 证据或 source" }] })
        }
        const context = loadContext(runRoot)
        const normalized = normalizeBlueprintPayload(payload, task, context)
        const blueprint = normalized as unknown as Blueprint
        const validation = validateBlueprint(blueprint, context, { facts: extractFactBase(context) })
        if (!validation.ok) {
          return ok(rejectList(validation.issues))
        }
        const outputDigest = sha256Hex(JSON.stringify(normalized))
        const outputFile = path.join(runRoot, "tasks", `${taskFileKey(taskId)}.output.json`)
        writeAtomic(outputFile, normalized)
        submissions.delete(submitKey)
        return ok({ accepted: true, outputDigest, validation: { ok: true, summary: validation.summary } })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_submitUnit",
      description: "提交 Phase 2 单元输出。payload 必须满足 UnitOutput：覆盖输入 columnScope 每一列（绑定或 ignoredColumns）、提交实体属性/关系/证据/开放问题。校验失败返回 issues，修正后在当前会话重新提交。",
      parameters: objSchema({
        runId: str,
        taskId: str,
        payload: { type: "object" },
      }, ["runId", "taskId", "payload"]),
      execute: async (args, exec) => {
        const runId = String(args.runId ?? "").trim()
        const taskId = String(args.taskId ?? "").trim()
        const payload = asRecord(args.payload)
        if (!runId || !taskId || !payload) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 缺少 runId/taskId/payload")
        const runRoot = resolveRunRoot(config, runId)
        const task = loadTask(runRoot, taskId)
        if (task.taskType !== "unit") throw new ToolFailure(ErrCodes.E_ARGS, `E_TASK_TYPE: 当前任务不是单元任务：${task.taskType}`)
        const { key: submitKey, count } = bumpSubmission(runRoot, taskId, sessionKeyOf(exec))
        if (count > MAX_SUBMISSIONS) {
          return ok({ accepted: false, code: "E_TOOL_SUBMIT_LIMIT", issues: [{ code: "E_TOOL_SUBMIT_LIMIT", severity: "error", message: "单会话提交超过 3 次" }] })
        }
        if (containsManualMarker(payload)) {
          return ok({ accepted: false, code: "E_MANUAL_EVIDENCE_FORBIDDEN", issues: [{ code: "E_MANUAL_EVIDENCE_FORBIDDEN", severity: "error", message: "LLM 单元输出禁止包含 manual_confirmed 证据或 source" }] })
        }
        const context = loadContext(runRoot)
        const blueprint = loadBlueprint(runRoot)
        const unitInput = task.input as UnitInput
        const normalized = normalizeUnitPayload(payload, task)
        const validation = validateUnitOutput({
          context,
          ...(blueprint ? { blueprint } : {}),
          unitInput,
          output: normalized as unknown as UnitOutput
        })
        if (!validation.ok) {
          return ok(rejectList(validation.issues))
        }
        const outputDigest = sha256Hex(JSON.stringify(normalized))
        const outputFile = path.join(runRoot, "tasks", `${taskFileKey(taskId)}.output.json`)
        writeAtomic(outputFile, normalized)
        submissions.delete(submitKey)
        return ok({ accepted: true, outputDigest, validation: { ok: true, summary: validation.summary } })
      },
    }),
    defineTool<Record<string, unknown>>({
      name: "onto_submitReconciliation",
      description: "提交 Phase 3 语义校对补丁（ReconciliationPatch：runId/blueprintRevision/patchVersion/operations）。仅允许白名单语义操作，不得修改实体集合/编码/绑定；禁止 manual_confirmed。",
      parameters: objSchema({
        runId: str,
        taskId: str,
        payload: { type: "object" },
      }, ["runId", "taskId", "payload"]),
      execute: async (args, exec) => {
        const runId = String(args.runId ?? "").trim()
        const taskId = String(args.taskId ?? "").trim()
        const payload = asRecord(args.payload)
        if (!runId || !taskId || !payload) throw new ToolFailure(ErrCodes.E_ARGS, "E_ARGS: 缺少 runId/taskId/payload")
        const runRoot = resolveRunRoot(config, runId)
        const task = loadTask(runRoot, taskId)
        if (task.taskType !== "reconcile") throw new ToolFailure(ErrCodes.E_ARGS, `E_TASK_TYPE: 当前任务不是语义校对任务：${task.taskType}`)
        const { key: submitKey, count } = bumpSubmission(runRoot, taskId, sessionKeyOf(exec))
        if (count > MAX_SUBMISSIONS) {
          return ok({ accepted: false, code: "E_TOOL_SUBMIT_LIMIT", issues: [{ code: "E_TOOL_SUBMIT_LIMIT", severity: "error", message: "单会话提交超过 3 次" }] })
        }
        if (containsManualMarker(payload)) {
          return ok({ accepted: false, code: "E_MANUAL_EVIDENCE_FORBIDDEN", issues: [{ code: "E_MANUAL_EVIDENCE_FORBIDDEN", severity: "error", message: "语义校对补丁禁止包含 manual_confirmed 证据或 source" }] })
        }
        const normalizedPatch = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
        if (!normalizedPatch.runId) normalizedPatch.runId = runId
        if (typeof normalizedPatch.blueprintRevision !== "number") normalizedPatch.blueprintRevision = task.blueprintRevision
        if (typeof normalizedPatch.patchVersion !== "number") normalizedPatch.patchVersion = 1
        normalizeOpenQuestionsPayload(normalizedPatch)
        const patch = normalizedPatch as unknown as ReconciliationPatch
        const issues: Array<{ code: string; severity: string; path?: string; message: string }> = []
        const allowedOps = new Set([
          "set_name", "set_aliases", "set_definition", "set_caveats", "set_grain",
          "update_relation_metadata", "resolve_open_question", "accept_open_question_risk",
          "add_open_question", "apply_metadata_amendment"
        ])
        if (!Array.isArray(patch.operations)) issues.push({ code: "V2_PATCH_INVALID", severity: "error", path: "/operations", message: "operations 必须是数组" })
        else {
          patch.operations.forEach((operation, index) => {
            const op = asRecord(operation)
            if (!op) {
              issues.push({ code: "V2_PATCH_INVALID", severity: "error", path: `/operations/${index}`, message: "operation 必须是对象" })
              return
            }
            if (!allowedOps.has(String(op.op))) issues.push({ code: "V2_PATCH_INVALID", severity: "error", path: `/operations/${index}/op`, message: `不支持的补丁操作：${String(op.op)}` })
            if (containsManualMarker(op)) issues.push({ code: "E_MANUAL_EVIDENCE_FORBIDDEN", severity: "error", path: `/operations/${index}`, message: "补丁操作禁止 manual_confirmed" })
          })
        }
        if (patch.runId !== runId) issues.push({ code: "V2_PATCH_INVALID", severity: "error", path: "/runId", message: "patch.runId 与任务不一致" })
        if (patch.blueprintRevision !== task.blueprintRevision) issues.push({ code: "V2_PATCH_INVALID", severity: "error", path: "/blueprintRevision", message: "patch.blueprintRevision 与任务不一致" })
        if (issues.length > 0) return ok({ accepted: false, issues })
        const outputDigest = sha256Hex(JSON.stringify(normalizedPatch))
        const outputFile = path.join(runRoot, "tasks", `${taskFileKey(taskId)}.output.json`)
        writeAtomic(outputFile, normalizedPatch)
        submissions.delete(submitKey)
        return ok({ accepted: true, outputDigest })
      },
    }),
  ]

  registerTools(ctx, tools, { requiresMode: "onto" })
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
