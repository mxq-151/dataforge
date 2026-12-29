/** 代码模板库（02 §6）：模板键 × 引擎 × 语言；骨架由确定性渲染器生成，LLM 只填实现。
 * 模板键 = {作业类型}-{引擎}-[{语言}]；产物协议遵循 v3 纯 SQL 指标定义规范：
 * ETL SQL 使用 -- @publish / -- @entity / -- @layer / -- @note 头与 -- @cleaning / -- @metric /
 * -- @metric-time / -- @metric-drillable / -- @metric-use 锚点；质检 SQL 落
 * sql/{engine}/{业务}_quality/<name>.sql 并使用 -- @publish / -- @quality 锚点（target=库.表）。
 */
import { LAYERS, layerOfDatabase, layerPrefixOfTable, normalizeLayerCode, type Engine, type Layer } from "../../sdk/workspace"
import { ToolFailure } from "../../shared/errors"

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
  /** 2.8.2 质检参数（范围上下界/波动阈值/对账容差等）。 */
  params?: Record<string, unknown>
}

export interface MetricTimeSkeletonInput {
  field?: string
  grain?: string
  role?: string
  timezone?: string
  alignment?: string
  requiredFilter?: boolean
}

export interface SkeletonInput {
  templateId: string
  baseline: number
  /** 目标表（layer_domain_table 约定）。 */
  targetTable: string
  /** 目标表真实数据库名（design.tableMappings.database；缺省取 targetTable 库前缀或已发布表 rawDb）。 */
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
    /** 设计文档 2.2 业务定义（LLM 翻译实现的权威口径）。 */
    definition?: string
    /** 可下钻维度（库.表.列）。 */
    drillable?: string[]
    /** 时间语义（@metric-time 锚点）。 */
    metricTime?: MetricTimeSkeletonInput
    /** 物化输出列（@metric-use column=）。 */
    outputAlias?: string
  }
  cleaning?: CleaningSkeletonInput[]
  qualityRules?: QualityRuleSkeletonInput[]
  /** 目标表列清单（来自 ddl/{engine}/{db}/{table}.sql 或 code_taskPackage.tableSchemas）。 */
  targetColumns?: string[]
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

const LAYER_BY_PREFIX: Record<string, Layer> = { ods: "ods", dwd: "dwd", dws: "dws", ads: "ads", dim: "dim", dqc: "dqc", tmp: "tmp" }

function parseTable(tableId: string): { layer: Layer; domain: string } {
  const bare = tableId.includes(".") ? tableId.slice(tableId.lastIndexOf(".") + 1) : tableId
  const [prefix, domain] = bare.split("_")
  return { layer: LAYER_BY_PREFIX[prefix ?? ""] ?? "dwd", domain: domain ?? "app" }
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
function resolveFile(templateId: string, engine: Engine, tableId: string, layerOverride?: Layer, database?: string, qualityRuleCode?: string): string {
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
  // 质检 SQL 统一下沉 sql/{engine}/{业务}_quality/<ruleCode>.sql（业务取目标表命名中的业务域，如 dwd_olist_* → olist_quality）。
  if (templateId.startsWith("dq-job")) {
    const business = (domain.replace(/[^A-Za-z0-9_-]/g, "") || "default").toLowerCase()
    const ruleFileName = qualityRuleCode ? safeTableName(qualityRuleCode) : safeTableName(tableId)
    return `sql/${engine}/${business}_quality/${ruleFileName}.sql`
  }
  // 新规范：ETL SQL 落 sql/{engine}/{db}/<目标表>.sql，一目标表一文件。
  // 不能只按“层_域_用途”命名，否则同一订单域的 detail/review/delivery 会错误复用同一个 SQL 文件。
  const safeTable = safeTableName(tableId)
  if (safeTable.startsWith(`${layer}_`)) return `sql/${engine}/${database}/${safeTable}.sql`
  return `sql/${engine}/${database}/${layer}_${domain}_${purpose}.sql`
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
  version?: string
  targetField?: string
  params?: Record<string, unknown>
}): string {
  const action = input.action ?? "<action>"
  const isRowTarget = action === "filter-rows" || action === "dedupe"
  const target = isRowTarget ? "row" : (input.targetField ?? "<outputAlias>")
  const version = input.version && /^v\d+(\.\d+)?$/.test(input.version) ? input.version : "v1"
  const paramsJson = input.params && Object.keys(input.params).length > 0
    ? JSON.stringify(input.params)
    : ""
  // 锚点 key=value 选项遇到空白会截断；含空白时按单引号包裹，仍不可安全表达则留给 LLM 补齐。
  const paramsPart = paramsJson
    ? /\s/.test(paramsJson)
      ? (paramsJson.includes("'") ? "" : ` params='${paramsJson}'`)
      : ` params=${paramsJson}`
    : ""
  return `-- @cleaning: ${input.code} action=${action} version=${version} target=${target}${paramsPart}`
}

function renderCleaningAnchors(cleaning: CleaningSkeletonInput[]): string[] {
  const lines: string[] = []
  if (cleaning.length === 0) return lines
  lines.push("-- 清洗规则实现锚点（按 executionOrder；动作/目标/版本/参数以设计文档 2.8.1 为准，规则名称/业务含义/异常处理/负责人/备注以 2.3 为准）")
  const ordered = cleaning.slice().sort((a, b) => Number(a.executionOrder ?? 0) - Number(b.executionOrder ?? 0))
  for (const rule of ordered) {
    const code = cleaningRuleCodeOf(rule)
    const action = rule.action ?? "<action>"
    const isRowTarget = action === "filter-rows" || action === "dedupe"
    const target = cleaningTargetFieldOf(rule)
    lines.push(renderCleaningAnchorLine({
      code,
      action: rule.action,
      version: rule.cleaningVersion,
      targetField: target,
      params: rule.params,
    }))
    lines.push(`-- TODO 在对应${isRowTarget ? "整行过滤/去重（target=row）" : "派生列"}上方保留锚点并填充实现：${rule.name ?? code}`)
  }
  return lines
}

function renderMetricTimeLine(time?: MetricTimeSkeletonInput): string {
  const field = time?.field?.trim() || "<column>"
  const grain = time?.grain?.trim() || "<grain>"
  const role = time?.role?.trim() || "<role>"
  const timezone = time?.timezone?.trim() || "<timezone>"
  const alignment = time?.alignment?.trim() || "<alignment>"
  const requiredFilter = typeof time?.requiredFilter === "boolean"
    ? (time.requiredFilter ? "true" : "false")
    : "<required_filter>"
  return `-- @metric-time: field=${field}, grain=${grain}, role=${role}, timezone=${timezone}, alignment=${alignment}, required_filter=${requiredFilter}`
}

/** @metric 块内子锚点（@metric-time / @metric-drillable）：必须紧跟 @metric 行，之后直接接 SELECT 输出项。 */
function renderMetricBlockMemberLines(metric: NonNullable<SkeletonInput["metric"]>, indent: string): string[] {
  const drillable = (metric.drillable ?? []).map((item) => item.trim()).filter(Boolean)
  return [
    `${indent}${renderMetricTimeLine(metric.metricTime)}`,
    `${indent}-- @metric-drillable: ${drillable.length > 0 ? drillable.join(",") : "<db.table.col>"}`,
  ]
}

/** computation kind / 2.2 业务定义 → main 段骨架（骨架确定性，LLM 填实现细节）。 */
function renderMainSql(input: SkeletonInput): string[] {
  const metric = input.metric
  const kind = metric?.computation?.kind
  const source = metric?.sourceTable ?? input.targetTable
  const metricCode = metric ? metricCodeOf(metric) : "<metricCode>"
  const target = qualifiedTargetOf(input)
  const outputAlias = metric?.outputAlias?.trim() || "metric_value"
  const lines: string[] = []
  const targetColumns = (input.targetColumns ?? []).map(column => column.trim()).filter(Boolean)
  if (targetColumns.length > 0) {
    lines.push(`-- 目标表列（来自目标表 DDL，输出列名/顺序须对齐）：${targetColumns.join(", ")}`)
  }

  lines.push(...renderCleaningAnchors(input.cleaning ?? []))

  if (kind === "agg") {
    const fromField = metric?.computation?.fromField?.[0] ?? "<column>"
    lines.push(
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT",
      // 锚点协议：@metric 块（@metric + 子锚点）紧邻最终 SELECT 输出项；中间不得有空行、注释或其他锚点。
      `       -- @metric: ${metricCode}`,
      ...renderMetricBlockMemberLines(metric!, "       "),
      `       ${metric?.computation?.fn ?? "sum"}(${fromField.split("/")[1] ?? fromField}) AS ${outputAlias}, -- TODO 口径核对`,
      `       <grain_columns>`,
      `FROM ${source}`,
      "WHERE dt = '${dt}' -- TODO 增量条件",
      "GROUP BY <grain_columns>;",
    )
  } else if (kind === "expr") {
    const joinPath = (metric as unknown as { computation?: { joinPath?: { joins?: Array<{ leftTable?: string; rightTable?: string }> } } })?.computation?.joinPath
    const formula = metric?.computation?.formula ?? metric?.definition ?? "<业务定义>"
    // 组件形式必须位于文件头：@metric 组件锚点 → 紧跟子锚点 → @metric-use 组件锚点 → 其余注释与语句。
    lines.push(
      `-- @metric: ${metricCode} numerator=<numerator_col> denominator=<denominator_col>`,
      ...renderMetricBlockMemberLines(metric!, ""),
      `-- @metric-use: ${metricCode} numerator=<numerator_col> denominator=<denominator_col>`,
      `-- 2.2 业务定义：${formula}（LLM 按设计文档 2.2 业务定义翻译为 SQL）`,
    )
    if (metric?.computation?.nullHandling) {
      lines.push(`-- nullHandling: ${metric.computation.nullHandling}（除法保护分支必填）`)
    }
    if (joinPath?.joins?.length) {
      lines.push(`-- joinPath: ${joinPath.joins.map((j) => `${j.leftTable} ⋈ ${j.rightTable}`).join(", ")}（子查询展开）`)
    }
    lines.push(
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT -- TODO 按 2.2 业务定义生成输出列与组件指标",
      "       N / NULLIF(D, 0) AS metric_value,",
      "       <grain_columns>",
      "FROM (SELECT ...) sub -- TODO join 子查询",
      ";",
    )
  } else if (kind === "derived") {
    lines.push(
      `-- derived 口径：基于既有指标组合（业务定义 = ${metric?.definition ?? "<业务定义>"}）`,
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT",
      `       -- @metric: ${metricCode}`,
      ...renderMetricBlockMemberLines(metric!, "       "),
      `       <expr> AS ${outputAlias}, -- TODO 基于既有指标/输出列组合`,
      ";",
    )
  } else {
    lines.push(
      `INSERT OVERWRITE TABLE ${target} PARTITION (dt = '${"${dt}"}')`,
      "SELECT",
      `       -- @metric: ${metricCode}`,
      ...renderMetricBlockMemberLines(metric ?? { entityId: metricCode }, "       "),
      `       <expr> AS ${outputAlias}, -- TODO 实现清洗/加工逻辑`,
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
        `-- TODO 补全 GROUP BY 唯一键列（须与规则声明的唯一键集合一致）；输出别名必须与 2.4 验收标准一致（abnormal_cnt / abnormal_rate / pass_rate）`,
        "SELECT COUNT(*) AS abnormal_cnt",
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
    case "VALUE_RANGE": {
      const rangeMin = rule.params?.min ?? rule.params?.lower ?? rule.params?.lower_bound ?? "<lower_bound>"
      const rangeMax = rule.params?.max ?? rule.params?.upper ?? rule.params?.upper_bound ?? "<upper_bound>"
      return [
        `-- TODO 按设计文档 2.4/2.8.2 阈值/预期补全值域/枚举异常条件`,
        `SELECT COUNT(*) AS abnormal_cnt`,
        `FROM ${table}`,
        `WHERE dt = '${"${dt}"}' AND (${column} < ${String(rangeMin)} OR ${column} > ${String(rangeMax)});`,
      ]
    }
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
      `-- @quality: <ruleCode> type=<ruleType> target=${target}`,
      "-- TODO 按设计文档 2.4 规则元数据补全规则编码、ruleType、target、可选 fields/metricRef 与检查 SQL",
      "SELECT COUNT(*) AS abnormal_cnt",
      `FROM ${target}`,
      `WHERE dt = '${"${dt}"}' AND (<abnormal_condition>);`,
    )
    return lines
  }
  for (const rule of rules) {
    const ruleCode = rule.ruleCode ?? rule.entityId.replace(/^quality:/i, "")
    const ruleType = (rule.ruleType ?? "NOT_NULL").toUpperCase().replace(/[-\s]+/g, "_")
    const source = rule.sourceTable ? qualifyTable(rule.sourceTable, input) : target
    const fieldsPart = rule.column ? ` fields=${rule.column}` : ""
    const metricRefPart = ruleType === "METRIC_CONSISTENCY"
      ? ` metricRef=${rule.metricRef ?? "<metricCode>"}`
      : ruleType === "UPSTREAM_DOWNSTREAM_RECON" && rule.metricRef
        ? ` metricRef=${rule.metricRef}`
        : ""
    const paramsNote = rule.params && Object.keys(rule.params).length > 0
      ? `（2.8.2 params=${JSON.stringify(rule.params)}）`
      : ""
    lines.push(`-- @quality: ${ruleCode} type=${ruleType} target=${source}${fieldsPart}${metricRefPart}`)
    if (paramsNote) lines.push(`-- 质检参数${paramsNote}：检查 SQL 条件阈值以设计文档 2.8.2 为准`)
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
  const declaredLayer = input.layer === undefined ? undefined : normalizeLayerCode(input.layer)
  if (input.layer !== undefined && !declaredLayer) {
    throw new ToolFailure("E_LAYER_MISMATCH", `目标表 ${input.targetTable} 的 layer=${input.layer} 非法（只允许 ${LAYERS.join("/")}）`)
  }
  const tablePrefixLayer = layerPrefixOfTable(input.targetTable)
  if (!isDq && declaredLayer && tablePrefixLayer && declaredLayer !== tablePrefixLayer) {
    throw new ToolFailure(
      "E_LAYER_MISMATCH",
      `目标表 ${input.targetTable} 的表名层前缀（${tablePrefixLayer}）与映射层 layer=${declaredLayer} 不一致；SQL 路径层目录、表名层前缀与 @layer 必须一致`,
    )
  }
  const targetLayer = declaredLayer ?? parsedTable.layer
  const targetTableDatabase = input.targetTable.includes(".")
    ? input.targetTable.slice(0, input.targetTable.lastIndexOf(".")).trim()
    : undefined
  const declaredDatabase = input.database?.trim()
  if (declaredDatabase && targetTableDatabase && declaredDatabase.toLowerCase() !== targetTableDatabase.toLowerCase()) {
    throw new ToolFailure(
      "E_DATABASE_MISMATCH",
      `目标表 ${input.targetTable} 的库前缀（${targetTableDatabase}）与 database=${declaredDatabase} 不一致`,
    )
  }
  const resolvedDatabase = declaredDatabase || targetTableDatabase
  if (resolvedDatabase && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(resolvedDatabase)) {
    throw new ToolFailure("E_DATABASE_INVALID", `数据库名非法（只允许 [A-Za-z_][A-Za-z0-9_]*）: ${resolvedDatabase}`)
  }
  const resolvedDatabaseLayer = layerOfDatabase(resolvedDatabase)
  if (resolvedDatabaseLayer && resolvedDatabaseLayer !== targetLayer) {
    throw new ToolFailure(
      "E_LAYER_MISMATCH",
      `目标表 ${input.targetTable} 的库分层（${resolvedDatabaseLayer}，database=${resolvedDatabase}）与映射层 layer=${targetLayer} 不一致`,
    )
  }
  const needsSqlDatabase = !isDq && !/(?:java|scala|python)$/i.test(templateId)
  if (needsSqlDatabase && !resolvedDatabase) {
    throw new ToolFailure("E_DATABASE_REQUIRED", `SQL 任务 ${input.targetTable} 缺少真实库名：请提供 tableMappings.database`)
  }
  const domain = parsedTable.domain
  const qualityRuleCode = isDq
    ? (input.qualityRules?.[0]?.ruleCode ?? input.qualityRules?.[0]?.entityId.replace(/^quality:/i, ""))
    : undefined
  const file = resolveFile(templateId, engine, input.targetTable, targetLayer as Layer, resolvedDatabase, qualityRuleCode)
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
    lines.push(`${comment} @note: 质检 SQL 落 sql/${engine}/{业务}_quality/<ruleCode>.sql；规则元数据（ruleType/target/metricRef/验收标准/严重级别/处置）以设计文档 2.4 为准`)
  } else {
    lines.push(
      `${comment} @entity: ${qualifiedTarget}`,
      `${comment} @layer: ${targetLayer}`,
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
