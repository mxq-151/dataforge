/**
 * 全局命名注册表（设计文档 3.1E / 3.1F）。
 *
 * 文档要求 names.db 由 naming-guardian 经 name_registry 工具独占写入；本实现用
 * 机器级 procs 的 `dw-dev/registry.json` + shared/lib/io 的写锁与原子替换提供同样的单一写者语义。
 * 与文档偏差：不用 bun:sqlite（构建只外置 node:*，单测跑 Node），表结构落成 JSON 集合。
 *
 * 覆盖的判定：
 * - 表/字段格式正则（B1/B2/C 节）：N01；
 * - domain 必须已登记：N07；
 * - 同 FQN 不同义：N02；
 * - 同名（归一化后）不同义：N03；
 * - 指标编码格式与同码不同义：N04/N05。
 */
import path from "node:path"
import { nowIso, readJson, readText, updateJson } from "../../shared/lib/io"
import { procsRoot } from "../../shared/lib/procs"
import {
  CATALOG,
  CODES,
  COLUMN_MAX_LEN,
  COLUMN_RE,
  LAYER_SET,
  METRIC_CODE_RE,
  RESERVED_COLUMNS,
  TABLE_MAX_LEN,
  TABLE_PATTERNS,
  TASK_NAME_RE,
  isLayer,
  registryPath,
  tableNameOfFqn,
  type Layer,
} from "./constants"
import type { Finding } from "./schema"
import { parseYaml } from "./yaml"

export type ObjectType = "catalog" | "database" | "domain" | "table" | "column"

export interface ObjectRecord {
  fqn: string
  objectType: ObjectType
  parentFqn?: string
  shortName: string
  cnName?: string
  dataType?: string
  layer?: string
  definition: string
  owner?: string
  runId?: string
  status: "active" | "deprecated"
}

export interface MetricRecord {
  metricCode: string
  metricName: string
  domain: string
  definition: string
  grain?: string
  outputFqn?: string
  runId?: string
  status: "active" | "deprecated"
}

export interface TaskRecord {
  taskName: string
  project: string
  kind: "task" | "dqc" | "external"
  outputFqn?: string
  camelName?: string
  path?: string
  runId?: string
  status: "active" | "external" | "deprecated"
}

export interface Registry {
  version: 1
  objects: Record<string, ObjectRecord>
  metrics: Record<string, MetricRecord>
  tasks: Record<string, TaskRecord>
}

export class RegistryError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "RegistryError"
    this.code = code
  }
}

export function emptyRegistry(): Registry {
  return { version: 1, objects: {}, metrics: {}, tasks: {} }
}

export function loadRegistry(root: string): Registry {
  const registry = readJson<Registry>(registryPath(root))
  if (!registry || registry.version !== 1) return emptyRegistry()
  return {
    version: 1,
    objects: registry.objects ?? {},
    metrics: registry.metrics ?? {},
    tasks: registry.tasks ?? {},
  }
}

function mutate<T>(root: string, fn: (registry: Registry) => T): T {
  let output: T | undefined
  updateJson<Registry>(registryPath(root), (current) => {
    const registry = current && current.version === 1 ? current : emptyRegistry()
    output = fn(registry)
    return registry
  })
  return output as T
}

/** 冲突归一化（3.1F 第 6 条）：小写化、去下划线、去单复数与量词后缀。 */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/_/g, "")
    .replace(/(?:list|info)$/, "")
    .replace(/s$/, "")
    .replace(/(?:amt|cnt|qty|rate|flag|ts|dt|id|no|code|name|type|level|num|count|sum)$/, "")
}

/** 定义等价判定：只做大小写/空白/标点归一化，不做语义推断。 */
export function equivalentDefinition(a: string, b: string): boolean {
  const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, "").replace(/[，。；、,.;:：]/g, "")
  return normalize(a) === normalize(b)
}

export function formatCheckTable(tableName: string): Finding[] {
  const findings: Finding[] = []
  if (tableName.length > TABLE_MAX_LEN) {
    findings.push({
      level: "blocker",
      code: CODES.NAME_FORMAT,
      rule: "表名长度",
      msg: `表名 ${tableName} 长度 ${tableName.length} > ${TABLE_MAX_LEN}`,
    })
  }
  const layer = tableName.split("_")[0]
  if (!isLayer(layer)) {
    findings.push({
      level: "blocker",
      code: CODES.LAYER_INVALID,
      rule: "表名前缀",
      msg: `表名 ${tableName} 首段必须是分层（ods/dwd/dws/ads/dim）`,
    })
    return findings
  }
  const pattern = TABLE_PATTERNS[layer]
  if (!pattern.test(tableName)) {
    findings.push({
      level: "blocker",
      code: CODES.NAME_FORMAT,
      rule: "B1/B2 命名",
      msg:
        layer === "dws" || layer === "ads"
          ? `表名 ${tableName} 不匹配 B2：{layer}_{domain}_{process}[_{desc}]_{window}`
          : `表名 ${tableName} 不匹配 B1：{layer}_{domain}_{process}[_{desc}]_{sync}`,
    })
  }
  return findings
}

export function formatCheckColumn(columnName: string): Finding[] {
  const findings: Finding[] = []
  if (!COLUMN_RE.test(columnName)) {
    findings.push({
      level: "blocker",
      code: CODES.NAME_FORMAT,
      rule: "字段格式",
      msg: `字段 ${columnName} 必须全小写、以字母开头、仅含小写字母数字下划线`,
    })
  }
  if (columnName.length > COLUMN_MAX_LEN) {
    findings.push({
      level: "blocker",
      code: CODES.NAME_FORMAT,
      rule: "字段长度",
      msg: `字段 ${columnName} 长度 ${columnName.length} > ${COLUMN_MAX_LEN}`,
    })
  }
  if (RESERVED_COLUMNS.has(columnName)) {
    findings.push({
      level: "blocker",
      code: CODES.NAME_FORMAT,
      rule: "保留字",
      msg: `字段 ${columnName} 是 SQL 保留字`,
    })
  }
  return findings
}

/** 表第二段 domain。 */
export function domainOfTableName(tableName: string): string | null {
  const parts = tableName.split("_")
  return parts.length >= 2 ? parts[1] : null
}

export function listDomains(root: string): ObjectRecord[] {
  return Object.values(loadRegistry(root).objects).filter((item) => item.objectType === "domain" && item.status === "active")
}

export function reserveDomain(
  root: string,
  input: { domain: string; definition: string; owner?: string; runId?: string },
): ObjectRecord {
  const domain = input.domain.trim().toLowerCase()
  if (!/^[a-z][a-z0-9]*$/.test(domain)) {
    throw new RegistryError(CODES.NAME_FORMAT, `domain 必须是单段小写标识（禁止下划线/中文）：${input.domain}`)
  }
  if (!input.definition.trim()) throw new RegistryError(CODES.NAME_FORMAT, "domain 必须给出业务定义")
  const fqn = `${CATALOG}.domain.${domain}`
  return mutate(root, (registry) => {
    const existing = registry.objects[fqn]
    if (existing) {
      if (!equivalentDefinition(existing.definition, input.definition)) {
        throw new RegistryError(CODES.NAME_CONFLICT, `domain ${domain} 已登记且定义不同，禁止覆盖`)
      }
      return existing
    }
    const record: ObjectRecord = {
      fqn,
      objectType: "domain",
      shortName: domain,
      definition: input.definition.trim(),
      owner: input.owner,
      runId: input.runId,
      status: "active",
    }
    registry.objects[fqn] = record
    return record
  })
}

export type ReserveTableInput = {
  fqn: string
  definition: string
  cnName?: string
  owner?: string
  runId?: string
  /** 允许在 reserve 表时自动登记 domain（默认 false，保持“domain 显式登记”的判定）。 */
  autoDomain?: boolean
}

export function reserveTable(root: string, input: ReserveTableInput): ObjectRecord {
  const parts = input.fqn.split(".")
  if (parts.length !== 3 || parts[0] !== CATALOG) {
    throw new RegistryError(CODES.NAME_FORMAT, `表 FQN 必须是 ${CATALOG}.{layer}.{table}：${input.fqn}`)
  }
  const [, layer, tableName] = parts
  if (!isLayer(layer)) throw new RegistryError(CODES.LAYER_INVALID, `database 必须是分层：${layer}`)
  const formatFindings = formatCheckTable(tableName)
  if (formatFindings.length > 0) throw new RegistryError(formatFindings[0].code, formatFindings[0].msg)
  if (!input.definition.trim()) throw new RegistryError(CODES.NAME_FORMAT, `表 ${input.fqn} 必须给出业务定义`)

  const domain = domainOfTableName(tableName)
  if (!domain) throw new RegistryError(CODES.NAME_FORMAT, `表名缺少 domain 段：${tableName}`)
  const registry = loadRegistry(root)
  const domainFqn = `${CATALOG}.domain.${domain}`
  if (!registry.objects[domainFqn] && !input.autoDomain) {
    throw new RegistryError(
      CODES.DOMAIN_UNKNOWN,
      `domain ${domain} 未登记；G3 先 reserveDomain("${domain}") 再分配表 FQN`,
    )
  }

  return mutate(root, (state) => {
    if (!state.objects[domainFqn] && input.autoDomain) {
      state.objects[domainFqn] = {
        fqn: domainFqn,
        objectType: "domain",
        shortName: domain,
        definition: `域 ${domain}（reserve 表时自动登记）`,
        status: "active",
        runId: input.runId,
      }
    }
    const existing = state.objects[input.fqn]
    if (existing) {
      if (existing.objectType !== "table") {
        throw new RegistryError(CODES.NAME_CONFLICT, `${input.fqn} 已被登记为 ${existing.objectType}`)
      }
      if (!equivalentDefinition(existing.definition, input.definition)) {
        throw new RegistryError(
          CODES.NAME_CONFLICT,
          `表 ${input.fqn} 已登记且定义不同（同层同库表名唯一，异义禁止同名）`,
        )
      }
      return existing
    }
    const record: ObjectRecord = {
      fqn: input.fqn,
      objectType: "table",
      parentFqn: `${CATALOG}.${layer}`,
      shortName: tableName,
      cnName: input.cnName,
      layer,
      definition: input.definition.trim(),
      owner: input.owner,
      runId: input.runId,
      status: "active",
    }
    state.objects[input.fqn] = record
    return record
  })
}

export type ReserveColumnInput = {
  tableFqn: string
  column: string
  definition: string
  dataType: string
  cnName?: string
  runId?: string
}

export function reserveColumn(root: string, input: ReserveColumnInput): ObjectRecord {
  const formatFindings = formatCheckColumn(input.column)
  if (formatFindings.length > 0) throw new RegistryError(formatFindings[0].code, formatFindings[0].msg)
  const fqn = `${input.tableFqn}.${input.column}`
  return mutate(root, (registry) => {
    if (!registry.objects[input.tableFqn]) {
      throw new RegistryError(CODES.NAME_CONFLICT, `表 ${input.tableFqn} 尚未 reserve`)
    }
    const existing = registry.objects[fqn]
    if (existing) {
      if (!equivalentDefinition(existing.definition, input.definition)) {
        throw new RegistryError(CODES.NAME_CONFLICT, `字段 ${fqn} 已登记且定义不同`)
      }
      if (existing.dataType && existing.dataType !== input.dataType) {
        throw new RegistryError(CODES.NAME_CONFLICT, `字段 ${fqn} 已登记类型 ${existing.dataType}，不能改为 ${input.dataType}`)
      }
      return existing
    }

    // 同义必须同名 / 异义禁止同名（3.1C）：跨表按归一化名比较。
    const normalized = normalizeName(input.column)
    for (const other of Object.values(registry.objects)) {
      if (other.objectType !== "column") continue
      if (normalizeName(other.shortName) !== normalized) continue
      if (!equivalentDefinition(other.definition, input.definition)) {
        throw new RegistryError(
          CODES.NAME_SYNONYM,
          `字段名 ${input.column} 与 ${other.fqn} 归一化后同名但定义不同；同义必须同名、异义禁止同名`,
        )
      }
    }

    const record: ObjectRecord = {
      fqn,
      objectType: "column",
      parentFqn: input.tableFqn,
      shortName: input.column,
      cnName: input.cnName,
      dataType: input.dataType,
      layer: splitLayer(input.tableFqn),
      definition: input.definition.trim(),
      runId: input.runId,
      status: "active",
    }
    registry.objects[fqn] = record
    return record
  })
}

function splitLayer(tableFqn: string): string | undefined {
  const parts = tableFqn.split(".")
  return parts.length >= 2 ? parts[1] : undefined
}

export type ReserveMetricInput = {
  metricCode: string
  metricName: string
  domain: string
  definition: string
  grain?: string
  runId?: string
}

export function reserveMetric(root: string, input: ReserveMetricInput): MetricRecord {
  if (!METRIC_CODE_RE.test(input.metricCode)) {
    throw new RegistryError(
      CODES.METRIC_FORMAT,
      `指标编码 ${input.metricCode} 不匹配 M_{domain}_{业务对象}_{度量}_{粒度}（至少 4 段大写）`,
    )
  }
  if (!input.definition.trim()) throw new RegistryError(CODES.METRIC_FORMAT, "指标必须给出可判定口径")
  return mutate(root, (registry) => {
    const existing = registry.metrics[input.metricCode]
    if (existing) {
      if (!equivalentDefinition(existing.definition, input.definition)) {
        throw new RegistryError(CODES.METRIC_CONFLICT, `指标编码 ${input.metricCode} 已登记且口径不同（同码不同义）`)
      }
      return existing
    }
    const record: MetricRecord = {
      metricCode: input.metricCode,
      metricName: input.metricName,
      domain: input.domain,
      definition: input.definition.trim(),
      grain: input.grain,
      runId: input.runId,
      status: "active",
    }
    registry.metrics[input.metricCode] = record
    return record
  })
}

export function bindMetricOutput(root: string, metricCode: string, outputFqn: string): MetricRecord {
  return mutate(root, (registry) => {
    const record = registry.metrics[metricCode]
    if (!record) throw new RegistryError(CODES.METRIC_CONFLICT, `指标 ${metricCode} 未注册`)
    record.outputFqn = outputFqn
    return record
  })
}

export function metricRecord(root: string, metricCode: string): MetricRecord | null {
  return loadRegistry(root).metrics[metricCode] ?? null
}

export function assertMetricActive(root: string, metricCode: string): Finding[] {
  const record = metricRecord(root, metricCode)
  if (!record) {
    return [
      {
        level: "blocker",
        code: CODES.HEADER_METRIC,
        rule: "指标编码登记",
        msg: `指标编码 ${metricCode} 未在 metric_registry 登记`,
      },
    ]
  }
  if (record.status !== "active") {
    return [
      {
        level: "blocker",
        code: CODES.HEADER_METRIC,
        rule: "指标编码状态",
        msg: `指标编码 ${metricCode} 状态为 ${record.status}，必须是 active`,
      },
    ]
  }
  return []
}

export function toCamel(taskName: string): string {
  return taskName
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
}

export type RegisterTaskInput = {
  taskName: string
  project: string
  kind?: "task" | "dqc" | "external"
  outputFqn?: string
  path?: string
  runId?: string
  status?: "active" | "external" | "deprecated"
}

export function registerTask(root: string, input: RegisterTaskInput): TaskRecord {
  if (!TASK_NAME_RE.test(input.taskName)) {
    throw new RegistryError(CODES.NAME_FORMAT, `任务名必须是 snake_case：${input.taskName}`)
  }
  return mutate(root, (registry) => {
    const existing = registry.tasks[input.taskName]
    if (existing) {
      if (input.path && existing.path && input.path !== existing.path) {
        throw new RegistryError(
          CODES.NAME_CONFLICT,
          `任务名 ${input.taskName} 已登记路径 ${existing.path}，与 ${input.path} 冲突（任务名=文件名）`,
        )
      }
      return existing
    }
    const record: TaskRecord = {
      taskName: input.taskName,
      project: input.project,
      kind: input.kind ?? "task",
      outputFqn: input.outputFqn,
      camelName: toCamel(input.taskName),
      path: input.path,
      runId: input.runId,
      status: input.status ?? "active",
    }
    registry.tasks[input.taskName] = record
    return record
  })
}

export function taskRecord(root: string, taskName: string): TaskRecord | null {
  return loadRegistry(root).tasks[taskName] ?? null
}

export function listActiveTasks(root: string): TaskRecord[] {
  return Object.values(loadRegistry(root).tasks).filter((task) => task.status === "active" || task.status === "external")
}

/** external_tasks.yaml 白名单（3.1A / R12）；不存在的文件按空清单处理。 */
export type ExternalTask = { taskName: string; project: string; outputFqn?: string; schedule?: string }

export function loadExternalTasks(root: string): ExternalTask[] {
  for (const file of [path.join(procsRoot(root), "dw-dev", "external_tasks.yaml"), `${root}/standards/templates/external_tasks.yaml`]) {
    const text = readText(file)
    if (!text) continue
    try {
      const parsed = parseYaml(text) as { tasks?: Array<Record<string, unknown>> } | null
      const tasks = parsed?.tasks ?? []
      return tasks
        .map((item) => ({
          taskName: String(item.task_name ?? ""),
          project: String(item.project ?? ""),
          outputFqn: item.output_fqn ? String(item.output_fqn) : undefined,
          schedule: item.schedule ? String(item.schedule) : undefined,
        }))
        .filter((item) => item.taskName && item.project)
    } catch {
      /* 下一个候选路径 */
    }
  }
  return []
}

export function isKnownTask(root: string, project: string, taskName: string): boolean {
  const registry = loadRegistry(root)
  const record = registry.tasks[taskName]
  if (record && (record.status === "active" || record.status === "external")) return record.project === project
  return loadExternalTasks(root).some((item) => item.taskName === taskName && item.project === project)
}

/** 供工具输出：注册表摘要。 */
export function registrySummary(root: string) {
  const registry = loadRegistry(root)
  const objects = Object.values(registry.objects)
  return {
    domains: objects.filter((item) => item.objectType === "domain" && item.status === "active").map((item) => item.shortName),
    tables: objects.filter((item) => item.objectType === "table" && item.status === "active").map((item) => item.fqn),
    columns: objects.filter((item) => item.objectType === "column" && item.status === "active").length,
    metrics: Object.values(registry.metrics).filter((item) => item.status === "active").map((item) => item.metricCode),
    tasks: Object.values(registry.tasks).map((item) => `${item.project}.${item.taskName}(${item.status})`),
    updatedAt: nowIso(),
  }
}

/** 表 FQN -> layer；不合法返回 null。 */
export function layerOfFqn(fqn: string): Layer | null {
  const parts = fqn.split(".")
  if (parts.length < 3) return null
  return LAYER_SET.has(parts[1]) ? (parts[1] as Layer) : null
}

export function tableFqnOf(fqn: string): string {
  const parts = fqn.split(".")
  return parts.slice(0, 3).join(".")
}

export function tableNameFromFqn(fqn: string): string | null {
  return tableNameOfFqn(fqn)
}
