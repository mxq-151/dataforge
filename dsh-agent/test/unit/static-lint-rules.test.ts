import { describe, expect, it } from "vitest"
import { staticLint } from "../../src/core/code/sandbox"

const codes = (content: string, filePath?: string): string[] =>
  staticLint(content, filePath).map((issue) => issue.code ?? "<none>")

describe("staticLint Phase 1：确定性 SQL 结构规则", () => {
  it("INTERSECT / EXCEPT 报 SQL_UNSUPPORTED_CONSTRUCT，注释/字符串中的关键字不误报", () => {
    const issues = staticLint("SELECT a FROM db.t\nINTERSECT\nSELECT a FROM db.t2;")
    expect(issues.some((issue) => issue.code === "SQL_UNSUPPORTED_CONSTRUCT" && issue.docLine === 2)).toBe(true)
    expect(staticLint("SELECT 'INTERSECT' AS x FROM db.t;")).toEqual([])
    expect(staticLint("-- EXCEPT in comment\nSELECT a FROM db.t;")).toEqual([])
  })

  it("本地方案不误杀后端已支持/归一化的构造（UNION/RIGHT JOIN/USING/派生嵌套/SELECT */GROUP BY 序号）", () => {
    for (const sql of [
      "SELECT * FROM db.t;",
      "SELECT a FROM db.t RIGHT JOIN db.d ON db.t.id = db.d.id;",
      "SELECT a FROM db.t JOIN db.d USING (id);",
      "WITH k AS (SELECT id FROM db.a UNION ALL SELECT id FROM db.b) SELECT id FROM k;",
      "SELECT a FROM db.t CROSS JOIN db.d WHERE db.t.dt = '${dt}';",
      "SELECT a FROM (SELECT a FROM (SELECT a FROM db.t) x) y;",
      "SELECT a, COUNT(*) AS cnt FROM db.t GROUP BY 1;",
      "SELECT add_months(pay_time, 1) AS p, my_custom_fn(a) AS c FROM db.t;",
    ]) {
      expect(staticLint(sql), sql).toEqual([])
    }
  })

  it("除 ${dt} 外的占位符报错，注释/字符串内 ${dt} 合法", () => {
    const issues = staticLint("SELECT a FROM db.t WHERE dt = '${date}';")
    expect(issues.some((issue) => issue.code === "SQL_UNSUPPORTED_CONSTRUCT" && issue.message.includes("${date}"))).toBe(true)
    expect(staticLint("SELECT a FROM db.t WHERE dt = '${dt}';")).toEqual([])
    expect(staticLint("-- ${other}\nSELECT a FROM db.t WHERE dt = '${dt}';")).toEqual([])
  })

  it("多语句 ETL 只允许 INSERT ... SELECT；多条 INSERT INTO 合法", () => {
    const header = "-- @segment header\n-- @publish: 1\n-- @entity: dwd_db.dwd_t\n-- @layer: dwd"
    const appendSql = [
      header,
      "INSERT INTO dwd_db.dwd_t SELECT a FROM ods_db.t WHERE dt = '${dt}';",
      "INSERT INTO TABLE dwd_db.dwd_t SELECT a FROM ods_db.t2 WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(appendSql, "sql/hive/dwd_db/dwd_t.sql")).toEqual([])

    const mixed = [
      header,
      "INSERT INTO dwd_db.dwd_t SELECT a FROM ods_db.t WHERE dt = '${dt}';",
      "SELECT a FROM ods_db.t2;",
    ].join("\n")
    expect(staticLint(mixed, "sql/hive/dwd_db/dwd_t.sql").some((issue) => issue.code === "SQL_UNSUPPORTED_CONSTRUCT")).toBe(true)
  })
})

describe("staticLint 分层一致性（路径层 / 表名层前缀 / @layer）", () => {
  const sql = (layer: string, entity: string) =>
    `-- @segment header\n-- @publish: 1\n-- @entity: ${entity}\n-- @layer: ${layer}\nSELECT 1;`

  it("路径库目录、文件名层前缀、@entity 表名层前缀与 @layer 一致时通过", () => {
    expect(staticLint(sql("dwd", "olist_dwd.dwd_order_d"), "sql/hive/olist_dwd/dwd_order_d.sql")).toEqual([])
  })

  it("旧式 sql/{engine}/{layer}/ 路径不再兼容，报 SQL_PATH_MISMATCH", () => {
    expect(codes(sql("dwd", "olist_dwd.dwd_order_d"), "sql/hive/dwd/dwd_order_d.sql")).toContain("SQL_PATH_MISMATCH")
  })

  it("新规范 sql/{engine}/{db}/<target_table>.sql：路径库目录与 @entity 数据库不一致报 SQL_PATH_MISMATCH，库分层不一致报 SQL_LAYER_MISMATCH", () => {
    expect(codes(sql("dwd", "olist_dwd.dwd_order_d"), "sql/hive/olist_ods/dwd_order_d.sql")).toContain("SQL_PATH_MISMATCH")
    expect(codes(sql("dwd", "olist_dws.dwd_order_d"), "sql/hive/olist_dws/dwd_order_d.sql")).toContain("SQL_LAYER_MISMATCH")
    expect(codes(sql("dws", "olist_dwd.dws_order_d"), "sql/hive/olist_dwd/dws_order_d.sql")).toContain("SQL_LAYER_MISMATCH")
  })

  it("任一层不一致报 SQL_LAYER_MISMATCH，@layer 非法报 ANCHOR_FORMAT_INVALID", () => {
    // @layer 与路径分层不一致
    expect(codes(sql("dws", "olist_dwd.dws_order_d"), "sql/hive/olist_dwd/dws_order_d.sql")).toContain("SQL_LAYER_MISMATCH")
    // @entity 表名层前缀与路径分层不一致
    expect(codes(sql("dwd", "olist_dwd.dws_order_d"), "sql/hive/olist_dwd/dwd_order_d.sql")).toContain("SQL_LAYER_MISMATCH")
    // 文件名层前缀与路径分层不一致
    expect(codes(sql("dwd", "olist_dwd.dwd_order_d"), "sql/hive/olist_dwd/dws_order_d.sql")).toContain("SQL_LAYER_MISMATCH")
    // @entity 表名层前缀与 @layer 不一致（无路径时也能校验）
    expect(codes(sql("dwd", "olist_dwd.dws_order_d"))).toContain("SQL_LAYER_MISMATCH")
    // @layer 非法枚举
    expect(codes(sql("foo", "olist_dwd.dwd_order_d"), "sql/hive/olist_dwd/dwd_order_d.sql")).toContain("ANCHOR_FORMAT_INVALID")
  })
})

describe("staticLint Phase 1：质检文件与 @quality 锚点", () => {
  const qualityPath = "sql/hive/order_quality/q_order.sql"
  const validQuality = [
    "-- @quality: q_order type=NOT_NULL target=olist_dwd.dwd_order fields=order_id",
    "SELECT COUNT(*) AS abnormal_cnt",
    "FROM olist_dwd.dwd_order",
    "WHERE dt = '${dt}' AND (order_id IS NULL OR TRIM(order_id) = '');",
  ].join("\n")

  it("合法质检 SQL 通过", () => {
    expect(staticLint(validQuality, qualityPath)).toEqual([])
  })

  it("质检文件多语句 / 写操作被拒绝", () => {
    const multi = [
      "-- @quality: q_order type=NOT_NULL target=olist_dwd.dwd_order fields=order_id",
      "SELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order WHERE dt = '${dt}';",
      "SELECT 1 AS abnormal_cnt FROM olist_dwd.dwd_order;",
    ].join("\n")
    expect(codes(multi, qualityPath)).toContain("SQL_UNSUPPORTED_CONSTRUCT")

    const write = validQuality.replace("SELECT COUNT(*) AS abnormal_cnt", "INSERT INTO olist_dwd.dwd_order SELECT COUNT(*) AS abnormal_cnt")
    expect(codes(write, qualityPath)).toContain("SQL_READ_ONLY_VIOLATION")
  })

  it("类型必须属于 11 种注册类型；ENUM_VALID 不受支持；新类型 VALUE_DOMAIN_CONFORM 合法", () => {
    const enumValid = validQuality.replace("type=NOT_NULL", "type=ENUM_VALID")
    expect(staticLint(enumValid, qualityPath).some((issue) => issue.code === "QUALITY_TYPE_UNSUPPORTED")).toBe(true)

    const domainConform = validQuality.replace("type=NOT_NULL", "type=VALUE_DOMAIN_CONFORM")
    expect(staticLint(domainConform, qualityPath)).toEqual([])
  })

  it("需要 fields 的类型缺 fields 报 QUALITY_TARGET_FIELDS_MISSING；METRIC_CONSISTENCY 的 metricRef 约束", () => {
    const missingFields = validQuality.replace(" fields=order_id", "")
    expect(codes(missingFields, qualityPath)).toContain("QUALITY_TARGET_FIELDS_MISSING")

    const metricConsistencyNoRef = [
      "-- @quality: q_mc type=METRIC_CONSISTENCY target=olist_dwd.dwd_order",
      "SELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order WHERE dt = '${dt}';",
    ].join("\n")
    expect(codes(metricConsistencyNoRef, qualityPath)).toContain("QUALITY_METRIC_REF_MISSING")

    const metricRefNotAllowed = validQuality.replace("fields=order_id", "fields=order_id metricRef=m_order")
    expect(codes(metricRefNotAllowed, qualityPath)).toContain("QUALITY_METRIC_REF_NOT_ALLOWED")
  })

  it("输出列必须单列且别名在 abnormal_cnt / abnormal_rate / pass_rate 内", () => {
    const twoColumns = validQuality.replace("SELECT COUNT(*) AS abnormal_cnt", "SELECT COUNT(*) AS abnormal_cnt, COUNT(*) AS other_cnt")
    expect(codes(twoColumns, qualityPath)).toContain("QUALITY_OUTPUT_ALIAS_INVALID")

    const wrongAlias = validQuality.replace("AS abnormal_cnt", "AS duplicate_cnt")
    expect(codes(wrongAlias, qualityPath)).toContain("QUALITY_OUTPUT_ALIAS_INVALID")
  })

  it("@quality 必须在文件头（首个 SQL 前），且不得出现在 ETL 文件", () => {
    const late = [
      "SELECT COUNT(*) AS abnormal_cnt FROM olist_dwd.dwd_order WHERE dt = '${dt}';",
      "-- @quality: q_order type=NOT_NULL target=olist_dwd.dwd_order fields=order_id",
    ].join("\n")
    expect(codes(late, qualityPath)).toContain("ANCHOR_PLACEMENT_INVALID")

    expect(codes(validQuality, "sql/hive/olist_dwd/dwd_t.sql")).toContain("ANCHOR_CONTEXT_FORBIDDEN")
  })

  it("旧式 sql/{engine}/quality/*.sql 目录不再兼容，报 SQL_PATH_MISMATCH", () => {
    expect(codes(validQuality, "sql/hive/quality/q_order.sql")).toContain("SQL_PATH_MISMATCH")
    expect(codes(validQuality, "sql/hive/order_quality/q_order.sql")).not.toContain("SQL_PATH_MISMATCH")
  })
})

describe("staticLint Phase 1：@cleaning 锚点", () => {
  it("filter-rows 紧邻下一行必须是 WHERE", () => {
    const invalid = "-- @cleaning: c_f action=filter-rows version=v1 target=row\nSELECT a FROM db.t WHERE dt = '${dt}';"
    expect(staticLint(invalid).some((issue) => issue.code === "ANCHOR_PLACEMENT_INVALID")).toBe(true)

    const valid = "-- @cleaning: c_f action=filter-rows version=v1 target=row\nWHERE dt = '${dt}'\nSELECT a FROM db.t;"
    expect(staticLint(valid).some((issue) => issue.code === "ANCHOR_PLACEMENT_INVALID")).toBe(false)

    const blankLine = "-- @cleaning: c_f action=filter-rows version=v1 target=row\n\nWHERE dt = '${dt}'\nSELECT a FROM db.t;"
    expect(staticLint(blankLine).some((issue) => issue.code === "ANCHOR_PLACEMENT_INVALID")).toBe(true)
  })

  it("dedupe 紧邻下一行必须是含 ROW_NUMBER 的 SELECT 项", () => {
    const invalid = "-- @cleaning: c_d action=dedupe version=v1 target=row\nSELECT a FROM db.t;"
    expect(staticLint(invalid).some((issue) => issue.code === "ANCHOR_PLACEMENT_INVALID")).toBe(true)

    const valid = "-- @cleaning: c_d action=dedupe version=v1 target=row\nROW_NUMBER() OVER (PARTITION BY id) AS rn\nSELECT id FROM db.t;"
    expect(staticLint(valid).some((issue) => issue.code === "ANCHOR_PLACEMENT_INVALID")).toBe(false)
  })

  it("字段级 target 别名匹配与 row 限制", () => {
    const mismatch = "-- @cleaning: c_a action=fill-missing version=v1 target=amount\nCOALESCE(amt, 0) AS amt_clean"
    const issues = staticLint(mismatch)
    expect(issues.some((issue) => issue.code === "CLEANING_TARGET_NOT_FOUND" && issue.message.includes("amount"))).toBe(true)

    const rowOnField = "-- @cleaning: c_a action=fill-missing version=v1 target=row\nCOALESCE(amt, 0) AS amt_clean"
    expect(codes(rowOnField)).toContain("CLEANING_TARGET_NOT_FOUND")
  })

  it("字段级表达式禁止简单列/聚合；COALESCE/ROUND(CASE) 等派生表达式允许", () => {
    const simple = "-- @cleaning: c_a action=fill-missing version=v1 target=amt_clean\nTRIM(amt) AS amt_clean"
    expect(codes(simple)).not.toContain("CLEANING_ON_AGGREGATE_COLUMN")

    const simpleColumn = "-- @cleaning: c_a action=normalize-format version=v1 target=amt\namt AS amt"
    expect(codes(simpleColumn)).toContain("CLEANING_ON_AGGREGATE_COLUMN")

    const aggregate = "-- @cleaning: c_a action=fill-missing version=v1 target=amt\nMAX(amt) AS amt"
    expect(codes(aggregate)).toContain("CLEANING_ON_AGGREGATE_COLUMN")

    const roundCast = "-- @cleaning: c_a action=fill-missing version=v1 target=amt\nROUND(CAST(COALESCE(amt, 0) AS DECIMAL(18, 2)), 2) AS amt"
    expect(codes(roundCast)).not.toContain("CLEANING_ON_AGGREGATE_COLUMN")
  })

  it("未知 action 报 CLEANING_ACTION_UNKNOWN", () => {
    const issues = staticLint("-- @cleaning: c_x action=magic-fix version=v1 target=row\nSELECT 1;")
    expect(issues.some((issue) => issue.code === "CLEANING_ACTION_UNKNOWN")).toBe(true)
  })
})

describe("staticLint Phase 1：@metric / @metric-time / @metric-drillable / @metric-use", () => {
  const timeLine = "-- @metric-time: field=pay_time, grain=day, role=pay, timezone=UTC, alignment=start_inclusive_end_exclusive, required_filter=false"

  it("组件形式 @metric 必须在文件头且 numerator/denominator 同时非空", () => {
    const lateComponent = [
      "SELECT a AS x FROM db.t;",
      "-- @metric: m_rate numerator=a denominator=b",
      timeLine,
    ].join("\n")
    expect(codes(lateComponent)).toContain("ANCHOR_PLACEMENT_INVALID")

    const incomplete = `-- @metric: m_rate numerator=a\n${timeLine}\nSELECT 1;`
    expect(codes(incomplete)).toContain("ANCHOR_FORMAT_INVALID")
  })

  it("@metric-time 枚举与必填键校验", () => {
    const badRole = [timeLine.replace("role=pay", "role=boss")].join("\n")
    expect(codes(`-- @metric: m1\n${badRole}\nSELECT SUM(a) AS m1 FROM db.t;`)).toContain("ANCHOR_FORMAT_INVALID")

    const badAlign = [timeLine.replace("alignment=start_inclusive_end_exclusive", "alignment=weird")]
    expect(codes(`-- @metric: m1\n${badAlign}\nSELECT SUM(a) AS m1 FROM db.t;`)).toContain("ANCHOR_FORMAT_INVALID")

    const badRequired = [timeLine.replace("required_filter=false", "required_filter=maybe")]
    expect(codes(`-- @metric: m1\n${badRequired}\nSELECT SUM(a) AS m1 FROM db.t;`)).toContain("METRIC_TIME_MISSING")

    const missingKey = [timeLine.replace(", timezone=UTC", "")]
    expect(staticLint(`-- @metric: m1\n${missingKey}\nSELECT SUM(a) AS m1 FROM db.t;`).some((issue) => issue.code === "METRIC_TIME_MISSING" && issue.message.includes("timezone"))).toBe(true)
  })

  it("@metric-drillable 必须三段式；@metric-drill-paths 必须 JSON 数组", () => {
    const badDrill = [
      "SELECT",
      "-- @metric: m1",
      timeLine,
      "-- @metric-drillable: olist_dim.customer_state",
      "SUM(a) AS m1",
      "FROM db.t;",
    ].join("\n")
    expect(codes(badDrill)).toContain("ANCHOR_FORMAT_INVALID")

    const badPaths = [
      "SELECT",
      "-- @metric: m1",
      timeLine,
      "-- @metric-drill-paths: not-json",
      "SUM(a) AS m1",
      "FROM db.t;",
    ].join("\n")
    expect(codes(badPaths)).toContain("ANCHOR_FORMAT_INVALID")

    const goodPaths = [
      "SELECT",
      "-- @metric: m1",
      timeLine,
      "-- @metric-drillable: olist_dim.dim_customer.customer_state",
      "-- @metric-drill-paths: [{\"name\":\"state\",\"default\":\"all\",\"steps\":[]}]",
      "SUM(a) AS m1",
      "FROM db.t;",
    ].join("\n")
    expect(staticLint(goodPaths)).toEqual([])
  })

  it("@metric-use 列形式必填 column、必须匹配输出别名、同绑定重复报 ANCHOR_DUPLICATE", () => {
    const missingColumn = "-- @metric-use: m1\nSUM(a) AS m1"
    expect(staticLint(missingColumn).some((issue) => issue.code === "ANCHOR_FORMAT_INVALID")).toBe(true)

    const mismatch = [
      "SELECT",
      "-- @metric-use: m1 column=x",
      "SUM(a) AS m1",
      "FROM db.t;",
    ].join("\n")
    expect(staticLint(mismatch).some((issue) => issue.code === "METRIC_USE_COLUMN_NOT_FOUND")).toBe(true)

    const duplicate = [
      "SELECT",
      "  -- @metric-use: m1 column=x",
      "  SUM(a) AS x,",
      "  -- @metric-use: m1 column=x",
      "  SUM(b) AS x",
      "FROM db.t;",
    ].join("\n")
    const issues = staticLint(duplicate)
    expect(issues.some((issue) => issue.code === "ANCHOR_DUPLICATE")).toBe(true)
  })

  it("组件形式 @metric-use 必须在文件头且同时提供 numerator/denominator", () => {
    const late = [
      "SELECT a AS x FROM db.t;",
      "-- @metric-use: m_rate numerator=a denominator=b",
    ].join("\n")
    expect(codes(late)).toContain("ANCHOR_PLACEMENT_INVALID")

    const incomplete = "-- @metric-use: m_rate numerator=a"
    expect(codes(incomplete)).toContain("ANCHOR_FORMAT_INVALID")
  })

  it("锚点不得出现在 DDL/质检文件", () => {
    const metricInQuality = [
      "-- @quality: q type=NOT_NULL target=db.t fields=a",
      "-- @metric: m1",
      timeLine,
      "SELECT COUNT(*) AS abnormal_cnt FROM db.t WHERE dt = '${dt}';",
    ].join("\n")
    expect(codes(metricInQuality, "sql/hive/order_quality/q.sql")).toContain("ANCHOR_CONTEXT_FORBIDDEN")
  })
})
