/**
 * code-agent 的代码结构规范：目录分层 + 代码头块注释约定。
 *
 * 目录结构（代码类型 × 引擎/数仓分层，代码文件硬约束）：
 *   sqls/<layer>/…                                       SQL 脚本（layer ∈ ods|dwd|dws|ads）
 *   python/<layer>/…                                     Python 程序
 *   spark-app/src/main/{java|scala}/{groupId}/{layer}/…  Spark 作业（groupId 为包路径，如 com/dataforge）
 *   flink-app/src/main/{java|scala}/{groupId}/{layer}/…  Flink 作业
 * 注意：ddls/<engine>/ 的 DDL 脚本由 docs-agent 的数仓设计子 agent（data-designer，
 * ddl-write 工具）产出，不在 code-agent 的写入范围内（依赖图/表校验仍会读取它们）。
 *
 * 代码头块注释（机器可解析的 `@key: value` 约定，写在文件首个注释块内）：
 *   -- @datasource: sales.orders, sales.customers    数据源表（逗号分隔）
 *   -- @engine: spark                                执行引擎（spark|flink|hive）
 *   -- @upstream: sqls/ods/ods_orders.sql            前置依赖任务/产物（工作区路径）
 *   -- @params: dt=业务日期, hour=小时               运行参数说明
 * python 用 #，java/scala/kotlin 用 // 或 /* *\/。
 *
 * 校验分两级（code-check 调用）：
 * - codeHeaderIssues：error 级——代码文件缺任一标准字段、@engine 越枚举，
 *   ok=false 进入修复循环；
 * - upstreamGraphIssues：@upstream 依赖图——① 声明的工作区路径必须存在
 *   （E_UPSTREAM_MISSING）；② 依赖闭包内出现环（a→b→a）即调度死锁
 *   （E_UPSTREAM_CYCLE，error）；③ 值不像路径（外部调度任务名）跳过。
 */
import fs from "node:fs"
import path from "node:path"
import { readTextFile } from "../../../shared/lib/util"

/** 顶层目录白名单（结构规范唯一事实源；write.ts 转发导出保持兼容）。
 *  ddls/ 由 docs-agent 的 data-designer（ddl-write）产出，不在 code-agent 写入范围。 */
export const CODE_TOP_PREFIXES = ["flink-app/", "spark-app/", "python/", "sqls/"] as const

/** 数仓分层（与文档第 8 章一致）。 */
export const WAREHOUSE_LAYERS = ["ods", "dwd", "dws", "ads"] as const
const LAYER_SET = new Set<string>(WAREHOUSE_LAYERS)

/** 执行引擎枚举（@engine 字段校验用；Python 作业允许 python/python3）。 */
export const CODE_ENGINES = ["spark", "flink", "hive", "python", "python3"] as const

/** 作业引擎枚举（与 @engine 头字段一致）。 */
export const JOB_ENGINES = ["spark", "flink", "python"] as const
export type JobEngine = (typeof JOB_ENGINES)[number]

/** 从计划/产出文件推断作业引擎；mixed 时按 spark→flink→python 固定顺序返回。 */
export function jobEnginesOf(files: string[]): JobEngine[] {
  const found = new Set<JobEngine>()
  for (const file of files) {
    const normalized = file.replace(/\\/g, "/").replace(/^\.\//, "")
    if (normalized.startsWith("spark-app/")) found.add("spark")
    else if (normalized.startsWith("flink-app/")) found.add("flink")
    else if (normalized.startsWith("python/")) found.add("python")
  }
  return JOB_ENGINES.filter((engine) => found.has(engine))
}

/** 作业子 agent 的引擎规范注入；由 context 按 jobEngines 选择，避免在 prompt 里混写两套 API。 */
export const JOB_ENGINE_GUIDANCE: Record<JobEngine, string> = {
  spark:
    "Spark：DataFrame/Catalyst；暴露 build(spark) 纯构建入口；依赖 spark-sql；pom 从 dsh-kit/agents/code-agent/templates/spark-app/pom.xml 复制；头注释 @engine: spark。",
  flink:
    "Flink：Table API/DataStream；暴露 build(tEnv) 纯构建入口；依赖 flink-table-planner-loader；pom 从 dsh-kit/agents/code-agent/templates/flink-app/pom.xml 复制；头注释 @engine: flink。",
  python:
    "Python：按 python/<layer>/ 编排 ODS→DWD→DWS→ADS 与 DQC；头注释 @engine: python；PlanReport 用 code-plan-report 生成，不要手写 harness。",
}

/** plan 文件路径与实际写入文件可能不完全一致；统一在这里推断，父/子 agent 共用。 */
export function resolveJobEngines(planFiles: unknown, facts: Record<string, unknown>): JobEngine[] {
  const files: string[] = []
  if (Array.isArray(planFiles)) files.push(...planFiles.map(String))
  for (const key of ["files", "sqlFiles", "jobFiles"]) {
    const value = facts[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item === "string") files.push(item)
      else if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
        files.push((item as { path: string }).path)
      }
    }
  }
  return jobEnginesOf(files)
}



/** 代码文件扩展名：必须落在分层结构中。 */
const CODE_EXT = /\.(sql|py|scala|java|kt)$/i

/** ddls 引擎段：小写标识（hive/doris/starrocks…），开放扩展。 */
const ENGINE_SEGMENT_RE = /^[a-z][a-z0-9_-]*$/

export interface CodePathInfo {
  normalized: string
  /** 顶层目录前缀。 */
  prefix: string
  /** true = 代码文件，已按分层规则校验通过；false = 非代码文件，自由放置。 */
  strict: boolean
  layer?: string
  /** ddls 引擎段（仅 resolveDdlPath）。 */
  engine?: string
}

/**
 * 解析 code-agent 可写的代码路径。
 * 返回 null = 路径非法（越界/顶层前缀不在白名单/代码文件未落分层结构），
 * 由调用方抛 E_CODE_PATH。注意：ddls/ 不在 code-agent 写入范围（由 docs-agent
 * 的 data-designer 通过 ddl-write 产出，走 resolveDdlPath）。
 * 非代码文件在合法顶层目录下自由放置。
 */
export function resolveCodePath(target: string): CodePathInfo | null {
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "")
  if (normalized.startsWith("/") || normalized.includes("..")) return null
  const prefix = CODE_TOP_PREFIXES.find((item) => normalized.startsWith(item))
  if (!prefix) return null
  const rest = normalized.slice(prefix.length)
  if (!CODE_EXT.test(normalized)) return { normalized, prefix, strict: false }
  const segments = rest.split("/").filter(Boolean)

  if (prefix === "python/" || prefix === "sqls/") {
    // python/<layer>/… 与 sqls/<layer>/…：首段必须是数仓分层。
    if (segments.length < 2 || !LAYER_SET.has(segments[0])) return null
    return { normalized, prefix, strict: true, layer: segments[0] }
  }
  // flink-app/ spark-app/：src/main/{java|scala}/{groupId}/{layer}/…
  // groupId 至少一段、倒数第二段必须是分层、最后一段是文件。
  const srcMatch = /^src\/main\/(java|scala)\//.exec(rest)
  if (!srcMatch) return null
  const after = rest.slice(srcMatch[0].length).split("/").filter(Boolean)
  if (after.length < 3 || !LAYER_SET.has(after[after.length - 2])) return null
  return { normalized, prefix, strict: true, layer: after[after.length - 2] }
}

/**
 * 计划报告等 review 级 JSON 产物：允许进入 code-plan/review 覆盖范围，
 * 但不允许 code-write 直接写入（必须由 harness 生成，避免伪造执行计划）。
 */
export function isPlanArtifactPath(target: string): boolean {
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "")
  return /^plans\/[A-Za-z0-9_.-]+\.json$/.test(normalized) && !normalized.includes("..")
}

/** plan.files 允许的路径：可写代码路径 ∪ plans/*.json。 */
export function isAllowedPlanPath(target: string): boolean {
  return isPlanArtifactPath(target) || resolveCodePath(target) !== null
}

/**
 * 解析 DDL 路径（ddls/<engine>/<name>.sql）——供 docs-agent 的 ddl-write 使用。
 * engine 为小写标识（hive/doris/starrocks…，开放扩展）。
 */
export function resolveDdlPath(target: string): CodePathInfo | null {
  const normalized = target.replace(/\\/g, "/").replace(/^\.\//, "")
  if (normalized.startsWith("/") || normalized.includes("..")) return null
  if (!normalized.startsWith("ddls/")) return null
  if (!CODE_EXT.test(normalized)) return null
  const segments = normalized.slice("ddls/".length).split("/").filter(Boolean)
  const engine = segments[0]
  if (segments.length < 2 || !engine || !ENGINE_SEGMENT_RE.test(engine)) return null
  return { normalized, prefix: "ddls/", strict: true, engine }
}

const HEADER_LINE = /^(?:--|\/\/|#|\*|\/\*)\s?(.*)$/

/** 提取文件首个注释块内的 `@key: value` 头说明（遇到代码行即停）。 */
export function parseCodeHeader(content: string): Record<string, string> {
  const header: Record<string, string> = {}
  const lines = content.split("\n").slice(0, 40)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    const match = HEADER_LINE.exec(line)
    if (!match) break
    const text = match[1] ?? ""
    for (const field of text.matchAll(/@([a-zA-Z_]\w*)\s*(?:[:：]|=)\s*([^@]*?)(?=\s+@[\w]+\s*(?:[:：]|=)|$)/g)) {
      const key = field[1].toLowerCase()
      const value = field[2].trim()
      if (value) header[key] = value
    }
  }
  return header
}

/** 从代码头提取 @upstream 声明（逗号/分号/空白分隔多个）。 */
export function extractUpstreams(content: string): string[] {
  const raw = parseCodeHeader(content).upstream ?? ""
  return raw
    .split(/[,，;；\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

const CODE_SUFFIX = /\.(sql|py|scala|java|kt|sh|conf|json)$/i

/** upstream 值是否是可校验的工作区路径（含 / 或带代码产物后缀）；否则视为外部任务名跳过。 */
export function isPathLike(value: string): boolean {
  return value.includes("/") || CODE_SUFFIX.test(value)
}

const HEADER_REQUIRED_FILES = /\.(sql|py|scala|java|kt)$/i

export interface CodeIssue {
  code: string
  message: string
  severity: "error" | "warning"
}

/**
 * 代码头约定校验（error 级：缺任一标准字段即阻断，修复循环补全）。
 * 对全部代码文件（.sql/.py/.scala/.java/.kt）生效——路径规则已保证它们
 * 落在 ddls/sqls/python/spark-app/flink-app 分层结构中。
 */
export function codeHeaderIssues(target: string, content: string): CodeIssue[] {
  const issues: CodeIssue[] = []
  if (!HEADER_REQUIRED_FILES.test(target)) return issues
  const header = parseCodeHeader(content)
  if (!header.datasource) {
    issues.push({
      code: "E_CODE_HEADER_MISSING",
      message: `${target} 代码头缺少 @datasource（数据源表，逗号分隔），约定见提示词代码头规范`,
      severity: "error",
    })
  }
  if (!header.engine) {
    issues.push({
      code: "E_CODE_HEADER_MISSING",
      message: `${target} 代码头缺少 @engine（执行引擎：${CODE_ENGINES.join("|")}），约定见提示词代码头规范`,
      severity: "error",
    })
  } else if (!CODE_ENGINES.includes(header.engine.toLowerCase() as (typeof CODE_ENGINES)[number])) {
    issues.push({
      code: "E_CODE_HEADER_ENGINE",
      message: `${target} 代码头 @engine=${header.engine} 不在约定枚举（${CODE_ENGINES.join("|")}）`,
      severity: "error",
    })
  }
  if (!header.upstream) {
    issues.push({
      code: "E_CODE_HEADER_MISSING",
      message: `${target} 代码头缺少 @upstream（前置依赖任务/产物的工作区路径，多个用逗号分隔；外部调度任务名可不带路径）`,
      severity: "error",
    })
  }
  if (!header.params) {
    issues.push({
      code: "E_CODE_HEADER_MISSING",
      message: `${target} 代码头缺少 @params（运行参数说明，如 dt=业务日期）`,
      severity: "error",
    })
  }
  return issues
}

/**
 * @upstream 依赖图校验：从本次 check 的文件沿 upstream 递归构建依赖闭包，
 * ① 存在性——声明的工作区路径文件必须存在（E_UPSTREAM_MISSING）；
 * ② 环检测——依赖闭包内出现 a→b→a 环即调度死锁（E_UPSTREAM_CYCLE，error）；
 * ③ 值不像路径（外部调度任务名，如 ods_sync_daily）无法校验，跳过。
 * workspace 读取失败按降级处理（调用方兜底 W_UPSTREAM_GRAPH_UNAVAILABLE）。
 */
export function upstreamGraphIssues(workspace: string, targets: readonly string[]): CodeIssue[] {
  const issues: CodeIssue[] = []
  const norm = (value: string): string =>
    value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim()
  const exists = (relPath: string): boolean => {
    try {
      return fs.existsSync(path.join(workspace, relPath))
    } catch {
      return false
    }
  }
  const graph = new Map<string, string[]>()
  const queue: string[] = [...new Set(targets.map(norm).filter(Boolean))]
  const visited = new Set<string>()
  while (queue.length > 0 && graph.size < 500) {
    const node = queue.shift() as string
    if (visited.has(node)) continue
    visited.add(node)
    let upstreams: string[] = []
    try {
      upstreams = extractUpstreams(readTextFile(workspace, node))
    } catch {
      upstreams = []
    }
    const edges = upstreams.filter(isPathLike).map(norm).filter(Boolean)
    graph.set(node, edges)
    for (const edge of edges) {
      if (exists(edge) && !visited.has(edge)) queue.push(edge)
    }
  }
  // ① 存在性：path-like 的 upstream 在工作区必须有对应文件。
  for (const [node, edges] of graph) {
    for (const edge of edges) {
      if (!exists(edge)) {
        issues.push({
          code: "E_UPSTREAM_MISSING",
          message: `${node} 的前置依赖 ${edge} 在工作区中不存在（@upstream 须指向真实的前置任务/产物路径）`,
          severity: "error",
        })
      }
    }
  }
  // ② 环检测（DFS 三色）；自引用同样成环。
  const state = new Map<string, number>()
  const stack: string[] = []
  const cycles: string[][] = []
  const visit = (node: string): void => {
    if (state.get(node) === 1) {
      const from = stack.indexOf(node)
      if (from >= 0) cycles.push([...stack.slice(from), node])
      return
    }
    if (state.get(node) === 2) return
    state.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) visit(next)
    state.set(node, 2)
    stack.pop()
  }
  for (const node of graph.keys()) visit(node)
  for (const cycle of cycles) {
    issues.push({
      code: "E_UPSTREAM_CYCLE",
      message: `前置依赖出现环（调度死锁）：${cycle.join(" → ")}`,
      severity: "error",
    })
  }
  return issues
}
