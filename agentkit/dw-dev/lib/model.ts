/**
 * G2：由绑定确定性推导分层、表、列、任务与血缘。
 *
 * 结构字段全部由规则生成；LLM 只能在 contract 冻结前补 narrative/comment，
 * 不能手写表名或列名（dw-check 会反向解析并阻断漂移）。
 */
import { DW_ERROR, blocker, warning, type DwIssue } from "./errors"
import type { AlignContext } from "./align"
import type {
  CleaningBinding,
  ColumnMapping,
  ContractGap,
  ContractModel,
  DeliveryObject,
  DwContract,
  FreshnessBinding,
  LineageBinding,
  MetricBinding,
  QualityBinding,
  TargetColumn,
  TargetTable,
  DwTask,
} from "./types"

export type ModelOptions = {
  domain: string
  targetEngine?: "spark" | "pyspark" | "starrocks" | "hive" | "mysql" | string
  targetDatabase?: string
  namespace?: string
  timezone?: string
  defaultPartition?: string
}

export type ModelResult = { model: ContractModel; issues: DwIssue[] }

const slug = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "x"

function refName(assetId: string): string {
  const parts = assetId.split("/")
  return slug(parts[parts.length - 1] ?? assetId)
}

function tableName(assetId: string): string {
  const parts = assetId.split("/")
  return parts[parts.length - 1] ?? slug(assetId)
}

function metricColumnName(binding: MetricBinding): string {
  const code = slug(refName(binding.assetId).replace(/^metric_/, ""))
  if (/_cnt$|count/.test(code)) return code.endsWith("_cnt") ? code : `${code}_cnt`
  if (/_rate$|rate|ratio/.test(code)) return code.endsWith("_rate") ? code : `${code}_rate`
  if (binding.unit === "元" || /amt|amount|gmv|revenue|sales/.test(code)) return code.endsWith("_amt") ? code : `${code}_amt`
  return code
}

function metricColumnType(binding: MetricBinding): string {
  const code = metricColumnName(binding)
  if (/_cnt$/.test(code)) return "BIGINT"
  if (/_rate$/.test(code)) return "DOUBLE"
  return "DECIMAL(20,2)"
}

function dedupe<T>(values: T[]): T[] {
  return [...new Set(values)]
}

export function buildModel(contract: DwContract, context: AlignContext, options: ModelOptions): ModelResult {
  const issues: DwIssue[] = []
  const domainSlug = slug(options.domain)
  const db = options.targetDatabase ?? contract.scope.targetDatabase ?? `dw_${domainSlug}`
  const engine = options.targetEngine ?? contract.scope.targetEngine ?? "spark"
  const namespace = options.namespace ?? `${domainSlug}_dw`
  const partition = options.defaultPartition ?? contract.scope.defaultPartition ?? "dt"
  const timezone = options.timezone ?? contract.scope.timezone ?? "Asia/Shanghai"

  const targetTables: TargetTable[] = []
  const columnMappings: ColumnMapping[] = []
  const tasks: DwTask[] = []
  const lineage: LineageBinding[] = []
  const gaps: ContractGap[] = [...contract.gaps]

  const sourceTables = dedupe(contract.sourceBindings.flatMap((binding) => binding.sourceTables))
  const sourceRefs = new Map<string, string[]>()
  for (const binding of contract.sourceBindings) {
    for (const table of binding.sourceTables) {
      sourceRefs.set(table, [...(sourceRefs.get(table) ?? []), binding.reqRef])
    }
  }

  const tableBySource = new Map<string, TargetTable>()
  const tableByMetricGrain = new Map<string, TargetTable>()
  const tableByCleaning = new Map<string, TargetTable>()
  const tableByQuality = new Map<string, TargetTable>()

  // ODS：源表原样落地
  for (const sourceId of sourceTables) {
    const contextTable = (context.tables ?? []).find((table) => table.assetId === sourceId)
    const sourceDb = contextTable?.db ?? (sourceId.split("/").length >= 2 ? sourceId.split("/").at(-2) : "")
    const name = `ods_${sourceDb ? `${slug(sourceDb)}_` : ""}${tableName(sourceId)}`
    const columns: TargetColumn[] = (contextTable?.fields ?? []).map((field, index) => ({
      name: field.column,
      type: field.type ?? "STRING",
      nullable: true,
      comment: field.column,
      sourceField: field.assetId ?? `${sourceId}/${field.column}`,
      technical: false,
      ordinal: index + 1,
    }))
    if (!columns.some((column) => column.name === partition)) {
      columns.unshift({ name: partition, type: "STRING", nullable: false, comment: "分区日期", technical: false, ordinal: 0 })
    }
    const table: TargetTable = {
      tableId: `table:${db}/${name}`,
      name,
      layer: "ods",
      grain: "row",
      primaryKey: columns.filter((column) => column.name !== partition).slice(0, 1).map((column) => column.name),
      partition: { field: partition, type: "STRING", granularity: "day" },
      columns,
      lifecycle: { ttlDays: 365, archivePolicy: "cold" },
      reqRefs: dedupe(sourceRefs.get(sourceId) ?? []),
      status: "existing",
      sourceTable: sourceId,
      comment: `${tableName(sourceId)} ODS 落地`,
    }
    if (!table.reqRefs.length) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `ODS ${name} 没有需求条目引用`, table.tableId))
    }
    targetTables.push(table)
    tableBySource.set(sourceId, table)
    const reqRef = table.reqRefs[0] ?? "M-1"
    for (const column of columns) {
      columnMappings.push({
        targetTable: table.tableId,
        targetColumn: column.name,
        source: { table: sourceId, field: column.name, assetId: column.sourceField ?? null },
        expr: column.name === partition ? partition : column.name,
        reqRef,
      })
    }
  }

  // DWD：清洗物化落地
  for (const binding of contract.cleaningBindings) {
    const sourceId = binding.target.table || contract.sourceBindings.find((item) => item.reqRef === binding.reqRef)?.sourceTables[0] || ""
    if (!sourceId) {
      issues.push(blocker(DW_ERROR.SOURCE_FIELD_MISSING, `清洗 ${binding.reqRef} 无法定位源表`, binding.reqRef))
      continue
    }
    const ot = tableBySource.get(sourceId)
    const name = `dwd_${domainSlug}_${tableName(sourceId)}`
    let table = tableByCleaning.get(name)
    if (!table) {
      const columns: TargetColumn[] = (ot?.columns ?? [{ name: partition, type: "STRING", nullable: false }]).map((column, index) => ({
        ...column,
        ordinal: index + 1,
      }))
      columns.push({ name: "etl_time", type: "TIMESTAMP", nullable: false, comment: "ETL 时间", technical: true, ordinal: columns.length + 1 })
      table = {
        tableId: `table:${db}/${name}`,
        name,
        layer: "dwd",
        grain: "row",
        primaryKey: columns.filter((column) => !column.technical && column.name !== partition).slice(0, 1).map((column) => column.name),
        partition: { field: partition, type: "STRING", granularity: "day" },
        columns,
        lifecycle: { ttlDays: 365, archivePolicy: "cold" },
        reqRefs: [],
        status: "proposed",
        sourceTable: sourceId,
        comment: `${tableName(sourceId)} 明细清洗`,
      }
      targetTables.push(table)
      tableByCleaning.set(name, table)
    }
    table.reqRefs = dedupe([...table.reqRefs, binding.reqRef])
    binding.execution.materialized = true
    if (!columnMappings.some((mapping) => mapping.targetTable === table.tableId)) {
      for (const column of table.columns.filter((item) => !item.technical)) {
        columnMappings.push({
          targetTable: table.tableId,
          targetColumn: column.name,
          source: { table: ot?.tableId ?? sourceId, field: column.name, assetId: column.sourceField ?? null },
          expr: column.name,
          reqRef: binding.reqRef,
        })
      }
    }
  }

  // DWS：按指标粒度汇聚
  const metricsByGrain = new Map<string, MetricBinding[]>()
  for (const binding of contract.metricBindings) {
    const grain = binding.grain || "day"
    metricsByGrain.set(grain, [...(metricsByGrain.get(grain) ?? []), binding])
  }
  for (const [grain, bindings] of metricsByGrain) {
    const grainSuffix = grain === "day" ? "d" : grain === "hour" ? "h" : slug(grain)
    const name = `dws_${domainSlug}_${grainSuffix}`
    const columns: TargetColumn[] = [
      { name: partition, type: "STRING", nullable: false, comment: "统计日期", ordinal: 1 },
      ...bindings.map((binding, index) => ({
        name: metricColumnName(binding),
        type: metricColumnType(binding),
        nullable: true,
        comment: binding.reqRef,
        technical: false,
        ordinal: index + 2,
      })),
      { name: "etl_time", type: "TIMESTAMP", nullable: false, comment: "ETL 时间", technical: true, ordinal: bindings.length + 2 },
    ]
    const table: TargetTable = {
      tableId: `table:${db}/${name}`,
      name,
      layer: "dws",
      grain,
      primaryKey: [partition],
      partition: { field: partition, type: "STRING", granularity: grain === "hour" ? "hour" : "day" },
      columns,
      lifecycle: { ttlDays: 730, archivePolicy: "cold" },
      reqRefs: dedupe(bindings.map((binding) => binding.reqRef)),
      status: "proposed",
      comment: `${options.domain} ${grain} 指标汇总`,
    }
    targetTables.push(table)
    tableByMetricGrain.set(grain, table)
    for (const binding of bindings) {
      binding.target = { table: table.tableId, column: metricColumnName(binding) }
      const source = contract.sourceBindings.find((item) => item.reqRef === binding.reqRef)
      columnMappings.push({
        targetTable: table.tableId,
        targetColumn: metricColumnName(binding),
        source: { table: source?.sourceTables[0] ?? null, field: source?.fields[0] ?? null, assetId: null },
        expr: binding.formula,
        reqRef: binding.reqRef,
        nullHandling: binding.nullHandling,
      })
    }
    columnMappings.push({
      targetTable: table.tableId,
      targetColumn: partition,
      source: { table: contract.sourceBindings.find((item) => item.kind === "metric")?.sourceTables[0] ?? null, field: partition, assetId: null },
      expr: partition,
      reqRef: bindings[0].reqRef,
    })
  }

  // ADS：交付对象
  for (const object of contract.deliveryObjects) {
    const metricBindings = object.metrics
      .map((ref) => contract.metricBindings.find((binding) => binding.reqRef === ref))
      .filter((binding): binding is MetricBinding => Boolean(binding))
    const nameSlug = slug(object.name)
    const fallbackSlug = slug(object.assetId.split("/").pop() ?? object.reqRef)
    const name = `ads_${domainSlug}_${nameSlug === "x" ? fallbackSlug : nameSlug}`
    const columns: TargetColumn[] = [
      { name: partition, type: "STRING", nullable: false, comment: "统计日期", ordinal: 1 },
      ...metricBindings.map((binding, index) => ({
        name: metricColumnName(binding),
        type: metricColumnType(binding),
        nullable: true,
        comment: binding.reqRef,
        technical: false,
        ordinal: index + 2,
      })),
      { name: "etl_time", type: "TIMESTAMP", nullable: false, comment: "ETL 时间", technical: true, ordinal: metricBindings.length + 2 },
    ]
    const table: TargetTable = {
      tableId: `table:${db}/${name}`,
      name,
      layer: "ads",
      grain: "day",
      primaryKey: [partition],
      partition: { field: partition, type: "STRING", granularity: "day" },
      columns,
      lifecycle: { ttlDays: 365, archivePolicy: "cold" },
      reqRefs: dedupe([object.reqRef, ...object.metrics]),
      status: "proposed",
      comment: object.name,
    }
    targetTables.push(table)
    object.deliveredTable = table.tableId
    for (const binding of metricBindings) {
      const dws = binding.target.table
      columnMappings.push({
        targetTable: table.tableId,
        targetColumn: metricColumnName(binding),
        source: { table: dws, field: metricColumnName(binding), assetId: null },
        expr: metricColumnName(binding),
        reqRef: binding.reqRef,
      })
    }
    columnMappings.push({
      targetTable: table.tableId,
      targetColumn: partition,
      source: { table: metricBindings[0]?.target.table ?? null, field: partition, assetId: null },
      expr: partition,
      reqRef: object.reqRef,
    })
  }

  // DQC：质量规则结果
  for (const binding of contract.qualityBindings) {
    const name = `dqc_${domainSlug}_${slug(binding.ruleId)}`
    const columns: TargetColumn[] = [
      { name: partition, type: "STRING", nullable: false, comment: "统计日期", ordinal: 1 },
      { name: "rule_code", type: "STRING", nullable: false, comment: "规则编号", ordinal: 2 },
      { name: "passed", type: "BOOLEAN", nullable: true, comment: "是否通过", ordinal: 3 },
      { name: "checked_at", type: "TIMESTAMP", nullable: false, comment: "检查时间", technical: true, ordinal: 4 },
    ]
    const table: TargetTable = {
      tableId: `table:${db}/${name}`,
      name,
      layer: "dqc",
      grain: "day",
      primaryKey: [partition, "rule_code"],
      partition: { field: partition, type: "STRING", granularity: "day" },
      columns,
      lifecycle: { ttlDays: 180, archivePolicy: "delete" },
      reqRefs: [binding.reqRef],
      status: "proposed",
      comment: `质量规则 ${binding.ruleId} 执行结果`,
    }
    targetTables.push(table)
    tableByQuality.set(binding.ruleId, table)
    columnMappings.push({
      targetTable: table.tableId,
      targetColumn: "rule_code",
      source: {},
      expr: `'${binding.ruleId}'`,
      reqRef: binding.reqRef,
    })
    columnMappings.push({
      targetTable: table.tableId,
      targetColumn: "passed",
      source: {},
      expr: "TRUE",
      reqRef: binding.reqRef,
    })
  }

  // 任务：每个 proposed 表一个写入任务
  const taskByTable = new Map<string, DwTask>()
  let taskSeq = 0
  for (const table of targetTables) {
    if (table.status !== "proposed") continue
    taskSeq += 1
    const jobName = `${table.name}_daily`
    const reads = upstreamOf(table, tableBySource, tableByMetricGrain, tableByCleaning, tableByQuality, contract)
    const task: DwTask = {
      taskId: `T-${taskSeq}`,
      assetId: `task:${namespace}/${jobName}`,
      jobName,
      namespace,
      taskType: engine === "pyspark" ? "PYSPARK" : "SPARK_SQL",
      reads,
      writes: [table.tableId],
      dependsOn: [],
      schedule: { cron: table.layer === "dqc" ? "0 4 * * *" : "0 2 * * *", timezone, window: "T+1" },
      codePath: `dw/${options.domain}/code/${jobName}.${engine === "pyspark" ? "py" : "sql"}`,
      reqRefs: table.reqRefs,
    }
    tasks.push(task)
    taskByTable.set(table.tableId, task)
  }
  for (const task of tasks) {
    task.dependsOn = dedupe(
      task.reads
        .map((read) => taskByTable.get(read)?.taskId)
        .filter((value): value is string => Boolean(value)),
    )
  }

  let lineageSeq = 0
  for (const task of tasks) {
    const target = contract.targetTables.find((table) => table.tableId === task.writes[0])
    for (const read of task.reads) {
      lineageSeq += 1
      lineage.push({
        id: `L-${lineageSeq}`,
        upstream: read,
        downstream: task.writes[0],
        lineageType: target?.layer === "dws" || target?.layer === "ads" ? "aggregation" : "sql_derive",
        lineageSource: "auto_parsed",
        lineageConfidence: "high",
        producedBy: task.assetId,
        reqRefs: dedupe([...(target?.reqRefs ?? []), ...(tableBySource.get(read)?.reqRefs ?? [])]),
      })
    }
  }

  // 回填实现绑定
  for (const object of contract.deliveryObjects) {
    const task = taskByTable.get(object.deliveredTable)
    object.task = task?.taskId ?? null
    if (!task) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `交付对象 ${object.reqRef} 没有任务`, object.reqRef))
  }
  for (const binding of contract.cleaningBindings) {
    const table = tableByCleaning.get(`dwd_${domainSlug}_${tableName(binding.target.table)}`)
    binding.execution.task = table ? (taskByTable.get(table.tableId)?.taskId ?? null) : null
    binding.execution.outputTable = table?.tableId ?? null
  }
  for (const binding of contract.qualityBindings) {
    const table = tableByQuality.get(binding.ruleId)
    const task = table ? taskByTable.get(table.tableId) : null
    binding.implementation.task = task?.taskId ?? null
    binding.implementation.sqlRef = task?.codePath ?? null
    // 规则登记到被检查指标所在任务的 @规则 头
    const metricTable = binding.targets
      .map((target) => contract.metricBindings.find((metric) => metric.assetId === target || metric.reqRef === target))
      .find(Boolean)?.target.table
    const guarded = metricTable ? taskByTable.get(metricTable) : null
    if (guarded) guarded.dqc = dedupe([...(guarded.dqc ?? []), binding.ruleId])
  }
  for (const binding of contract.freshnessBindings) {
    binding.dependsOnTasks = dedupe(
      binding.dependsOnTasks.map((dependency) => {
        const task = tasks.find((item) => item.assetId === dependency || item.taskId === dependency)
        return task?.taskId ?? dependency
      }),
    )
  }

  // 技术列映射
  for (const table of targetTables) {
    const timeColumn = table.columns.find((column) => column.name === "etl_time" || column.name === "checked_at")
    if (timeColumn && !columnMappings.some((mapping) => mapping.targetTable === table.tableId && mapping.targetColumn === timeColumn.name)) {
      columnMappings.push({
        targetTable: table.tableId,
        targetColumn: timeColumn.name,
        source: {},
        expr: "CURRENT_TIMESTAMP()",
        reqRef: table.reqRefs[0] ?? "A-1",
        technical: true,
      })
    }
  }

  if (!tasks.length) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, "模型没有生成任何任务"))
  for (const table of targetTables.filter((item) => item.status === "proposed")) {
    if (!table.reqRefs.length) issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `表 ${table.name} 没有 reqRefs`, table.tableId))
    if (!taskByTable.has(table.tableId)) {
      issues.push(blocker(DW_ERROR.CONTRACT_ORPHAN, `表 ${table.name} 没有写入任务`, table.tableId))
    }
  }
  if (gaps.length) issues.push(...gaps.map((gap) => warning(gap.code, gap.message, gap.ref)))

  return {
    model: {
      sourceBindings: contract.sourceBindings,
      targetTables,
      columnMappings: dedupeMappings(columnMappings),
      metricBindings: contract.metricBindings,
      cleaningBindings: contract.cleaningBindings,
      qualityBindings: contract.qualityBindings,
      freshnessBindings: contract.freshnessBindings,
      joins: contract.joins,
      tasks,
      lineage,
      deliveryObjects: contract.deliveryObjects,
      gaps,
    },
    issues,
  }
}

function dedupeMappings(mappings: ColumnMapping[]): ColumnMapping[] {
  const seen = new Set<string>()
  return mappings.filter((mapping) => {
    const key = `${mapping.targetTable}/${mapping.targetColumn}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function upstreamOf(
  table: TargetTable,
  bySource: Map<string, TargetTable>,
  byGrain: Map<string, TargetTable>,
  byCleaning: Map<string, TargetTable>,
  byQuality: Map<string, TargetTable>,
  contract: DwContract,
): string[] {
  if (table.layer === "dwd") {
    const sourceId = table.sourceTable ?? ""
    const ods = bySource.get(sourceId)
    return ods ? [ods.tableId] : []
  }
  if (table.layer === "dws") {
    const refs = table.reqRefs
    const sources = contract.metricBindings
      .filter((binding) => refs.includes(binding.reqRef))
      .map((binding) => contract.sourceBindings.find((item) => item.reqRef === binding.reqRef)?.sourceTables[0] ?? "")
      .filter(Boolean)
    const preferred = sources
      .map((source) =>
        [...byCleaning.values()].find((candidate) => candidate.sourceTable === source)?.tableId ??
        bySource.get(source)?.tableId,
      )
      .filter((value): value is string => Boolean(value))
    return dedupe(preferred)
  }
  if (table.layer === "ads") {
    const refs = table.reqRefs
    const dws = contract.metricBindings
      .filter((binding) => refs.includes(binding.reqRef) && binding.target.table)
      .map((binding) => binding.target.table)
    return dedupe(dws)
  }
  if (table.layer === "dqc") {
    const binding = contract.qualityBindings.find((item) => item.reqRef === table.reqRefs[0])
    const metricTable = binding?.targets
      .map((target) => contract.metricBindings.find((metric) => metric.assetId === target || metric.reqRef === target))
      .find(Boolean)?.target.table
    return [metricTable ?? [...byGrain.values()][0]?.tableId].filter((value): value is string => Boolean(value))
  }
  return []
}
