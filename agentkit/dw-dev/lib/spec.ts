/**
 * 交付契约 → 指标 SQL 草案与数仓设计说明书。
 *
 * 只生成**查询草案**：不生成 INSERT/分区/调度变量，避免把「未确认的落库方式」
 * 伪装成可执行作业。任何无法从本体确定的部分都写进 caveats，并同步到设计文档第 6 章。
 */
import { renderTable } from "../../shared/lib/table"
import { DEFAULT_DATASOURCE, DEFAULT_ENGINE, safeIdent } from "./constants"
import type { DeliveryContract, DwDeliveryObject, DwMetric } from "./contract"
import { dmPhysicalName, sqlHeader, type DdlBuild } from "./ddl"

export type MetricSpec = {
  entityId: string
  code: string
  column: string
  name: string
  kind: DwMetric["computation"]["kind"]
  target: string
  table: string
  timeField?: string
  unit?: string
  refresh?: string
  /** 可确定的查询草案；undefined 表示需人工展开（原因在 caveats）。 */
  sql?: string
  caveats: string[]
}

export type SpecBuild = {
  specs: MetricSpec[]
  warnings: string[]
  /** 未解析 / 需人工确认的指标数，供 G3 快速判断。 */
  manualCount: number
}

export function metricColumn(metric: DwMetric): string {
  return safeIdent(metric.code, "metric")
}

function objectOf(contract: DeliveryContract, metric: DwMetric): DwDeliveryObject | undefined {
  return contract.deliveryObjects.find((object) => object.metricIds.includes(metric.entityId))
}

function sourceFqn(metric: DwMetric): string | undefined {
  const first = metric.sourceFields[0]
  if (!first) return undefined
  return first.db ? `${first.db}.${first.table}` : first.table
}

function whereClause(metric: DwMetric): string[] {
  return metric.filterExpr ? [`WHERE ${metric.filterExpr}`] : []
}

function groupBy(timeField: string | undefined): string[] {
  return timeField ? [`GROUP BY ${timeField}`] : []
}

function aggSql(metric: DwMetric, caveats: string[]): string | undefined {
  const fn = metric.computation.agg
  const table = sourceFqn(metric)
  const field = metric.sourceFields[0]
  if (!fn) {
    caveats.push(`E_SPEC_NO_AGG: 指标 ${metric.code} 声明为 agg 但缺少聚合函数`)
    return undefined
  }
  if (!table || !field) {
    caveats.push(`E_SPEC_NO_SOURCE: 指标 ${metric.code} 缺少来源表/字段`)
    return undefined
  }
  const head = metric.timeField ? [`  ${metric.timeField},`] : []
  const lines = [
    ...head,
    `  ${fn}(${field.column}) AS ${metricColumn(metric)}`,
    `FROM ${table}`,
    ...whereClause(metric),
    ...groupBy(metric.timeField),
  ]
  return `${lines.join("\n")};`
}

function ratioSql(metric: DwMetric, caveats: string[]): string | undefined {
  const { numerator, denominator, joinPath, nullHandling } = metric.computation
  if (!numerator || !denominator || !joinPath) {
    caveats.push(`E_SPEC_RATIO_INCOMPLETE: 指标 ${metric.code} 缺少关联路径/分子/分母`)
    return undefined
  }
  if (!nullHandling) {
    caveats.push(`E_SPEC_RATIO_NULL: 指标 ${metric.code} 未声明空值处理，草案未包 NULLIF`)
  }
  const guarded = nullHandling ? `NULLIF(${denominator}, 0)` : denominator
  const head = metric.timeField ? [`  ${metric.timeField},`] : []
  const lines = [
    ...head,
    `  (${numerator}) * 1.0 / ${guarded} AS ${metricColumn(metric)}`,
    `FROM ${joinPath}`,
    ...whereClause(metric),
    ...groupBy(metric.timeField),
  ]
  return `${lines.join("\n")};`
}

function buildOne(contract: DeliveryContract, metric: DwMetric): MetricSpec {
  const caveats: string[] = []
  const object = objectOf(contract, metric)
  const physical = object ? dmPhysicalName(object, contract) : undefined
  let sql: string | undefined
  switch (metric.computation.kind) {
    case "agg":
      sql = aggSql(metric, caveats)
      break
    case "ratio":
      sql = ratioSql(metric, caveats)
      break
    case "derived":
      caveats.push(
        `E_SPEC_DERIVED_MANUAL: 派生指标 ${metric.code} 引用 ${metric.computation.derivedFrom.join("、") || "未知来源"}，`
        + "需先落地上游指标再按公式展开，未自动生成 SQL",
      )
      break
    case "expr":
      caveats.push(`E_SPEC_EXPR_MANUAL: 表达式指标 ${metric.code} 的公式/操作数需人工映射到物理列`)
      break
    default:
      caveats.push(`E_SPEC_UNRESOLVED: 指标 ${metric.code} 缺少可用的计算契约`)
      break
  }
  if (!object) {
    caveats.push(`E_SPEC_NO_DELIVERY: 指标 ${metric.code} 未被任何交付对象物化，无法确定目标表`)
  }
  return {
    entityId: metric.entityId,
    code: metric.code,
    column: metricColumn(metric),
    name: metric.name,
    kind: metric.computation.kind,
    target: physical ? (contract.domain.db ? `${contract.domain.db}.${physical.name}` : physical.name) : "（未物化）",
    table: physical?.name ?? "（未物化）",
    timeField: metric.timeField,
    unit: metric.unit,
    refresh: metric.refresh,
    sql,
    caveats,
  }
}

export function buildSpecs(contract: DeliveryContract): SpecBuild {
  const specs = contract.metrics.map((metric) => buildOne(contract, metric))
  const warnings = [...new Set(specs.flatMap((spec) => spec.caveats))]
  return {
    specs,
    warnings,
    manualCount: specs.filter((spec) => !spec.sql).length,
  }
}

function specSection(spec: MetricSpec): string[] {
  const lines = [
    `### ${spec.name}（${spec.code}）`,
    "",
    `- 计算类型：${spec.kind}`,
    `- 目标表：${spec.target}`,
    `- 时间字段：${spec.timeField ?? "（未声明）"}`,
    `- 单位：${spec.unit ?? "（未声明）"}`,
  ]
  if (spec.caveats.length > 0) {
    lines.push("- 待确认：", ...spec.caveats.map((item) => `  - ${item}`))
  }
  lines.push("")
  if (spec.sql) {
    lines.push("```sql", spec.sql, "```")
  } else {
    lines.push("> 未生成 SQL：原因见上方「待确认」。")
  }
  return [...lines, ""]
}

/** ETL 草案文件：单文件多段，便于一起评审；不含调度与落库语句。 */
export function renderEtlFile(contract: DeliveryContract, specs: MetricSpec[]): string {
  const targets = [...new Set(specs.map((spec) => spec.target).filter((target) => target !== "（未物化）"))]
  const header = sqlHeader({
    note: `${contract.domain.name}（${contract.domain.code}）指标查询草案；`
      + `本体快照 ${contract.snapshotId} / instanceVersion ${contract.instanceVersion ?? "未知"}；只含 SELECT，不含调度与落库`,
    engine: DEFAULT_ENGINE,
    datasource: DEFAULT_DATASOURCE,
    dependencies: contract.tables.map((table) => (table.db ? `${table.db}.${table.table}` : table.table)),
    outputs: targets,
  })
  const sections = specs.flatMap(specSection)
  return [header, "", "# 指标查询草案", "", ...sections].join("\n")
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return "—"
  const text = String(value).trim().replace(/\|/g, "/").replace(/\r?\n/g, " ")
  return text === "" ? "—" : text
}

function overview(contract: DeliveryContract): string[] {
  return [
    "## 1. 概览",
    "",
    `- 项目：${contract.projectKey}`,
    `- 主题域：${contract.domain.name}（域码 ${contract.domain.code}${contract.domain.db ? `，库 ${contract.domain.db}` : ""}）`,
    `- 数据版本：snapshot \`${contract.snapshotId}\` / instanceVersion ${cell(contract.instanceVersion)} / release ${cell(contract.releaseVersion)}`,
    `- 数据状态：${contract.datasetStatus}（完整性 ${contract.integrity}，门禁 ${contract.gating}，来源 ${contract.resolvedBy}）`,
    `- 生成时间：${contract.generatedAt}`,
    "",
  ]
}

function tableSection(ddl: DdlBuild): string[] {
  if (ddl.tables.length === 0) {
    return ["## 2. 分层与表设计", "", "本体中没有可用的来源表或交付对象，未生成 DDL。", ""]
  }
  return [
    "## 2. 分层与表设计",
    "",
    renderTable(
      ["层", "物理表", "说明", "列数", "分区"],
      ddl.tables.map((table) => [
        cell(table.kind.toUpperCase()),
        cell(table.fqn),
        cell(table.comment),
        cell(table.columns.length),
        cell(table.partitionColumns.join("、") || "无"),
      ]),
    ),
    "",
    ...(ddl.warnings.length > 0 ? ["DDL 推导与未决项：", ...ddl.warnings.map((item) => `- ${item}`), ""] : []),
  ]
}

function metricSection(specs: MetricSpec[]): string[] {
  if (specs.length === 0) {
    return ["## 3. 指标实现", "", "本体中没有指标实体，本章为空。", ""]
  }
  return [
    "## 3. 指标实现",
    "",
    renderTable(
      ["指标", "编码", "计算类型", "目标列", "时间字段", "单位", "SQL 状态"],
      specs.map((spec) => [
        cell(spec.name),
        cell(spec.code),
        cell(spec.kind),
        cell(`${spec.table}.${spec.column}`),
        cell(spec.timeField),
        cell(spec.unit),
        cell(spec.sql ? "已生成草案" : "需人工展开"),
      ]),
    ),
    "",
  ]
}

function scheduleSection(contract: DeliveryContract): string[] {
  const time = contract.timeRequirement
  const refreshes = [...new Set(contract.metrics.map((metric) => metric.refresh).filter(Boolean))]
  return [
    "## 4. 调度与时效",
    "",
    ...(time
      ? [
          `- 时效要求：${cell(time.code)}`,
          `- 截止时间：${cell(time.deadline)}`,
          `- 刷新频率：${cell(time.refresh)}`,
          `- 时延上限：${cell(time.latency)}`,
          time.description ? `- 说明：${time.description}` : "- 说明：—",
        ]
      : ["- 本体未登记时效要求（TimeRequirement）。"]),
    `- 指标刷新频率：${refreshes.length > 0 ? refreshes.join("、") : "（未声明）"}`,
    "- 调度变量与落库方式：本套件不生成，需按调度平台确认后补齐。",
    "",
  ]
}

function qualitySection(contract: DeliveryContract): string[] {
  const lines = ["## 5. 质量与验收", ""]
  if (contract.qualityRules.length === 0) {
    lines.push("本体未登记质量规则。", "")
  } else {
    lines.push(
      renderTable(
        ["规则类型", "级别", "说明", "处置动作"],
        contract.qualityRules.map((rule) => [
          cell(rule.ruleType),
          cell(rule.severity),
          cell(rule.description),
          cell(rule.remediation.action),
        ]),
      ),
      "",
    )
  }
  if (contract.acceptance.length === 0) {
    lines.push("本体未登记验收项。", "")
  } else {
    lines.push(
      renderTable(
        ["编号", "验收项", "阈值", "优先级"],
        contract.acceptance.map((item) => [cell(item.code), cell(item.name), cell(item.threshold), cell(item.priority)]),
      ),
      "",
    )
  }
  return lines
}

function riskSection(contract: DeliveryContract, specs: MetricSpec[], ddl: DdlBuild): string[] {
  const risks: string[] = []
  for (const gap of contract.gaps) risks.push(`${gap.blocking ? "【阻断】" : ""}${gap.code}: ${gap.question}`)
  for (const question of contract.questions) {
    risks.push(`${question.blocking ? "【阻断】" : ""}${question.code ?? "Q"}: ${question.question}`)
  }
  for (const warning of ddl.warnings) risks.push(warning)
  for (const spec of specs) for (const caveat of spec.caveats) risks.push(caveat)
  const deduped = [...new Set(risks)]
  return [
    "## 6. 风险与待确认",
    "",
    ...(deduped.length > 0 ? deduped.map((item) => `- ${item}`) : ["- 无。"]),
    "",
  ]
}

/** 6 章数仓设计说明书（纯函数）。 */
export function renderDesignDoc(
  contract: DeliveryContract,
  input: { specs: MetricSpec[]; ddl: DdlBuild },
): string {
  return [
    `# ${contract.domain.name} 数仓设计`,
    "",
    ...overview(contract),
    ...tableSection(input.ddl),
    ...metricSection(input.specs),
    ...scheduleSection(contract),
    ...qualitySection(contract),
    ...riskSection(contract, input.specs, input.ddl),
  ].join("\n")
}
