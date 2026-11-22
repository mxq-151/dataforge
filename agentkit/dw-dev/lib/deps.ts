/**
 * 依赖校验与 DAG 环检测（设计文档 3.7 / 5.3 dep_check / G4）。
 *
 * 事实源是代码头 @依赖 与 scheduling/{task_name}.yaml；registry 提供任务登记，
 * external_tasks.yaml 提供外部同步任务白名单。
 */
import fs from "node:fs"
import path from "node:path"
import { CODES, CODE_DIR, SCHEDULING_DIR } from "./constants"
import { isKnownTask, loadExternalTasks, loadRegistry, taskRecord } from "./registry"
import { parseHeader, splitList } from "./header"
import { parseYaml } from "./yaml"
import type { Finding, Schedule } from "./schema"

const CODE_EXT = new Set([".sql", ".py", ".scala", ".java"])

export type DepRef = { project: string; task: string }

export type TaskNode = {
  taskName: string
  project: string
  file: string
  deps: DepRef[]
  params: string[]
  engine?: string
  outputFqn?: string
}

export function listCodeFiles(root: string): string[] {
  const base = path.join(root, CODE_DIR)
  if (!fs.existsSync(base)) return []
  const output: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (CODE_EXT.has(path.extname(entry.name))) output.push(path.relative(root, full).split(path.sep).join("/"))
    }
  }
  walk(base)
  return output.sort()
}

export function parseDepValue(value: string | undefined): DepRef[] {
  if (!value || value.trim() === "无") return []
  return splitList(value).map((item) => {
    const [project, task] = item.split(".")
    return { project, task }
  })
}

export function parseParamKeys(value: string | undefined): string[] {
  if (!value) return []
  const tokens = value.split(/\s+/).filter(Boolean)
  return tokens.filter((token) => token.startsWith("--")).map((token) => token.slice(2))
}

export function readSchedule(root: string, taskName: string): { schedule: Schedule | null; findings: Finding[] } {
  const file = path.join(root, SCHEDULING_DIR, `${taskName}.yaml`)
  if (!fs.existsSync(file)) {
    return {
      schedule: null,
      findings: [
        {
          level: "blocker",
          code: CODES.DEP_SCHEDULE,
          rule: "scheduling 缺失",
          msg: `任务 ${taskName} 缺少 ${SCHEDULING_DIR}/${taskName}.yaml`,
        },
      ],
    }
  }
  try {
    const parsed = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== "object") throw new Error("YAML 根节点必须是映射")
    const schedule: Schedule = {
      task_name: String(parsed.task_name ?? ""),
      project: String(parsed.project ?? ""),
      schedule_type: "cron",
      cron: String(parsed.cron ?? ""),
      timeout_min: Number(parsed.timeout_min ?? 0),
      retry: {
        times: Number((parsed.retry as Record<string, unknown> | undefined)?.times ?? -1),
        interval_min: Number((parsed.retry as Record<string, unknown> | undefined)?.interval_min ?? -1),
      },
      alarm_group: String(parsed.alarm_group ?? ""),
      priority: String(parsed.priority ?? ""),
      queue: String(parsed.queue ?? ""),
      worker_group: String(parsed.worker_group ?? ""),
      params: Object.fromEntries(
        Object.entries((parsed.params as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => [key, String(value)]),
      ),
      depends_on: Array.isArray(parsed.depends_on) ? (parsed.depends_on as unknown[]).map(String) : [],
    }
    if (parsed.schedule_type && parsed.schedule_type !== "cron") {
      throw new Error(`schedule_type 必须是 cron，实际 ${String(parsed.schedule_type)}`)
    }
    return { schedule, findings: [] }
  } catch (error) {
    return {
      schedule: null,
      findings: [
        {
          level: "blocker",
          code: CODES.DEP_SCHEDULE,
          rule: "scheduling 解析",
          msg: `${SCHEDULING_DIR}/${taskName}.yaml 解析失败：${(error as Error).message}`,
        },
      ],
    }
  }
}

export type DagResult = {
  nodes: TaskNode[]
  order: string[]
  findings: Finding[]
}

export function collectNodes(root: string, defaultProject = "dw_project"): TaskNode[] {
  return listCodeFiles(root).map((file) => {
    const text = fs.readFileSync(path.join(root, file), "utf8")
    const header = parseHeader(text, file)
    const taskName = path.basename(file).replace(/\.[^.]+$/, "")
    const registryTask = taskRecord(root, taskName)
    const schedule = fs.existsSync(path.join(root, SCHEDULING_DIR, `${taskName}.yaml`))
      ? (parseYaml(fs.readFileSync(path.join(root, SCHEDULING_DIR, `${taskName}.yaml`), "utf8")) as Record<string, unknown>)
      : null
    const project = String(schedule?.project ?? registryTask?.project ?? defaultProject)
    return {
      taskName,
      project,
      file,
      deps: parseDepValue(header.keys["依赖"]),
      params: parseParamKeys(header.keys["程序参数"]),
      engine: header.keys["引擎"],
      outputFqn: header.keys["产出表"],
    }
  })
}

function normalizeProjectTask(value: string): string {
  const parts = value.split(".")
  return parts.length === 2 ? `${parts[0]}.${parts[1]}` : value
}

/** 依赖存在性 + 环检测 + 任务名/登记/调度三方一致。 */
export function checkDependencies(root: string, defaultProject = "dw_project"): DagResult {
  const findings: Finding[] = []
  const nodes = collectNodes(root, defaultProject)
  const byName = new Map<string, TaskNode[]>()

  for (const node of nodes) {
    const list = byName.get(node.taskName) ?? []
    list.push(node)
    byName.set(node.taskName, list)
  }
  for (const [taskName, list] of byName) {
    if (list.length > 1) {
      findings.push({
        level: "blocker",
        code: CODES.DEP_TASK,
        rule: "任务名唯一",
        msg: `任务名 ${taskName} 同时对应 ${list.map((item) => item.file).join(", ")}`,
      })
    }
  }

  const registry = loadRegistry(root)
  const external = loadExternalTasks(root)
  const knownExternal = new Set(external.map((item) => `${item.project}.${item.taskName}`))

  for (const node of nodes) {
    const registered = registry.tasks[node.taskName]
    if (!registered) {
      findings.push({
        level: "blocker",
        code: CODES.DEP_TASK,
        rule: "task_registry 登记",
        msg: `任务 ${node.taskName}（${node.file}）未在 task_registry 登记`,
      })
    } else {
      if (registered.path && registered.path !== node.file) {
        findings.push({
          level: "blocker",
          code: CODES.DEP_TASK,
          rule: "任务路径一致",
          msg: `${node.taskName} 登记路径 ${registered.path} 与文件 ${node.file} 不一致`,
        })
      }
      if (registered.project !== node.project) {
        findings.push({
          level: "blocker",
          code: CODES.DEP_TASK,
          rule: "project 一致",
          msg: `${node.taskName} 登记 project=${registered.project}，调度/契约 project=${node.project}`,
        })
      }
    }

    for (const dep of node.deps) {
      const key = `${dep.project}.${dep.task}`
      if (!isKnownTask(root, dep.project, dep.task) && !knownExternal.has(key)) {
        const existsLocally = byName.has(dep.task)
        findings.push({
          level: "blocker",
          code: existsLocally ? CODES.DEP_TASK : CODES.DEP_MISSING,
          rule: existsLocally ? "依赖未登记" : "依赖不存在",
          msg: existsLocally
            ? `${node.taskName} 依赖 ${key}：本地有同名任务但未登记到 task_registry/external_tasks`
            : `${node.taskName} 依赖 ${key} 不存在（task_registry 与 external_tasks 均无）`,
        })
      }
    }

    // scheduling 一致
    const { schedule, findings: scheduleFindings } = readSchedule(root, node.taskName)
    findings.push(...scheduleFindings)
    if (schedule) {
      if (schedule.task_name !== node.taskName) {
        findings.push({
          level: "blocker",
          code: CODES.DEP_SCHEDULE,
          rule: "task_name 一致",
          msg: `${SCHEDULING_DIR}/${node.taskName}.yaml 的 task_name=${schedule.task_name} 与文件名不一致`,
        })
      }
      const headerDeps = node.deps.map((dep) => `${dep.project}.${dep.task}`).sort()
      const scheduleDeps = schedule.depends_on
        .map(normalizeProjectTask)
        .filter((item) => item && item !== "无")
        .sort()
      if (headerDeps.join(",") !== scheduleDeps.join(",")) {
        findings.push({
          level: "blocker",
          code: CODES.DEP_SCHEDULE,
          rule: "依赖双向一致",
          msg: `${node.taskName} 代码头依赖 [${headerDeps.join(",")}] 与 scheduling.depends_on [${scheduleDeps.join(",")}] 不一致`,
        })
      }
      for (const param of node.params) {
        if (!(param in schedule.params)) {
          findings.push({
            level: "blocker",
            code: CODES.DEP_SCHEDULE,
            rule: "参数一致",
            msg: `${node.taskName} 的 @程序参数 ${param} 未在 scheduling.params 中映射`,
          })
        } else if (!schedule.params[param].includes("$[")) {
          findings.push({
            level: "warning",
            code: CODES.DEP_SCHEDULE,
            rule: "参数映射",
            msg: `${node.taskName} 的 scheduling.params.${param}=${schedule.params[param]} 不是 $[...] 时间映射`,
          })
        }
      }
      for (const key of Object.keys(schedule.params)) {
        if (node.params.length > 0 && !node.params.includes(key)) {
          findings.push({
            level: "warning",
            code: CODES.DEP_SCHEDULE,
            rule: "多余参数",
            msg: `${node.taskName} 的 scheduling.params.${key} 在代码头 @程序参数 中没有对应项`,
          })
        }
      }
      for (const field of ["cron", "alarm_group", "queue", "worker_group", "priority"] as const) {
        if (!schedule[field]) {
          findings.push({
            level: "blocker",
            code: CODES.DEP_SCHEDULE,
            rule: "scheduling 必填",
            msg: `${node.taskName} 的 scheduling.${field} 为空`,
          })
        }
      }
      if (!(schedule.timeout_min > 0)) {
        findings.push({
          level: "blocker",
          code: CODES.DEP_SCHEDULE,
          rule: "timeout_min",
          msg: `${node.taskName} 的 scheduling.timeout_min 必须 > 0`,
        })
      }
    }
  }

  // 环检测（含自环）
  const adjacency = new Map<string, string[]>()
  for (const node of nodes) {
    adjacency.set(
      node.taskName,
      node.deps.map((dep) => dep.task),
    )
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const stack: string[] = []
  const order: string[] = []
  let cycleReported = false

  const visit = (name: string): void => {
    if (visited.has(name)) return
    if (visiting.has(name)) {
      if (!cycleReported) {
        const start = stack.indexOf(name)
        findings.push({
          level: "blocker",
          code: CODES.DEP_CYCLE,
          rule: "DAG 环",
          msg: `依赖成环：${[...stack.slice(start), name].join(" -> ")}`,
        })
        cycleReported = true
      }
      return
    }
    visiting.add(name)
    stack.push(name)
    for (const next of adjacency.get(name) ?? []) {
      if (adjacency.has(next)) visit(next)
    }
    stack.pop()
    visiting.delete(name)
    visited.add(name)
    order.push(name)
  }
  for (const node of nodes) visit(node.taskName)

  return { nodes, order, findings }
}

/** 供文档使用：任务 -> 依赖的文本。 */
export function dagSummary(result: DagResult): string {
  return result.nodes
    .map((node) => `${node.project}.${node.taskName} <- ${node.deps.map((dep) => `${dep.project}.${dep.task}`).join(", ") || "无"}`)
    .join("\n")
}
