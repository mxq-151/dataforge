/** 代码模板库（02 §6）：模板键 × 引擎 × 语言；骨架由确定性渲染器生成，LLM 只填实现。
 * 模板键 = {作业类型}-{引擎}-[{语言}]；产物协议遵循双源提取与 StorageBinding 方案：
 * ETL SQL 使用 -- @publish / -- @entity / -- @note 头与 -- @cleaning / -- @metric-binding 锚点，
 * 质检 SQL 落 sql/{engine}/quality/<name>.sql 并使用 -- @publish / -- @quality 锚点。
 */
import type { Engine, Layer } from "../../sdk/workspace"

export interface CleaningSkeletonInput {
  entityId: string
  ruleCode?: string
  name?: string
  action?: string
  cleaningVersion?: string
  executionOrder?: number
  sourceTable?: string
  target?: { level?: string; fields?: string[] }
  params?: Record<string, unknown>
  remark?: string
}

export interface QualityRuleSkeletonInput {
  entityId: string
  ruleCode?: string
  ruleType?: string
  column?: string
  sourceTable?: string
  metricRef?: string
  params?: Record<string, unknown>
}

export interface SkeletonInput {
  templateId: string
  baseline: number
  /** 目标表（layer_domain_table 约定）。 */
  targetTable: string
  /** 目标表真实数据库名（design.tableMappings.database；缺省取 targetTable）。 */
  database?: string
  /** 目标表层码（design.tableMappings.layer；缺省按表名前缀推导）。 */
  layer?: string
  metric?: {
    entityId: string
    /** 指标编码（设计文档 2.2 / Metric assetId 末段）。 */
    code?: string
    computation?: { kind?: string; fn?: string; fromField?: string[]; formula?: string; nullHandling?: string }
    sourceTable?: string
    unit?: string
    /** 设计文档 2.2 逻辑契约（LLM 翻译实现的权威口径）。 */
    logicalExpression?: string
    filterPredicate?: string
  }
  cleaning?: CleaningSkeletonInput[]
  qualityRules?: QualityRuleSkeletonInput[]
  /** 调度代码头 @备注；缺省按目标表/层/用途生成。 */
  remark?: string
  /** 调度代码头 @数据源（调度系统已注册名称）；缺省写「无」。 */
  datasource?: string
  /** 调度代码头 @依赖（上游完整任务名）；空数组写「无」。 */
  dependencies?: string[]
  /** 调度代码头 @程序参数（如 ["--dt ${dt}"]）；缺省 ["--dt ${dt}"]。 */
  programArgs?: string[]
}

export interface Skeleton {
  file: string
  content: string
  templateId: string
}

const LAYER_BY_PREFIX: Record<string, Layer> = { ods: "ods", dwd: "dwd", dws: "dws", ads: "ads", dim: "dim" }

function parseTable(tableId: string): { layer: Layer; domain: string } {
  const bare = tableId.includes(".") ? tableId.slice(tableId.lastIndexOf(".") + 1) : tableId
  const [layer, domain] = bare.split("_")
  return { layer: LAYER_BY_PREFIX[layer ?? ""] ?? "dwd", domain: domain ?? "app" }
}

function safeTableName(tableId: string): string {
  const bare = tableId.includes(".") ? tableId.slice(tableId.lastIndexOf(".") + 1) : tableId
  return bare.replace(/[^A-Za-z0-9_.-]/g, "_")
}

function purposeOf(templateId: string): string {
  if (templateId.includes("dws-agg")) return "agg"
  if (templateId.startsWith("sync-ods")) return "sync"
  return "etl"
}

/** 目标表名 → JVM 入口类名：去库前缀与层前缀，转大驼峰，追加 Job。 */
export function jvmEntryClassName(tableId: string): string {
  const bare = tableId.includes(".") ? tableId.slice(tableId.lastIndexOf(".") + 1) : tableId
  const body = bare.replace(/^(ods|dwd|dws|dim|ads)_/i, "")
  return body.split("_").filter(Boolean).map(capitalize).join("") + "Job"
}

/** 引擎 × 语言 → 注释前缀与落位文件。 */
function resolveFile(templateId: string, engine: Engine, tableId: string, layerOverride?: Layer): string {
  const parsed = parseTable(tableId)
  const layer = layerOverride ?? parsed.layer
  const domain = parsed.domain
  const purpose = purposeOf(templateId)
  const entryClass = jvmEntryClassName(tableId)
  if (templateId.includes("spark-java")) return `spark-app/src/main/java/com/dataforge/${layer}/${domain}/job/${entryClass}.java`
  if (templateId.includes("spark-scala")) return `spark-app/src/main/scala/com/dataforge/${layer}/${domain}/job/${entryClass}.scala`
  if (templateId.includes("spark-python")) return `spark-app/src/main/python/com/dataforge/${layer}/${domain}_${purpose}.py`
  if (templateId.includes("flink-python")) return `flink-app/src/main/python/com/dataforge/${layer}/${domain}_${purpose}.py`
  if (templateId.includes("flink-java")) return `flink-app/src/main/java/com/dataforge/${layer}/${domain}/job/${entryClass}.java`
  if (templateId.includes("flink-scala")) return `flink-app/src/main/scala/com/dataforge/${layer}/${domain}/job/${entryClass}.scala`
  // 质检 SQL 统一下沉 sql/{engine}/quality/*.sql，不再落 sql/{engine}/dqc/...
  if (templateId.startsWith("dq-job")) return `sql/${engine}/quality/${safeTableName(tableId)}.sql`
  // 一个目标表对应一个独立作业文件；不能只按“层_域_用途”命名，
  // 否则同一订单域的 detail/review/delivery 会错误复用同一个 SQL 文件。
  const safeTable = safeTableName(tableId)
  if (safeTable.startsWith(`${layer}_`)) return `sql/${engine}/${layer}/${safeTable}.sql`
  return `sql/${engine}/${layer}/${layer}_${domain}_${purpose}.sql`
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export interface SchedulingHeaderInput {
  remark: string
  engine: string
  dependencies?: string[]
  programArgs?: string[]
  datasource?: string
}

function headerValue(value: string | undefined): string {
  const cleaned = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\*\//g, "* /").trim()
  return cleaned || "无"
}

/** 渲染 v2 调度代码头：5 字段固定顺序、无 @数仓；SQL/JVM 用块注释，Python 用 # 行注释。 */
export function renderSchedulingHeader(input: SchedulingHeaderInput, language: "sql" | "java" | "scala" | "python"): string[] {
  const deps = (input.dependencies ?? []).map((item) => item.trim()).filter(Boolean)
  const args = (input.programArgs ?? ["--dt ${dt}"]).map((item) => item.trim()).filter(Boolean)
  const fields = [
    `@备注: ${headerValue(input.remark)}`,
    `@引擎: ${headerValue(input.engine)}`,
    `@依赖: ${headerValue(deps.join(","))}`,
    `@程序参数: ${headerValue(args.join(" "))}`,
    `@数据源: ${headerValue(input.datasource)}`,
  ]
  if (language === "python") return fields.map((field) => `# ${field}`)
  return ["/*", ...fields.map((field) => ` * ${field}`), " */"]
}

function metricCodeOf(metric: NonNullable<SkeletonInput["metric"]>): string {
  if (metric.code) return metric.code
  return metric.entityId.replace(/^metric:/i, "")
}

function qualifyTable(table: string, input: SkeletonInput): string {
  return !table.includes(".") && input.database ? `${input.database}.${table}` : table
}

function qualifiedTargetOf(input: SkeletonInput): string {
  return qualifyTable(input.targetTable, input)
}

function cleaningRuleCodeOf(rule: CleaningSkeletonInput): string {
  return rule.ruleCode ?? rule.entityId.replace(/^cleaning:/i, "").split("/").filter(Boolean).pop() ?? rule.entityId
}

function cleaningTargetFieldOf(rule: CleaningSkeletonInput): string | undefined {
  const field = rule.target?.fields?.[0]
  if (field) return field.split("/").filter(Boolean).pop()
  return undefined
}

/** 清洗锚点行（模板与增量计划共用，保证锚点文本一致）。 */
export function renderCleaningAnchorLine(input: {
  code: string
  action?: string
  targetField?: string
  params?: Record<string, unknown>
}): string {
  const action = input.action ?? "<action>"
  const isRowFilter = action === "filter-rows"
  const targetPart = isRowFilter ? "" : ` target=${input.targetField ?? "<outputAlias>"}`
  const paramsJson = input.params && Object.keys(input.params).length > 0
    ? JSON.stringify(input.params)
    : ""
  // 锚点 key=value 选项遇到空白会截断；含空白时按单引号包裹，仍不可安全表达则留给 LLM 补齐。
  const paramsPart = paramsJson
    ? /\s/.test(paramsJson)
      ? (paramsJson.includes("'") ? "" : ` params='${paramsJson}'`)
      : ` params=${paramsJson}`
    : ""
  return `-- @cleaning: ${input.code} action=${action}${targetPart}${paramsPart}`
}

function renderCleaningAnchors(cleaning: CleaningSkeletonInput[]): string[] {
  const lines: string[] = []
  if (cleaning.length === 0) return lines
  lines.push("-- 清洗规则实现锚点（按 executionOrder；规则元数据（名称/版本/目标表/层级/params/异常/备注）以设计文档 2.3 为准）")
  const ordered = cleaning.slice().sort((a, b) => Number(a.executionOrder ?? 0) - Number(b.executionOrder ?? 0))
  for (const rule of ordered) {
    const code = cleaningRuleCodeOf(rule)
    const action = rule.action ?? "<action>"
    const isRowFilter = action === "filter-rows"
    const target = cleaningTargetFieldOf(rule)
    lines.push(renderCleaningAnchorLine({
      code,
      action: rule.action,
      targetField: target,
      params: rule.params,
    }))
    lines.push(`-- TODO 在对应${isRowFilter ? "整行过滤（WHERE，禁止 target）" : "派生列"}上方保留锚点并填充实现：${rule.name ?? code}`)
  }
  return lines
}

/** computation kind / 2.2 逻辑契约 → main 段骨架（骨架确定性，LLM 填实现细节）。 */
function renderMainSql(input: SkeletonInput): string[] {
  const metric = input.metric
  const kind = metric?.computation?.kind
  const source = metric?.sourceTable ?? input.targetTable
  const metricCode = metric ? metricCodeOf(metric) : "<metricCode>"
  const target = qualifiedTargetOf(input)
  const lines: string[] = []

  lines.push(...renderCleaningAnchors(input.cleaning ?? []))

  if (kind === "agg") {
    const fromField = metric?.computation?.fromField?.[0] ?? "<column>"
    lines.push(
      `-- @metric-binding: ${metricCode} target=metric_value`,
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT",
      `       ${metric?.computation?.fn ?? "sum"}(${fromField.split("/")[1] ?? fromField}) AS metric_value, -- TODO 口径核对`,
      `       <grain_columns>`,
      `FROM ${source}`,
      "WHERE dt = '${dt}' -- TODO 增量条件",
      "GROUP BY <grain_columns>;",
    )
  } else if (kind === "expr") {
    const joinPath = (metric as unknown as { computation?: { joinPath?: { joins?: Array<{ leftTable?: string; rightTable?: string }> } } })?.computation?.joinPath
    const logical = metric?.logicalExpression ?? metric?.computation?.formula ?? "<逻辑表达式>"
    lines.push(`-- 2.2 逻辑契约：逻辑表达式 = ${logical}（LLM 按设计文档 2.2 翻译为 SQL；过滤谓词 = ${metric?.filterPredicate ?? "无"}）`)
    if (metric?.computation?.nullHandling) {
      lines.push(`-- nullHandling: ${metric.computation.nullHandling}（除法保护分支必填）`)
    }
    if (joinPath?.joins?.length) {
      lines.push(`-- joinPath: ${joinPath.joins.map((j) => `${j.leftTable} ⋈ ${j.rightTable}`).join(", ")}（子查询展开）`)
    }
    lines.push(
      `-- @metric-binding: ${metricCode} formula="<expr over target columns>"`,
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 按 2.2 逻辑表达式生成输出列与公式绑定",
      "       N / NULLIF(D, 0) AS metric_value,",
      "       <grain_columns>",
      "FROM (SELECT ...) sub -- TODO join 子查询",
      ";",
    )
  } else if (kind === "derived") {
    lines.push(
      `-- @metric-binding: ${metricCode} formula="<expr over target columns>"`,
      `-- derived 口径：基于既有指标组合（逻辑表达式 = ${metric?.logicalExpression ?? "<逻辑表达式>"}）`,
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 基于既有指标/输出列组合",
      ";",
    )
  } else {
    lines.push(
      "-- TODO 若本 SELECT 输出列物化指标，请补全或保留下方 @metric-binding 锚点（单列 target=<outputAlias>；比率/复合 formula=\"<expr over target columns>\"）",
      `-- @metric-binding: ${metricCode} target=<outputAlias>`,
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 实现清洗/加工逻辑",
      ";",
    )
  }
  return lines
}

function renderQualityCheckSql(
  table: string,
  rule: QualityRuleSkeletonInput,
  ruleType: string,
): string[] {
  const column = rule.column ?? "<column>"
  switch (ruleType) {
    case "PRIMARY_KEY_UNIQUE":
      return [
        `-- TODO 补全 GROUP BY 唯一键列（须与规则声明的唯一键集合一致）`,
        "SELECT <key_columns>,",
        "       COUNT(*) AS duplicate_cnt",
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}'`,
        "GROUP BY <key_columns>",
        "HAVING COUNT(*) > 1;",
      ]
    case "NOT_NULL":
      return [
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}' AND (${column} IS NULL OR TRIM(${column}) = '');`,
      ]
    case "VALUE_RANGE":
      return [
        `-- TODO 按设计文档 2.4 阈值/预期补全值域/枚举异常条件`,
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}' AND (${column} < <lower_bound> OR ${column} > <upper_bound>);`,
      ]
    case "METRIC_CONSISTENCY":
      return [
        `-- TODO 按 2.4 指标一致性口径补全比较两侧（metricRef=${rule.metricRef ?? "<metricCode>"}）与阈值`,
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table} t`,
        `WHERE t.dt = '${"${dt}"}' AND <metric_consistency_condition>;`,
      ]
    case "UPSTREAM_DOWNSTREAM_RECON":
      return [
        `-- TODO 补全上下游对账两侧与差异条件`,
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table} t`,
        `WHERE t.dt = '${"${dt}"}' AND <reconcile_condition>;`,
      ]
    case "ROW_COUNT_FLUCTUATION":
    case "ROW_COUNT_MOM":
      return [
        `-- TODO 按 2.4 基线/期长补全行数波动判定条件`,
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}' AND <row_count_condition>;`,
      ]
    default:
      return [
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}' AND (<abnormal_condition>);`,
      ]
  }
}

function renderDqSql(input: SkeletonInput): string[] {
  const lines: string[] = []
  const target = qualifiedTargetOf(input)
  const rules = input.qualityRules ?? []
  if (rules.length === 0) {
    lines.push(
      "-- @quality: <ruleCode> type=<ruleType>",
      "-- TODO 按设计文档 2.4 规则元数据补全规则编码、ruleType、可选 metricRef 与检查 SQL",
      "SELECT COUNT(*) AS abnormal_cnt",
      `FROM ${target}`,
      `WHERE dt = '${"${dt}"}' AND (<abnormal_condition>);`,
    )
    return lines
  }
  for (const rule of rules) {
    const ruleCode = rule.ruleCode ?? rule.entityId.replace(/^quality:/i, "")
    const ruleType = (rule.ruleType ?? "NOT_NULL").toUpperCase().replace(/[-\s]+/g, "_")
    const metricRefPart = rule.metricRef ? ` metricRef=${rule.metricRef}` : ""
    lines.push(`-- @quality: ${ruleCode} type=${ruleType}${metricRefPart}`)
    const source = rule.sourceTable ? qualifyTable(rule.sourceTable, input) : target
    lines.push(...renderQualityCheckSql(source, rule, ruleType), "")
  }
  return lines
}

function headerPurposeLabel(templateId: string): string {
  const purpose = purposeOf(templateId)
  if (purpose === "sync") return "ODS 同步"
  if (purpose === "agg") return "汇总聚合"
  return "明细加工"
}

/** 模板渲染（确定性骨架）。 */
export function renderSkeleton(input: SkeletonInput, engine: Engine): Skeleton {
  const templateId = input.templateId
  const isDq = templateId.startsWith("dq-job")
  const parsedTable = parseTable(input.targetTable)
  const targetLayer = input.layer ?? parsedTable.layer
  const domain = parsedTable.domain
  const file = resolveFile(templateId, engine, input.targetTable, targetLayer as Layer)
  const language: "sql" | "java" | "scala" | "python" = file.endsWith(".py")
    ? "python"
    : file.endsWith(".java")
      ? "java"
      : file.endsWith(".scala")
        ? "scala"
        : "sql"
  const comment = language === "python" ? "#" : language === "java" || language === "scala" ? "//" : "--"
  const qualifiedTarget = qualifiedTargetOf(input)
  const remark = input.remark
    ?? (isDq
      ? `目标表 ${qualifiedTarget}：质检规则检查（口径来源：设计文档 2.4）`
      : `目标表 ${qualifiedTarget}：${headerPurposeLabel(templateId)}（口径来源：设计文档 2.2/2.3/2.4）`)
  const lines: string[] = [
    ...renderSchedulingHeader({
      remark,
      engine,
      dependencies: input.dependencies ?? [],
      programArgs: input.programArgs ?? ["--dt ${dt}"],
      datasource: input.datasource,
    }, language),
    `${comment} @segment header`,
    `${comment} @publish: ${input.baseline}`,
  ]
  if (isDq) {
    lines.push(`${comment} @note: 质检 SQL 落 sql/${engine}/quality/*.sql；规则元数据（ruleType/params/阈值/严重级别/处置）以设计文档 2.4 为准`)
  } else {
    lines.push(
      `${comment} @entity: ${qualifiedTarget}（${targetLayer}）`,
      `${comment} @note: 目标表用途与口径来源（设计文档 2.2/2.3；实现锚点见主段，旧规则引用注释一律写 @note）`,
    )
  }
  lines.push("")

  lines.push(
    `${comment} @segment params`,
    `${comment} 参数区：与代码头 @程序参数 对齐（如 --dt \${dt}）；按需补引擎级 SET`,
    "",
    `${comment} @segment main`,
  )
  if (isDq) {
    lines.push(...renderDqSql(input), "")
  } else if (language === "python") {
    lines.push(`${comment} PySpark/PyFlink 骨架（LLM 填充实现）`, `# TODO spark.sql(\"\"\")`, "def main():", "    pass", "")
  } else if (language === "java" || language === "scala") {
    const entryClass = jvmEntryClassName(input.targetTable)
    const pkg = `com.dataforge.${targetLayer}.${domain}.job`
    if (language === "java") {
      lines.push(
        `package ${pkg};`,
        "",
        "import org.slf4j.Logger;",
        "import org.slf4j.LoggerFactory;",
        "",
        `public class ${entryClass} {`,
        `    private static final Logger LOG = LoggerFactory.getLogger(${entryClass}.class);`,
        "",
        "    public static void main(String[] args) throws Exception {",
        "        // TODO 解析 @程序参数、构建执行环境、执行转换并写出",
        "    }",
        "}",
        "",
      )
    } else {
      lines.push(
        `package ${pkg};`,
        "",
        "import org.slf4j.LoggerFactory;",
        "",
        `object ${entryClass} {`,
        "  private val LOG = LoggerFactory.getLogger(getClass)",
        "",
        "  def main(args: Array[String]): Unit = {",
        "    // TODO 解析 @程序参数、构建执行环境、执行转换并写出",
        "  }",
        "}",
        "",
      )
    }
  } else {
    lines.push(...renderMainSql(input), "")
  }
  return { file, content: lines.join("\n"), templateId }
}
