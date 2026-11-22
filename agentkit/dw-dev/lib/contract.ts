/**
 * 契约校验与期望产物推导（设计文档 5.1 / 4.5.6 / 3.4）。
 *
 * 这里只做确定性判定：结构、FQN、period 后缀、分区、审计列、produced_by、
 * quality_rules、指标 output 绑定唯一、metrics 三方一致。语义是否合理交给
 * dw-modeler / code-reviewer。
 */
import fs from "node:fs"
import {
  AUDIT_COLUMN_TYPES,
  AUDIT_COLUMNS,
  CATALOG,
  CATALOG_LAYER_ENGINE,
  CODE_DIR,
  CODES,
  DDL_ENGINES,
  DDL_DIR,
  LAYERS,
  QUALITY_RULE_TYPES,
  SCHEDULING_DIR,
  contractPath,
  isLayer,
  periodOfTable,
  splitFqn,
  type Layer,
} from "./constants"
import {
  ContractSchema,
  MetricsFileSchema,
  ReqSpecSchema,
  type Contract,
  type ContractTable,
  type Finding,
  type MetricsFile,
  type ReqSpec,
} from "./schema"
import { formatCheckColumn, formatCheckTable, loadRegistry } from "./registry"
import { parseYaml } from "./yaml"

export class ContractError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "ContractError"
    this.code = code
  }
}

export function readContractFile(file: string): { contract: Contract | null; findings: Finding[] } {
  if (!fs.existsSync(file)) {
    return { contract: null, findings: [{ level: "blocker", code: CODES.CONTRACT_SCHEMA, rule: "契约文件", msg: `契约不存在：${file}` }] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    return {
      contract: null,
      findings: [{ level: "blocker", code: CODES.CONTRACT_SCHEMA, rule: "契约 JSON", msg: `无法解析契约 JSON：${(error as Error).message}` }],
    }
  }
  const parsed = ContractSchema.safeParse(raw)
  if (!parsed.success) {
    const findings: Finding[] = parsed.error.issues.map((issue) => ({
      level: "blocker",
      code: CODES.CONTRACT_SCHEMA,
      rule: `契约字段 ${issue.path.join(".") || "(root)"}`,
      msg: issue.message,
    }))
    return { contract: null, findings }
  }
  return { contract: parsed.data, findings: [] }
}

export function loadContract(root: string, runId: string): { contract: Contract | null; findings: Finding[] } {
  return readContractFile(contractPath(root, runId))
}

export function readMetricsFile(file: string): { metrics: MetricsFile | null; findings: Finding[] } {
  if (!fs.existsSync(file)) {
    return { metrics: null, findings: [] }
  }
  try {
    const parsed = MetricsFileSchema.safeParse(parseYaml(fs.readFileSync(file, "utf8")))
    if (!parsed.success) {
      return {
        metrics: null,
        findings: parsed.error.issues.map((issue) => ({
          level: "blocker",
          code: CODES.CONTRACT_SCHEMA,
          rule: `metrics.yaml ${issue.path.join(".")}`,
          msg: issue.message,
        })),
      }
    }
    return { metrics: parsed.data, findings: [] }
  } catch (error) {
    return {
      metrics: null,
      findings: [{ level: "blocker", code: CODES.CONTRACT_SCHEMA, rule: "metrics.yaml", msg: (error as Error).message }],
    }
  }
}

export function readReqSpec(file: string): { reqSpec: ReqSpec | null; findings: Finding[] } {
  if (!fs.existsSync(file)) return { reqSpec: null, findings: [] }
  try {
    const parsed = ReqSpecSchema.safeParse(parseYaml(fs.readFileSync(file, "utf8")))
    if (!parsed.success) {
      return {
        reqSpec: null,
        findings: parsed.error.issues.map((issue) => ({
          level: "blocker",
          code: CODES.CONTRACT_SCHEMA,
          rule: `req_spec.yaml ${issue.path.join(".")}`,
          msg: issue.message,
        })),
      }
    }
    return { reqSpec: parsed.data, findings: [] }
  } catch (error) {
    return {
      reqSpec: null,
      findings: [{ level: "blocker", code: CODES.CONTRACT_SCHEMA, rule: "req_spec.yaml", msg: (error as Error).message }],
    }
  }
}

export function normalizeType(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/^integer$/, "int")
    .replace(/^long$/, "bigint")
    .replace(/^double$/, "double")
}

export function columnNames(table: ContractTable): string[] {
  return table.columns.map((column) => column.fqn.split(".").pop() as string)
}

export function tableByFqn(contract: Contract, fqn: string): ContractTable | null {
  return contract.tables.find((table) => table.fqn === fqn) ?? null
}

export function isHourly(period: string): boolean {
  return ["hf", "hi", "1h"].includes(period)
}

/** G3 契约结构 + 规范校验。 */
export function validateContract(
  contract: Contract,
  options: { metrics?: MetricsFile | null; registryRoot?: string; requireRegistry?: boolean } = {},
): Finding[] {
  const findings: Finding[] = []
  const registry = options.registryRoot ? loadRegistry(options.registryRoot) : null
  const seen = new Set<string>()

  if (contract.run_id.trim() === "") {
    findings.push({ level: "blocker", code: CODES.CONTRACT_SCHEMA, rule: "run_id", msg: "契约必须带 run_id" })
  }

  for (const table of contract.tables) {
    const parts = splitFqn(table.fqn)
    if (!parts || parts.column) {
      findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "FQN 格式", msg: `表 FQN 不合法：${table.fqn}` })
      continue
    }
    if (parts.catalog !== CATALOG) {
      findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "catalog", msg: `catalog 必须是 ${CATALOG}：${table.fqn}` })
    }
    if (seen.has(table.fqn)) {
      findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "表唯一", msg: `契约内表 FQN 重复：${table.fqn}` })
    }
    seen.add(table.fqn)
    if (!isLayer(parts.database)) {
      findings.push({ level: "blocker", code: CODES.LAYER_INVALID, rule: "database", msg: `${table.fqn} 的 database 必须是分层` })
      continue
    }
    if (table.layer !== parts.database) {
      findings.push({
        level: "blocker",
        code: CODES.LAYER_INVALID,
        rule: "layer 一致",
        msg: `${table.fqn} 的 layer 字段 ${table.layer} 与 FQN database ${parts.database} 不一致`,
      })
    }
    findings.push(...formatCheckTable(parts.table))
    if (parts.table.split("_")[1] !== table.domain) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_TABLE,
        rule: "domain 一致",
        msg: `${table.fqn} 的第二段 ${parts.table.split("_")[1] ?? "(无)"} 与契约 domain ${table.domain} 不一致`,
      })
    }

    const suffix = periodOfTable(parts.table)
    if (!suffix || suffix !== table.period) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_PERIOD,
        rule: "period 后缀",
        msg: `${table.fqn} 表名后缀 ${suffix ?? "(无)"} 与契约 period ${table.period} 不一致`,
      })
    }

    if (registry) {
      const domainKey = `${CATALOG}.domain.${table.domain}`
      if (!registry.objects[domainKey]) {
        findings.push({
          level: "blocker",
          code: CODES.DOMAIN_UNKNOWN,
          rule: "domain 登记",
          msg: `${table.fqn} 的 domain ${table.domain} 未在注册表登记`,
        })
      }
      if (!registry.objects[table.fqn]) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_TABLE,
          rule: "FQN reserve",
          msg: `${table.fqn} 未在注册表 reserve（G3 必须先分配 FQN）`,
        })
      }
    }

    // 列
    const names = columnNames(table)
    const nameSet = new Set(names)
    for (const column of table.columns) {
      const col = splitFqn(column.fqn)
      if (!col || !col.column) {
        findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "字段 FQN", msg: `字段 FQN 不合法：${column.fqn}` })
        continue
      }
      if (`${col.catalog}.${col.database}.${col.table}` !== table.fqn) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_TABLE,
          rule: "字段前缀",
          msg: `字段 ${column.fqn} 不属于表 ${table.fqn}`,
        })
      }
      findings.push(...formatCheckColumn(col.column))
      if (!column.type || column.type.trim() === "") {
        findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "字段类型", msg: `${column.fqn} 缺少类型` })
      }
      if (registry && !registry.objects[column.fqn]) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_TABLE,
          rule: "字段 reserve",
          msg: `${column.fqn} 未在注册表 reserve`,
        })
      }
    }
    const uniqueNames = new Set(names)
    if (uniqueNames.size !== names.length) {
      findings.push({ level: "blocker", code: CODES.CONTRACT_TABLE, rule: "字段唯一", msg: `${table.fqn} 存在重名字段` })
    }

    // 分区
    const partitionColumns = table.columns.filter((column) => column.partition).map((column) => column.fqn.split(".").pop() as string)
    const specColumns = table.partition_spec.columns
    if (partitionColumns.length !== specColumns.length || specColumns.some((name) => !partitionColumns.includes(name))) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_PARTITION,
        rule: "partition_spec",
        msg: `${table.fqn} 的 partition_spec ${specColumns.join(",")} 与列 partition 标记 ${partitionColumns.join(",") || "(空)"} 不一致`,
      })
    }
    for (const name of specColumns) {
      if (!nameSet.has(name)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_PARTITION,
          rule: "分区列存在",
          msg: `${table.fqn} 的分区列 ${name} 不在 columns 中`,
        })
      }
    }
    const expectedPartition = isHourly(table.period) ? ["dt", "hour"] : ["dt"]
    if (specColumns.join(",") !== expectedPartition.join(",")) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_PARTITION,
        rule: "分区规范",
        msg: `${table.fqn}（period=${table.period}）分区列必须是 ${expectedPartition.join(",")}，实际 ${specColumns.join(",")}`,
      })
    }

    // grain
    for (const key of table.grain) {
      if (!nameSet.has(key)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_TABLE,
          rule: "grain 列",
          msg: `${table.fqn} 的 grain 列 ${key} 不在 columns 中`,
        })
      }
    }

    // 审计列
    if (!table.external) {
      for (const audit of AUDIT_COLUMNS) {
        const column = table.columns.find((item) => item.fqn === `${table.fqn}.${audit}`)
        if (!column) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_AUDIT,
            rule: "审计列",
            msg: `${table.fqn} 缺少审计列 ${audit}`,
          })
          continue
        }
        if (normalizeType(column.type) !== AUDIT_COLUMN_TYPES[audit]) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_AUDIT,
            rule: "审计列类型",
            msg: `${table.fqn}.${audit} 类型必须是 ${AUDIT_COLUMN_TYPES[audit]}，实际 ${column.type}`,
          })
        }
      }
      if (table.audit_columns.length > 0) {
        const declared = [...table.audit_columns].sort().join(",")
        if (declared !== [...AUDIT_COLUMNS].sort().join(",")) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_AUDIT,
            rule: "audit_columns",
            msg: `${table.fqn} 的 audit_columns 必须恰为 etl_time,etl_source`,
          })
        }
      }

      // 质量规则
      const types = table.quality_rules.map((rule) => rule.rule_type)
      for (const required of ["pk_unique", "row_count_fluctuation"] as const) {
        if (!types.includes(required)) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_QUALITY,
            rule: "DQC 必填规则",
            msg: `${table.fqn} 缺少 quality_rules.${required}`,
          })
        }
      }
      for (const rule of table.quality_rules) {
        if (!QUALITY_RULE_TYPES.includes(rule.rule_type)) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_QUALITY,
            rule: "DQC 规则类型",
            msg: `${table.fqn} 存在未知规则 ${rule.rule_type}`,
          })
        }
      }
      const pkRule = table.quality_rules.find((rule) => rule.rule_type === "pk_unique")
      const pkKeys = (pkRule?.params as { keys?: unknown } | undefined)?.keys
      if (pkRule && (!Array.isArray(pkKeys) || pkKeys.length === 0)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_QUALITY,
          rule: "pk_unique 参数",
          msg: `${table.fqn} 的 pk_unique 必须声明 params.keys`,
        })
      }

      // produced_by
      if (!table.produced_by) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_PRODUCER,
          rule: "produced_by",
          msg: `${table.fqn} 是非 external 表，必须声明 produced_by`,
        })
      } else {
        const [project, task] = table.produced_by.split(".")
        if (!project || !task) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_PRODUCER,
            rule: "produced_by 格式",
            msg: `${table.fqn} 的 produced_by 必须是 {project}.{task}`,
          })
        } else if (task !== parts.table) {
          findings.push({
            level: "blocker",
            code: CODES.CONTRACT_PRODUCER,
            rule: "任务名一致",
            msg: `${table.fqn} 的 produced_by 任务名 ${task} 必须等于表名 ${parts.table}`,
          })
        }
      }
    } else {
      if (!table.sync_task) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_PRODUCER,
          rule: "external 同步任务",
          msg: `${table.fqn} 是 external 表，必须声明 sync_task（external_tasks.yaml 白名单）`,
        })
      }
      if (table.produced_by) {
        findings.push({
          level: "warning",
          code: CODES.CONTRACT_PRODUCER,
          rule: "external produced_by",
          msg: `${table.fqn} 是 external 表，produced_by 应留空`,
        })
      }
    }

    // sources
    for (const source of table.sources) {
      if (source === table.fqn) {
        findings.push({ level: "blocker", code: CODES.CONTRACT_SOURCE, rule: "sources", msg: `${table.fqn} 不能依赖自己` })
      }
      if (!splitFqn(source)) {
        findings.push({ level: "blocker", code: CODES.CONTRACT_SOURCE, rule: "sources FQN", msg: `${table.fqn} 的 source ${source} 不是 FQN` })
      }
    }
  }

  // 表间 sources 引用：契约内存在或注册表存在；否则只告警（可能是外部表）
  const fqns = new Set(contract.tables.map((table) => table.fqn))
  for (const table of contract.tables) {
    for (const source of table.sources) {
      if (fqns.has(source)) continue
      if (registry && registry.objects[source]) continue
      if (registry) {
        findings.push({
          level: "warning",
          code: CODES.CONTRACT_SOURCE,
          rule: "sources 存在性",
          msg: `${table.fqn} 的 source ${source} 既不在契约也不在注册表；需 metadata 校验或 external_tasks 登记`,
        })
      }
    }
  }

  findings.push(...validateMetricBindings(contract, options.metrics ?? null))
  return findings
}

/** R9：每个指标恰好一个 output 绑定；契约与 metrics.yaml 三方一致。 */
export function validateMetricBindings(contract: Contract, metrics: MetricsFile | null): Finding[] {
  const findings: Finding[] = []
  const declared = contract.metrics ?? []
  const codes = new Set<string>()

  for (const metric of declared) {
    if (codes.has(metric.metric_code)) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_BINDING,
        rule: "指标唯一",
        msg: `契约内指标编码重复：${metric.metric_code}`,
      })
    }
    codes.add(metric.metric_code)
    const table = tableByFqn(contract, metric.output_table)
    if (!table) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_BINDING,
        rule: "output_table",
        msg: `指标 ${metric.metric_code} 的 output_table ${metric.output_table} 不在契约中`,
      })
      continue
    }
    if (table.external) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_BINDING,
        rule: "external 绑定",
        msg: `指标 ${metric.metric_code} 不能绑定到 external 表 ${table.fqn}（external 免 produced_by/DQC，只能作为来源）`,
      })
    }
    const outputNames = new Set(columnNames(table))
    for (const column of metric.output_columns) {
      const name = column.split(".").pop() as string
      if (!outputNames.has(name)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_BINDING,
          rule: "output_columns",
          msg: `指标 ${metric.metric_code} 的输出列 ${column} 不在 ${table.fqn}`,
        })
      }
    }
  }

  // 全契约范围内，每个指标恰好一个 binding=output 的列
  for (const code of codes) {
    const outputs: string[] = []
    for (const table of contract.tables) {
      for (const column of table.columns) {
        if (column.metric_codes?.includes(code) && (column.binding ?? "process") === "output") {
          outputs.push(column.fqn)
        }
      }
    }
    if (outputs.length !== 1) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_BINDING,
        rule: "output 绑定唯一",
        msg: `指标 ${code} 的 binding=output 列数应为 1，实际 ${outputs.length}${outputs.length ? `（${outputs.join(",")}）` : ""}`,
      })
    }
    const declaredMetric = declared.find((item) => item.metric_code === code)
    if (declaredMetric && outputs.length === 1) {
      const outputName = outputs[0].split(".").pop() as string
      const listed = declaredMetric.output_columns.some((column) => column.split(".").pop() === outputName)
      if (!listed) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_BINDING,
          rule: "output_columns 对齐",
          msg: `指标 ${code} 的 binding=output 列 ${outputs[0]} 未列入 output_columns`,
        })
      }
    }
  }

  if (metrics) {
    const metricCodes = new Set(metrics.metrics.map((item) => item.metric_code))
    for (const metric of metrics.metrics) {
      const declaredMetric = declared.find((item) => item.metric_code === metric.metric_code)
      if (!declaredMetric) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "metrics 对齐",
          msg: `metrics.yaml 的指标 ${metric.metric_code} 未出现在契约 metrics 中`,
        })
        continue
      }
      if (!metric.output_table) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "output 回填",
          msg: `metrics.yaml 的指标 ${metric.metric_code} 未回填 output_table（G3 未完成）`,
        })
        continue
      }
      if (metric.output_table !== declaredMetric.output_table) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "output_table 一致",
          msg: `指标 ${metric.metric_code} 的 output_table（${metric.output_table}）与契约（${declaredMetric.output_table}）不一致`,
        })
      }
      const outputTable = tableByFqn(contract, declaredMetric.output_table)
      if (outputTable && metric.domain !== outputTable.domain) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "domain 一致",
          msg: `指标 ${metric.metric_code} 的 domain=${metric.domain} 与产出表域 ${outputTable.domain} 不一致`,
        })
      }
      const left = [...metric.output_columns].map((column) => column.split(".").pop()).sort().join(",")
      const right = [...declaredMetric.output_columns].map((column) => column.split(".").pop()).sort().join(",")
      if (left !== right) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "output_columns 一致",
          msg: `指标 ${metric.metric_code} 的 output_columns 与契约不一致`,
        })
      }
      // B6：过滤条件与应用场景必须进契约，不能静默丢弃。
      const expectedFilter = metric.filter ?? ""
      const declaredFilter = declaredMetric.filter ?? ""
      if (expectedFilter && !declaredFilter) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "filter 对齐",
          msg: `指标 ${metric.metric_code} 有过滤条件，但契约 metrics 未记录 filter`,
        })
      } else if (expectedFilter && declaredFilter && expectedFilter !== declaredFilter) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "filter 一致",
          msg: `指标 ${metric.metric_code} 的 filter 与契约不一致`,
        })
      }
      if (metric.scenario && !declaredMetric.scenario) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "scenario 对齐",
          msg: `指标 ${metric.metric_code} 有应用场景，但契约 metrics 未记录 scenario`,
        })
      } else if (metric.scenario && declaredMetric.scenario && metric.scenario !== declaredMetric.scenario) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "scenario 一致",
          msg: `指标 ${metric.metric_code} 的 scenario 与契约不一致`,
        })
      }
    }
    for (const code of codes) {
      if (!metricCodes.has(code)) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "metrics 覆盖",
          msg: `契约指标 ${code} 未在 metrics.yaml 中定义`,
        })
      }
    }
  }

  return findings
}

/** G2：指标规范校验（编码格式由注册表负责，这里校验口径与绑定前置条件）。 */
export function validateMetricsSpec(metrics: MetricsFile): Finding[] {
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const metric of metrics.metrics) {
    if (seen.has(metric.metric_code)) {
      findings.push({
        level: "blocker",
        code: CODES.METRIC_CONFLICT,
        rule: "指标唯一",
        msg: `metrics.yaml 内指标编码重复：${metric.metric_code}`,
      })
    }
    seen.add(metric.metric_code)
    if (!metric.caliber || metric.caliber.trim().length < 4) {
      findings.push({
        level: "blocker",
        code: CODES.METRIC_FORMAT,
        rule: "口径",
        msg: `指标 ${metric.metric_code} 缺少可判定口径`,
      })
    }
    if (/按业务需要|视情况|待定|TODO/i.test(metric.caliber)) {
      findings.push({
        level: "blocker",
        code: CODES.METRIC_FORMAT,
        rule: "口径可判定",
        msg: `指标 ${metric.metric_code} 的口径含模糊表述：${metric.caliber}`,
      })
    }
    if (!metric.formula || metric.formula.trim() === "") {
      findings.push({
        level: "blocker",
        code: CODES.METRIC_FORMAT,
        rule: "formula",
        msg: `指标 ${metric.metric_code} 缺少 formula`,
      })
    }
    if (metric.output_columns.length > 0 || metric.output_table) {
      if (!metric.output_table || metric.output_columns.length === 0) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "output 绑定",
          msg: `指标 ${metric.metric_code} 的 output_table/output_columns 必须同时回填`,
        })
      }
    }
  }
  return findings
}

export function tableShortName(table: ContractTable): string {
  return table.fqn.split(".")[2]
}

export function stackOf(table: ContractTable): "sql" | "pyspark" | "spark-jvm" | "flink-jvm" {
  if (table.stack) return table.stack
  if (table.physical_engine === "flink") return "flink-jvm"
  return "sql"
}

const STACK_EXT: Record<string, string> = { sql: "sql", pyspark: "py", "spark-jvm": "scala", "flink-jvm": "scala" }

export function codePathOf(table: ContractTable): string {
  if (table.code_path) return table.code_path
  const stack = stackOf(table)
  return `${CODE_DIR}/${stack}/${table.layer}/${table.domain}/${tableShortName(table)}.${STACK_EXT[stack]}`
}

export function dqcPathOf(table: ContractTable): string {
  // DQC 统一用 SQL 任务：校验逻辑与实现语言无关，放 code/sql/{layer}/{domain}/。
  return `${CODE_DIR}/sql/${table.layer}/${table.domain}/${tableShortName(table)}_dqc.sql`
}

export function schedulePathOf(taskName: string): string {
  return `${SCHEDULING_DIR}/${taskName}.yaml`
}

export function ddlEngineDir(table: ContractTable, engine: string): string {
  if (engine === "flink") return isHourly(table.period) ? "realtime" : "batch"
  return table.layer
}

export function ddlPathOf(table: ContractTable, engine: string): string {
  return `${DDL_DIR}/${engine}/${ddlEngineDir(table, engine)}/${table.layer}.${tableShortName(table)}.sql`
}

/** 目标引擎 = physical_engine + replicas，去重后按固定顺序。 */
export function targetEngines(table: ContractTable): string[] {
  const engines = [table.physical_engine, ...table.replicas].filter((engine) => DDL_ENGINES.includes(engine as never))
  return [...new Set(engines)]
}

export type ExpectedArtifact = { path: string; kind: string }

/** 4.5.6：G4 期望产物 = 非 external 表×代码 + 每表×目标引擎 DDL + DQC + scheduling。 */
export function expectedArtifacts(contract: Contract): ExpectedArtifact[] {
  const items: ExpectedArtifact[] = []
  for (const table of contract.tables) {
    for (const engine of targetEngines(table)) items.push({ path: ddlPathOf(table, engine), kind: "ddl" })
    if (table.external) continue
    items.push({ path: codePathOf(table), kind: "code" })
    items.push({ path: dqcPathOf(table), kind: "dqc" })
    items.push({ path: schedulePathOf(tableShortName(table)), kind: "scheduling" })
    items.push({ path: schedulePathOf(`${tableShortName(table)}_dqc`), kind: "scheduling" })
  }
  const dedup = new Map<string, string>()
  for (const item of items) dedup.set(item.path, item.kind)
  return [...dedup.entries()].map(([path, kind]) => ({ path, kind }))
}

/** 物理引擎 -> 代码头 @数据源。 */
export function datasourceOfTable(table: ContractTable): string {
  const mapping = CATALOG_LAYER_ENGINE[table.layer]
  return mapping?.datasource ?? "dw_hive"
}

/** 由契约回填 req_spec 的 FQN（只替换名称，不改语义）。 */
export function backfillReqSpec(reqSpec: ReqSpec, contract: Contract): { spec: ReqSpec; findings: Finding[] } {
  const findings: Finding[] = []
  const tableFqns = new Map(contract.tables.map((table) => [tableShortName(table), table.fqn]))
  const columnFqns = new Map<string, string>()
  for (const table of contract.tables) {
    for (const column of table.columns) {
      const name = column.fqn.split(".").pop() as string
      columnFqns.set(name, column.fqn)
    }
  }
  for (const table of contract.tables) {
    for (const column of table.columns) {
      const name = column.fqn.split(".").pop() as string
      tableFqns.set(name, column.fqn)
    }
  }
  const spec = structuredClone(reqSpec)
  for (const requirement of spec.requirements) {
    for (const item of [...requirement.business_objects, ...requirement.metrics, ...requirement.dimensions]) {
      const fqn = tableFqns.get(item.short_name)
      if (!fqn) {
        findings.push({
          level: "blocker",
          code: CODES.CONTRACT_THREE_WAY,
          rule: "req_spec 回填",
          msg: `需求 ${requirement.id} 的短名 ${item.short_name} 在契约中找不到对应 FQN`,
        })
      } else {
        item.fqn = fqn
      }
    }
  }
  return { spec, findings }
}

/**
 * 由契约回填 metrics.yaml：G2 只登记短名，G3 用契约的 output 绑定机械回填。
 * 返回新对象，调用方负责原子写盘。
 */
export function backfillMetrics(metrics: MetricsFile, contract: Contract): { metrics: MetricsFile; findings: Finding[] } {
  const findings: Finding[] = []
  const declared = new Map((contract.metrics ?? []).map((item) => [item.metric_code, item]))
  const output = structuredClone(metrics)
  for (const metric of output.metrics) {
    const binding = declared.get(metric.metric_code)
    if (!binding) {
      findings.push({
        level: "blocker",
        code: CODES.CONTRACT_THREE_WAY,
        rule: "metrics 回填",
        msg: `指标 ${metric.metric_code} 未在契约 metrics 中登记 output 绑定`,
      })
      continue
    }
    metric.output_table = binding.output_table
    metric.output_columns = [...binding.output_columns]
    const table = tableByFqn(contract, binding.output_table)
    if (table && metric.source_tables.length === 0) {
      metric.source_tables = [...table.sources]
    }
  }
  return { metrics: output, findings }
}

/** 供工具显示：契约摘要。 */
export function contractSummary(contract: Contract) {
  return {
    runId: contract.run_id,
    tableCount: contract.tables.length,
    tableFqns: contract.tables.map((table) => table.fqn),
    externalTables: contract.tables.filter((table) => table.external).map((table) => table.fqn),
    metrics: (contract.metrics ?? []).map((metric) => metric.metric_code),
    layers: LAYERS.filter((layer) => contract.tables.some((table) => table.layer === layer)),
  }
}

export function metricByCode(contract: Contract, code: string): { metric: (NonNullable<Contract["metrics"]>[number]) | null } {
  return { metric: (contract.metrics ?? []).find((item) => item.metric_code === code) ?? null }
}

/** 契约表 -> 目标引擎的 (engine, layerDir) 组合，供 ddl 生成/校验复用。 */
export function engineTargets(table: ContractTable): Array<{ engine: string; dir: Layer | "realtime" | "batch" }> {
  return targetEngines(table).map((engine) => ({ engine, dir: ddlEngineDir(table, engine) as Layer | "realtime" | "batch" }))
}
