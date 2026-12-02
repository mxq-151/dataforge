/**
 * dw-contract.json 的唯一实现：canonical hash、覆盖度、引用闭合与冻结。
 *
 * 纪律：contract 是唯一事实源。DDL / 代码 / 文档都从它生成，
 * 任何结构修改必须先改 contract（或走 dw-reopen），不允许反向手改产物。
 */
import crypto from "node:crypto"
import { LAYERS, CONTRACT_SCHEMA_VERSION, KIT_VERSION, type Layer } from "./constants"
import { DW_ERROR, blocker, hasBlockers, warning, type DwIssue } from "./errors"
import { collectSpecItems, requiredBindingItems } from "./spec"
import type {
  ContractModel,
  CoverageSummary,
  DwContract,
  RequirementSpec,
  ValidateResult,
} from "./types"

/** 键顺序无关的 JSON 序列化，作为所有哈希的唯一输入。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`
  }
  if (typeof value === "number" && !Number.isFinite(value)) return "null"
  return JSON.stringify(value ?? null)
}

export function sha256(text: string): string {
  return `sha256:${crypto.createHash("sha256").update(text, "utf8").digest("hex")}`
}

export function hashValue(value: unknown): string {
  return sha256(canonicalJson(value))
}

/** contractHash 不含 trace.contractHash 自身。 */
export function computeContractHash(contract: DwContract): string {
  const clone = JSON.parse(JSON.stringify(contract)) as DwContract
  if (clone.trace) delete clone.trace.contractHash
  return hashValue(clone)
}

export function verifyContractHash(contract: DwContract): boolean {
  return Boolean(contract.trace?.contractHash) && computeContractHash(contract) === contract.trace.contractHash
}

export function freezeContract(contract: DwContract): DwContract {
  const next = JSON.parse(JSON.stringify(contract)) as DwContract
  next.status = "frozen"
  next.trace = { ...next.trace, generator: `dw-dev@${KIT_VERSION}` }
  next.trace.contractHash = computeContractHash(next)
  return next
}

export function emptyContract(input: {
  contractId: string
  source: DwContract["source"]
  scope: Partial<DwContract["scope"]>
}): DwContract {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    contractId: input.contractId,
    contractVersion: 1,
    status: "draft",
    source: input.source,
    scope: {
      businessName: input.scope.businessName ?? "未命名业务域",
      domainCodes: input.scope.domainCodes ?? [],
      layers: input.scope.layers ?? [...LAYERS],
      targetEngine: input.scope.targetEngine ?? "spark",
      targetDatabase: input.scope.targetDatabase ?? "dw",
      defaultPartition: input.scope.defaultPartition ?? "dt",
      timezone: input.scope.timezone ?? "Asia/Shanghai",
    },
    sourceBindings: [],
    targetTables: [],
    columnMappings: [],
    metricBindings: [],
    cleaningBindings: [],
    qualityBindings: [],
    freshnessBindings: [],
    joins: [],
    tasks: [],
    lineage: [],
    deliveryObjects: [],
    writebackPlan: [],
    gaps: [],
    trace: { generatedAt: new Date().toISOString(), generator: `dw-dev@${KIT_VERSION}` },
  }
}

/** 用 model 区块覆盖 contract 的可变部分（保持 source/scope/版本）。 */
export function applyModel(contract: DwContract, model: ContractModel): DwContract {
  return { ...contract, ...model }
}

function tableIds(contract: DwContract): Set<string> {
  return new Set(contract.targetTables.map((table) => table.tableId))
}

function knownTables(contract: DwContract): Set<string> {
  const known = tableIds(contract)
  for (const binding of contract.sourceBindings) for (const table of binding.sourceTables) known.add(table)
  return known
}

/** 物理表名：目标表取 `{targetDatabase}.{name}`；源表取 assetId 末两段。 */
export function physicalTable(contract: DwContract, tableId: string): string {
  const target = contract.targetTables.find((table) => table.tableId === tableId)
  if (target) return `${contract.scope.targetDatabase}.${target.name}`
  const parts = tableId.split("/")
  if (parts.length >= 2) return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  return tableId
}

export function tableIdFor(contract: DwContract, physical: string): string | null {
  const normalized = physical.trim().toLowerCase()
  for (const table of contract.targetTables) {
    if (`${contract.scope.targetDatabase}.${table.name}`.toLowerCase() === normalized) return table.tableId
    if (table.name.toLowerCase() === normalized) return table.tableId
  }
  return null
}

export function coverageOf(spec: RequirementSpec, contract: DwContract): CoverageSummary {
  const required = requiredBindingItems(spec)
  let bound = 0
  for (const item of required) {
    if (
      (item.kind === "metric" && contract.metricBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "cleaning" && contract.cleaningBindings.some((binding) => binding.reqRef === item.ref && binding.ruleId === item.ref)) ||
      (item.kind === "quality" && contract.qualityBindings.some((binding) => binding.reqRef === item.ref && binding.ruleId === item.ref)) ||
      (item.kind === "freshness" && contract.freshnessBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "delivery" && contract.deliveryObjects.some((object) => object.reqRef === item.ref)) ||
      (item.kind === "acceptance" && contract.sourceBindings.some((binding) => binding.reqRef === item.ref && binding.kind === "acceptance"))
    ) {
      bound += 1
    }
  }
  return {
    reqItems: required.length,
    bound,
    metricBindings: contract.metricBindings.length,
    cleaningBindings: contract.cleaningBindings.length,
    qualityBindings: contract.qualityBindings.length,
    freshnessBindings: contract.freshnessBindings.length,
    deliveryObjects: contract.deliveryObjects.length,
    targetTables: contract.targetTables.length,
    tasks: contract.tasks.length,
    lineageEdges: contract.lineage.length,
  }
}

function duplicateIds(ids: string[]): string[] {
  const seen = new Set<string>()
  const dup = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) dup.add(id)
    else seen.add(id)
  }
  return [...dup]
}

/**
 * schema / 覆盖度 / 引用闭合 / ruleId 校验。
 * spec 提供条目清单；contract 缺任何一条即 blocker（E_CONTRACT_COVERAGE_GAP）。
 */
export function validateContract(contract: DwContract, spec: RequirementSpec): ValidateResult {
  const issues: DwIssue[] = []
  const coverage = coverageOf(spec, contract)

  // schema
  if (contract.schemaVersion !== CONTRACT_SCHEMA_VERSION) {
    issues.push(blocker("E_CONTRACT_SCHEMA", `schemaVersion 必须为 ${CONTRACT_SCHEMA_VERSION}`))
  }
  if (!contract.contractId || !contract.source?.specId || !contract.source?.handoffId) {
    issues.push(blocker("E_CONTRACT_SCHEMA", "contractId/source.handoffId/source.specId 缺失"))
  }
  if (!contract.scope?.targetDatabase) issues.push(blocker("E_CONTRACT_SCHEMA", "scope.targetDatabase 缺失"))
  if (!contract.targetTables.length) issues.push(blocker("E_CONTRACT_SCHEMA", "targetTables 为空"))

  for (const dup of duplicateIds(contract.targetTables.map((table) => table.tableId))) {
    issues.push(blocker("E_CONTRACT_SCHEMA", `targetTables 存在重复 tableId：${dup}`, dup))
  }
  for (const dup of duplicateIds(contract.tasks.map((task) => task.taskId))) {
    issues.push(blocker("E_CONTRACT_SCHEMA", `tasks 存在重复 taskId：${dup}`, dup))
  }
  for (const dup of duplicateIds(contract.lineage.map((edge) => edge.id))) {
    issues.push(blocker("E_CONTRACT_SCHEMA", `lineage 存在重复 id：${dup}`, dup))
  }

  // 覆盖度：M/C/Q/F/D/A
  for (const item of requiredBindingItems(spec)) {
    const hit =
      (item.kind === "metric" && contract.metricBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "cleaning" && contract.cleaningBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "quality" && contract.qualityBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "freshness" && contract.freshnessBindings.some((binding) => binding.reqRef === item.ref)) ||
      (item.kind === "delivery" && contract.deliveryObjects.some((object) => object.reqRef === item.ref)) ||
      (item.kind === "acceptance" && contract.sourceBindings.some((binding) => binding.reqRef === item.ref))
    if (!hit) {
      issues.push(blocker(DW_ERROR.CONTRACT_COVERAGE_GAP, `需求条目 ${item.ref}（${item.kind}）没有绑定`, item.ref))
    }
  }

  // ruleId：清洗/质检必须逐条绑定声明编号
  const ruleIdChecks: Array<[string, string | undefined, string]> = [
    ...contract.cleaningBindings.map((binding) => [binding.reqRef, binding.ruleId, "cleaning"] as [string, string | undefined, string]),
    ...contract.qualityBindings.map((binding) => [binding.reqRef, binding.ruleId, "quality"] as [string, string | undefined, string]),
  ]
  for (const [reqRef, ruleId, kind] of ruleIdChecks) {
    if (!ruleId) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `${kind} 绑定 ${reqRef} 缺少 ruleId`, reqRef))
      continue
    }
    if (ruleId !== reqRef) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `${kind} 绑定 ${reqRef} 的 ruleId=${ruleId} 与声明不一致`, reqRef))
    }
    if (!/^[CQ]-\d+$/.test(ruleId)) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `${kind} 的 ruleId 必须是 C-n / Q-n：${ruleId}`, reqRef))
    }
  }
  for (const item of collectSpecItems(spec)) {
    if (item.kind === "cleaning" && !contract.cleaningBindings.some((binding) => binding.ruleId === item.ref)) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `清洗声明 ${item.ref} 未被任何实现绑定`, item.ref))
    }
    if (item.kind === "quality" && !contract.qualityBindings.some((binding) => binding.ruleId === item.ref)) {
      issues.push(blocker(DW_ERROR.RULEID_UNBOUND, `质检声明 ${item.ref} 未被任何实现绑定`, item.ref))
    }
  }

  // 引用闭合
  const known = knownTables(contract)
  const targets = tableIds(contract)
  const columnsOf = new Map(contract.targetTables.map((table) => [table.tableId, new Set(table.columns.map((column) => column.name))]))
  const taskIds = new Set(contract.tasks.map((task) => task.taskId))
  const taskAssetIds = new Set(contract.tasks.map((task) => task.assetId))

  for (const table of contract.targetTables) {
    if (!LAYERS.includes(table.layer as Layer)) {
      issues.push(blocker("E_CONTRACT_SCHEMA", `表 ${table.name} 的 layer 非法：${table.layer}`, table.tableId))
    }
    if (!table.name.startsWith(`${table.layer}_`)) {
      issues.push(warning("E_NAMING", `表 ${table.name} 未按 ${table.layer}_ 前缀命名`, table.tableId))
    }
    if (!table.reqRefs.length) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `表 ${table.name} 没有 reqRefs`, table.tableId))
    }
    const referenced =
      contract.columnMappings.some((mapping) => mapping.targetTable === table.tableId) ||
      contract.tasks.some((task) => task.writes.includes(table.tableId) || task.reads.includes(table.tableId)) ||
      contract.lineage.some((edge) => edge.upstream === table.tableId || edge.downstream === table.tableId) ||
      contract.deliveryObjects.some((object) => object.deliveredTable === table.tableId) ||
      contract.metricBindings.some((binding) => binding.target.table === table.tableId) ||
      contract.joins.some((join) => join.left === table.tableId || join.right === table.tableId)
    if (!referenced) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `表 ${table.name} 未被任何绑定/任务/血缘引用`, table.tableId))
    }
  }

  for (const mapping of contract.columnMappings) {
    if (!targets.has(mapping.targetTable)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `columnMapping 指向未知表：${mapping.targetTable}`, mapping.targetTable))
      continue
    }
    if (!columnsOf.get(mapping.targetTable)?.has(mapping.targetColumn)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `columnMapping 指向未知列：${mapping.targetTable}/${mapping.targetColumn}`, mapping.targetColumn))
    }
  }

  for (const binding of contract.metricBindings) {
    if (!targets.has(binding.target.table)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `指标 ${binding.reqRef} 指向未知表：${binding.target.table}`, binding.reqRef))
    } else if (!columnsOf.get(binding.target.table)?.has(binding.target.column)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `指标 ${binding.reqRef} 指向未知列：${binding.target.column}`, binding.reqRef))
    }
    if (!binding.formula) issues.push(blocker(DW_ERROR.CONTRACT_COVERAGE_GAP, `指标 ${binding.reqRef} 缺少公式`, binding.reqRef))
  }

  for (const join of contract.joins) {
    if (join.status !== "RESOLVED" && join.status !== "UNRESOLVED") {
      issues.push(blocker("E_CONTRACT_SCHEMA", `join ${join.id} status 非法：${join.status}`, join.id))
    }
    for (const side of [join.left, join.right]) {
      if (!known.has(side)) {
        issues.push(blocker(DW_ERROR.JOIN_UNRESOLVED, `join ${join.id} 引用未知表：${side}`, join.id))
      }
    }
  }

  for (const task of contract.tasks) {
    if (!task.reads.length || !task.writes.length) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `任务 ${task.taskId} 缺 reads/writes`, task.taskId))
    }
    if (task.reads.length > 1) {
      // 跨表任务必须有 RESOLVED join 覆盖其源表，否则禁止生成跨表代码
      const target = contract.targetTables.find((table) => table.tableId === task.writes[0])
      const refs = new Set(target?.reqRefs ?? [])
      const sources = contract.sourceBindings
        .filter((binding) => refs.has(binding.reqRef))
        .flatMap((binding) => binding.sourceTables)
      const covered = contract.joins.some(
        (join) => join.status === "RESOLVED" && sources.includes(join.left) && sources.includes(join.right),
      )
      if (!covered) {
        issues.push(blocker(DW_ERROR.JOIN_UNRESOLVED, `任务 ${task.taskId} 跨表读取但缺少 RESOLVED join`, task.taskId))
      }
    }
    for (const write of task.writes) {
      if (!targets.has(write)) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `任务 ${task.taskId} 写入未知表：${write}`, task.taskId))
    }
    for (const read of task.reads) {
      if (!known.has(read)) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `任务 ${task.taskId} 读取未知表：${read}`, task.taskId))
    }
    for (const dependency of task.dependsOn) {
      if (!taskIds.has(dependency)) {
        issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `任务 ${task.taskId} 依赖未知任务：${dependency}`, task.taskId))
      }
    }
    if (!task.codePath) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `任务 ${task.taskId} 缺 codePath`, task.taskId))
  }

  for (const edge of contract.lineage) {
    if (!known.has(edge.upstream) || !known.has(edge.downstream)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `血缘 ${edge.id} 引用未知表`, edge.id))
    }
    if (!taskAssetIds.has(edge.producedBy)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `血缘 ${edge.id} 的 producedBy 不是本契约任务：${edge.producedBy}`, edge.id))
    }
  }

  for (const object of contract.deliveryObjects) {
    if (object.deliveredTable && !targets.has(object.deliveredTable)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `交付对象 ${object.reqRef} 的承载表未知：${object.deliveredTable}`, object.reqRef))
    }
    if (object.task && !taskIds.has(object.task)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `交付对象 ${object.reqRef} 的任务未知：${object.task}`, object.reqRef))
    }
  }

  for (const binding of contract.freshnessBindings) {
    for (const dependency of binding.dependsOnTasks) {
      if (!taskIds.has(dependency) && !taskAssetIds.has(dependency)) {
        issues.push(warning(DW_ERROR.FRESHNESS_INFEASIBLE, `时效 ${binding.reqRef} 依赖未知任务：${dependency}`, binding.reqRef))
      }
    }
  }

  return { issues, coverage }
}

export function contractBlockers(issues: DwIssue[]): DwIssue[] {
  return issues.filter((issue) => issue.severity === "blocker")
}

export function mustBeFrozen(contract: DwContract): DwIssue | null {
  if (contract.status !== "frozen") {
    return blocker(DW_ERROR.CONTRACT_FROZEN_EDIT, `contract 状态为 ${contract.status}，必须先 dw-contract freeze`)
  }
  if (!verifyContractHash(contract)) {
    return blocker(DW_ERROR.CONTRACT_FROZEN_EDIT, "contractHash 校验失败：contract 被修改后未重新冻结")
  }
  return null
}

export { hasBlockers }
