import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { jvmEntryClassName, renderSchedulingHeader, renderSkeleton } from "../../src/core/code/templates"
import { parseSchedulingHeader, validateSchedulingHeader } from "../../src/core/code/scheduling-header"
import { staticLint } from "../../src/core/code/sandbox"
import { deriveDependencies, deriveDependenciesForFile } from "../../src/core/code/dependencies"
import { emptyDesignDocModel } from "../../src/core/design-doc-model/store"
import { createDocumentFromDesignDocModel } from "@dataforge/contracts"
import { evaluateCodeCommitGate } from "../../src/core/code/verification"

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "code-templates-"))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe("templates.ts 代码头与落位", () => {
  it("ETL SQL 骨架顶部输出 v2 块代码头（5 字段固定顺序、无 @数仓）", () => {
    const skeleton = renderSkeleton({
      templateId: "etl-dwd-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_order_detail_d",
      database: "dwd_olist_prod",
      layer: "dwd",
      datasource: "olist_hive_prod",
      dependencies: ["olist_project.olist_ods_daily_prod_ods_olist_order_sync"],
    }, "hive")
    expect(skeleton.file).toBe("sql/hive/dwd_olist_prod/dwd_olist_order_detail_d.sql")
    expect(skeleton.content.startsWith("/*\n * @备注:")).toBe(true)
    const order = ["@备注:", "@引擎:", "@依赖:", "@程序参数:", "@数据源:"].map((field) => skeleton.content.indexOf(field))
    expect(order.every((index) => index >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(skeleton.content).toContain(" * @引擎: hive")
    expect(skeleton.content).toContain(" * @依赖: olist_project.olist_ods_daily_prod_ods_olist_order_sync")
    expect(skeleton.content).toContain(" * @程序参数: --dt ${dt}")
    expect(skeleton.content).toContain(" * @数据源: olist_hive_prod")
    expect(skeleton.content).not.toContain("@数仓")
    expect(skeleton.content).toContain("-- @publish: 12")
    expect(skeleton.content).toContain("-- @entity: dwd_olist_prod.dwd_olist_order_detail_d")
    expect(skeleton.content).toContain("-- @layer: dwd")
  })

  it("带库前缀的目标表路径去库前缀，layer 与表名层前缀一致时作用于路径/package/@entity", () => {
    const etl = renderSkeleton({
      templateId: "etl-dwd-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_prod.dwd_olist_order_detail_d",
      database: "dwd_olist_prod",
      layer: "dwd",
    }, "hive")
    expect(etl.file).toBe("sql/hive/dwd_olist_prod/dwd_olist_order_detail_d.sql")
    expect(etl.content).toContain("-- @entity: dwd_olist_prod.dwd_olist_order_detail_d")
    expect(etl.content).toContain("-- @layer: dwd")
    const jvm = renderSkeleton({
      templateId: "etl-dwd-spark-java",
      baseline: 12,
      targetTable: "olist_dws.dws_olist_order_detail_d",
      database: "olist_dws",
      layer: "dws",
    }, "spark")
    expect(jvm.file).toBe("spark-app/src/main/java/com/dataforge/dws/olist/job/OlistOrderDetailDJob.java")
    expect(jvm.content).toContain("package com.dataforge.dws.olist.job;")
    expect(jvm.content).toContain("// @entity: olist_dws.dws_olist_order_detail_d")
    expect(jvm.content).toContain("// @layer: dws")
  })

  it("layer 与表名层前缀不一致时拒绝（E_LAYER_MISMATCH）", () => {
    const errorCodeOf = (fn: () => unknown): string | undefined => {
      try {
        fn()
      } catch (error) {
        return (error as { code?: string }).code
      }
      return undefined
    }
    expect(errorCodeOf(() => renderSkeleton({
      templateId: "etl-dws-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_order_detail_d",
      layer: "dws",
    }, "hive"))).toBe("E_LAYER_MISMATCH")
    expect(errorCodeOf(() => renderSkeleton({
      templateId: "etl-dwd-spark-java",
      baseline: 12,
      targetTable: "dwd_olist_prod.dwd_olist_order_detail_d",
      layer: "dws",
    }, "spark"))).toBe("E_LAYER_MISMATCH")
  })

  it("JVM 模板按目标表落 job 包并生成 package/main（Java/Scala）", () => {
    expect(jvmEntryClassName("dwd_olist_order_detail_d")).toBe("OlistOrderDetailDJob")
    const java = renderSkeleton({
      templateId: "etl-dwd-spark-java",
      baseline: 12,
      targetTable: "dwd_olist_order_detail_d",
      layer: "dwd",
    }, "spark")
    expect(java.file).toBe("spark-app/src/main/java/com/dataforge/dwd/olist/job/OlistOrderDetailDJob.java")
    expect(java.content).toContain("package com.dataforge.dwd.olist.job;")
    expect(java.content).toContain("public class OlistOrderDetailDJob {")
    expect(java.content).toContain("public static void main(String[] args)")
    expect(java.content).not.toContain("public class Main")

    const scala = renderSkeleton({
      templateId: "etl-dwd-flink-scala",
      baseline: 12,
      targetTable: "dws_olist_trade_d",
      layer: "dws",
    }, "flink")
    expect(scala.file).toBe("flink-app/src/main/scala/com/dataforge/dws/olist/job/OlistTradeDJob.scala")
    expect(scala.content).toContain("package com.dataforge.dws.olist.job")
    expect(scala.content).toContain("object OlistTradeDJob {")
    expect(scala.content).toContain("def main(args: Array[String]): Unit")
  })

  it("质检 SQL 骨架包含 @quality target、dt 分区过滤、OR 条件括号与 abnormal_cnt 单列输出", () => {
    const dq = renderSkeleton({
      templateId: "dq-job-hive",
      baseline: 12,
      targetTable: "dwd_order",
      database: "dwd_olist_prod",
      layer: "dwd",
      qualityRules: [
        { entityId: "quality:qr_amt_nn", ruleCode: "qr_amt_nn", ruleType: "NOT_NULL", column: "pay_amt" },
        { entityId: "quality:qr_pk", ruleCode: "qr_pk", ruleType: "PRIMARY_KEY_UNIQUE", column: "order_id" },
      ],
    }, "hive")
    expect(dq.file).toBe("sql/hive/order_quality/qr_amt_nn.sql")
    expect(dq.content).toContain("-- @quality: qr_amt_nn type=NOT_NULL target=dwd_olist_prod.dwd_order fields=pay_amt")
    expect(dq.content).toContain("WHERE dt = '${dt}' AND (pay_amt IS NULL OR TRIM(pay_amt) = '')")
    expect(dq.content).toContain("FROM dwd_olist_prod.dwd_order")
    expect(dq.content).toContain("WHERE dt = '${dt}'")
    expect(dq.content).toContain("COUNT(*) AS abnormal_cnt")
    expect(dq.content).not.toContain("duplicate_cnt")
  })

  it("质检 SQL 路径为 sql/{engine}/{业务}_quality/<ruleCode>.sql", () => {
    const dq = renderSkeleton({
      templateId: "dq-job-spark",
      baseline: 12,
      targetTable: "dwd_olist_order_delivery_d",
      layer: "dwd",
      qualityRules: [
        { entityId: "quality:q01_order_pk_unique", ruleCode: "q01_order_pk_unique", ruleType: "NOT_NULL", column: "order_id" },
      ],
    }, "spark")
    expect(dq.file).toBe("sql/spark/olist_quality/q01_order_pk_unique.sql")
  })

  it("renderSchedulingHeader 对 Python 输出 # 行注释头", () => {
    const lines = renderSchedulingHeader({
      remark: "目标表 dwd_olist_prod.dwd_order",
      engine: "spark",
      datasource: "无",
    }, "python")
    expect(lines[0]).toBe("# @备注: 目标表 dwd_olist_prod.dwd_order")
    expect(lines.join("\n")).not.toContain("/*")
  })
})

describe("scheduling-header.ts 解析与校验", () => {
  const valid = [
    "/*",
    " * @备注: 目标表 dwd_olist_prod.dwd_order：订单明细",
    " * @引擎: hive",
    " * @依赖: 无",
    " * @程序参数: --dt ${dt}",
    " * @数据源: olist_hive_prod",
    " */",
    "-- @segment header",
    "-- @publish: 12",
    "-- @segment main",
    "SELECT * FROM dwd_olist_prod.dwd_order WHERE dt = '${dt}'",
  ].join("\n")

  it("合法块代码头通过，解析顺序正确", () => {
    const parsed = parseSchedulingHeader(valid)
    expect(parsed.style).toBe("block")
    expect(parsed.order).toEqual(["备注", "引擎", "依赖", "程序参数", "数据源"])
    expect(validateSchedulingHeader(valid, "sql/hive/dwd/dwd_order.sql")).toEqual([])
  })

  it("拒绝 @数仓 / 缺字段 / 顺序错误 / 未声明变量 / 引擎不一致", () => {
    const withCang = valid.replace(" * @备注: 目标表 dwd_olist_prod.dwd_order：订单明细", " * @数仓: olist\n * @备注: 目标表 dwd_olist_prod.dwd_order：订单明细")
    expect(validateSchedulingHeader(withCang).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_FORBIDDEN_FIELD")
    const missing = valid.replace(" * @数据源: olist_hive_prod\n", "")
    expect(validateSchedulingHeader(missing).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_MISSING_FIELD")
    const order = valid
      .replace(" * @引擎: hive\n * @依赖: 无", " * @依赖: 无\n * @引擎: hive")
    expect(validateSchedulingHeader(order).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_ORDER")
    const undeclared = valid.replace("WHERE dt = '${dt}'", "WHERE dt = '${bizdate}'")
    expect(validateSchedulingHeader(undeclared).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_VAR_UNDECLARED")
    expect(validateSchedulingHeader(valid, "sql/spark/dwd/dwd_order.sql").map((issue) => issue.code)).toContain("VDS_GATE_HEADER_ENGINE_MISMATCH")
  })

  it("旧行注释头不触发块代码头校验（兼容旧文件）；仅 VDS 锚点不误判为旧代码头", () => {
    const legacy = [
      "-- @备注: x",
      "-- @引擎: hive",
      "-- @依赖: 无",
      "-- @程序参数: 无",
      "-- @数据源: olist_hive_prod",
      "-- @publish: 12",
      "-- @segment main",
      "SELECT 1;",
    ].join("\n")
    expect(parseSchedulingHeader(legacy).style).toBe("line")
    expect(validateSchedulingHeader(legacy)).toEqual([])
    const anchorsOnly = "-- @publish: 12\n-- @segment main\nSELECT 1;"
    expect(parseSchedulingHeader(anchorsOnly).style).toBe("none")
  })

  it("强制块头、旧行头迁移提示、空字段、未使用变量、空白依赖与 SQL @数据源 必填", () => {
    expect(validateSchedulingHeader("-- @segment main\nSELECT 1;", "sql/hive/dwd/x.sql", { requireBlock: true })
      .map((issue) => issue.code)).toContain("VDS_GATE_HEADER_MISSING")
    const legacy = "-- @备注: x\n-- @引擎: hive\n-- @依赖: 无\n-- @程序参数: --dt ${dt}\n-- @数据源: olist_hive_prod\nSELECT 1;"
    const legacyIssues = validateSchedulingHeader(legacy, "sql/hive/dwd/x.sql", { requireBlock: true })
    expect(legacyIssues.map((issue) => issue.code)).toContain("VDS_GATE_HEADER_LEGACY")
    expect(legacyIssues[0]?.message).toContain("迁移")
    const emptyField = valid.replace(" * @引擎: hive", " * @引擎: ")
    expect(validateSchedulingHeader(emptyField).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_EMPTY_FIELD")
    const unused = valid.replace("WHERE dt = '${dt}'", "WHERE dt = '20260101'")
    expect(validateSchedulingHeader(unused).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_VAR_UNUSED")
    const blankDep = valid.replace(" * @依赖: 无", " * @依赖: olist task")
    expect(validateSchedulingHeader(blankDep).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_DEPENDENCY_INVALID")
    const noSource = valid.replace(" * @数据源: olist_hive_prod", " * @数据源: 无")
    expect(validateSchedulingHeader(noSource).map((issue) => issue.code)).toContain("VDS_GATE_HEADER_DATASOURCE_REQUIRED")
  })

  it("提交门禁强制块头并拦截 @数仓 / 入口类名不一致 / 缺少 main", () => {
    const records = [
      { file: "sql/hive/dwd/x.sql", kind: "dryrun" as const, ok: true, verified: true, contentHash: "h", recordedAt: "t" },
      { file: "sql/hive/dwd/x.sql", kind: "test" as const, ok: true, verified: true, contentHash: "h", recordedAt: "t" },
    ]
    const gate = evaluateCodeCommitGate({
      file: "sql/hive/dwd/x.sql",
      contentHash: "h",
      filePublish: 12,
      records,
      staleEntities: [],
      isQuality: false,
      content: "SELECT 1;",
    })
    expect(gate.issues.map((issue) => issue.code)).toContain("VDS_GATE_HEADER_MISSING")

    const withCang = valid.replace(" * @备注:", " * @数仓: olist\n * @备注:")
    const gate2 = evaluateCodeCommitGate({
      file: "sql/hive/dwd/x.sql",
      contentHash: "h",
      filePublish: 12,
      records,
      staleEntities: [],
      isQuality: false,
      content: withCang,
    })
    expect(gate2.issues.map((issue) => issue.code)).toContain("VDS_GATE_HEADER_FORBIDDEN_FIELD")

    const jvmGate = evaluateCodeCommitGate({
      file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java",
      contentHash: "h",
      filePublish: 12,
      records: [
        { file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java", kind: "dryrun", ok: true, verified: true, contentHash: "h", recordedAt: "t" },
        { file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java", kind: "test", ok: true, verified: true, contentHash: "h", recordedAt: "t" },
      ],
      staleEntities: [],
      isQuality: false,
      content: valid.replace(" * @引擎: hive", " * @引擎: spark").replace("-- @segment header", "// @segment header").replace("WHERE dt = '${dt}'", "// WHERE dt = '${dt}'"),
    })
    expect(jvmGate.issues.map((issue) => issue.code)).toContain("VDS_GATE_ENTRY_CLASS_MISMATCH")
  })

  it("提交门禁拦截 package 与目录不一致与 main 不唯一", () => {
    const header = [
      "/*",
      " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
      " * @引擎: spark",
      " * @依赖: 无",
      " * @程序参数: 无",
      " * @数据源: 无",
      " */",
      "package com.dataforge.dwd.other.job;",
      "public class Other {",
      "    public static void main(String[] args) {}",
      "}",
    ].join("\n")
    const records = [
      { file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java", kind: "dryrun" as const, ok: true, verified: true, contentHash: "h", recordedAt: "t" },
      { file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java", kind: "test" as const, ok: true, verified: true, contentHash: "h", recordedAt: "t" },
    ]
    const packageMismatch = evaluateCodeCommitGate({
      file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java",
      contentHash: "h",
      filePublish: 12,
      records,
      staleEntities: [],
      isQuality: false,
      content: header,
    })
    expect(packageMismatch.issues.map((issue) => issue.code)).toContain("VDS_GATE_PACKAGE_PATH_MISMATCH")

    const multiMain = evaluateCodeCommitGate({
      file: "spark-app/src/main/java/com/dataforge/dwd/olist/job/Other.java",
      contentHash: "h",
      filePublish: 12,
      records,
      staleEntities: [],
      isQuality: false,
      content: header.replace("package com.dataforge.dwd.other.job;", "package com.dataforge.dwd.olist.job;").replace(
        "    public static void main(String[] args) {}\n}",
        "    public static void main(String[] args) {}\n    public static void main(String[] args, int x) {}\n}",
      ),
    })
    expect(multiMain.issues.map((issue) => issue.code)).toContain("VDS_GATE_ENTRY_MAIN_MULTIPLE")
  })
})

describe("staticLint 块注释与 DDL 禁止", () => {
  it("跳过块注释中的括号/单引号，仍校验正文", () => {
    const content = [
      "/*",
      " * @备注: 目标表(dwd) 'quote'",
      " */",
      "SELECT COUNT(*) FROM t WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(content)).toEqual([])
    expect(staticLint("/*\n * unclosed").some((issue) => issue.message.includes("块注释未闭合"))).toBe(true)
  })

  it("禁止 CREATE/ALTER/DROP 表语句", () => {
    expect(staticLint("CREATE TABLE x (a INT);").some((issue) => issue.message.includes("不生成 DDL"))).toBe(true)
    expect(staticLint("SELECT 1;")).toEqual([])
  })

  it("块注释内 DDL 不误报；SELECT * 交由后端按 DDL 展开，正文仍禁止无 LIMIT 的 ORDER BY", () => {
    const commented = "/*\n * CREATE TABLE x (a INT) SELECT * FROM y ORDER BY a\n */\nSELECT a FROM y;"
    expect(staticLint(commented)).toEqual([])
    expect(staticLint("SELECT * FROM y;")).toEqual([])
    expect(staticLint("SELECT t.* FROM y t;")).toEqual([])
    expect(staticLint("SELECT a FROM y ORDER BY a;").some((issue) => issue.message.includes("ORDER BY"))).toBe(true)
    expect(staticLint("SELECT a FROM y ORDER BY a LIMIT 10;")).toEqual([])
  })

  it("Join/广播 hint 关键词合法性与非法关键词提示", () => {
    expect(staticLint("SELECT /*+ BROADCAST(dim) */ a FROM fact f JOIN dim ON f.id = dim.id;")).toEqual([])
    expect(staticLint("SELECT /*+ MAPJOIN(dim) */ a FROM fact f JOIN dim ON f.id = dim.id;")).toEqual([])
    const bad = staticLint("SELECT /*+ UNKNOWN_HINT(dim) */ a FROM fact;")
    expect(bad.some((issue) => issue.message.includes("不支持的 Join/广播 hint"))).toBe(true)
  })
})

describe("新协议锚点（@metric / @metric-time / @metric-drillable / @metric-use / @cleaning / @quality）", () => {
  it("ETL 骨架生成新协议指标锚点与 @cleaning version/target", () => {
    const skeleton = renderSkeleton({
      templateId: "etl-dwd-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_order_detail_d",
      database: "olist_dwd",
      layer: "dwd",
      metric: {
        entityId: "metric:olist_m01_gmv",
        code: "olist_m01_gmv",
        computation: { kind: "agg", fn: "sum", fromField: ["dwd_order/pay_amt"] },
        sourceTable: "dwd_order",
        metricTime: { field: "pay_time", grain: "day", role: "pay", requiredFilter: false },
        drillable: ["olist_dim.dim_olist_customer.customer_state"],
      },
      cleaning: [
        { entityId: "cleaning:cln_a", ruleCode: "cln_a", action: "fill-missing", cleaningVersion: "v2", target: { fields: ["order_id"] } },
        { entityId: "cleaning:cln_d", ruleCode: "cln_d", action: "dedupe", cleaningVersion: "v3", target: { level: "row" } },
      ],
    }, "hive")
    expect(skeleton.content).toContain("-- @cleaning: cln_a action=fill-missing version=v2 target=order_id")
    expect(skeleton.content).toContain("-- @cleaning: cln_d action=dedupe version=v3 target=row")
    expect(skeleton.content).toContain("-- @metric: olist_m01_gmv")
    expect(skeleton.content).toContain("-- @metric-time: field=pay_time, grain=day, role=pay, required_filter=false")
    // 缺少时间绑定（2.2 时间绑定列）时不静默套默认角色，保留占位符由调用方按设计补齐。
    const missingTime = renderSkeleton({
      templateId: "etl-dwd-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_order_detail_d",
      database: "olist_dwd",
      layer: "dwd",
      metric: { entityId: "metric:m1", code: "m1", computation: { kind: "agg", fn: "sum", fromField: ["t/a"] } },
    }, "hive")
    expect(missingTime.content).toContain("-- @metric-time: field=<column>, grain=<grain>, role=<role>, required_filter=<required_filter>")
    expect(skeleton.content).toContain("-- @metric-drillable: olist_dim.dim_olist_customer.customer_state")
    // 列形式 @metric 块必须紧邻输出列：@metric → @metric-time → @metric-drillable → 输出项；同列不再写 @metric-use。
    expect(skeleton.content).toMatch(/-- @metric: olist_m01_gmv\n\s+-- @metric-time: [^\n]+\n\s+-- @metric-drillable: olist_dim\.dim_olist_customer\.customer_state\n\s+sum\(pay_amt\) AS metric_value,/)
    expect(skeleton.content).not.toContain("-- @metric-use: olist_m01_gmv column=metric_value")
    expect(skeleton.content).not.toContain("@metric-binding")
    expect(staticLint(skeleton.content)).toEqual([])
  })

  it("组件形式骨架将 @metric 组件锚点与子锚点、@metric-use 按文件头顺序渲染", () => {
    const skeleton = renderSkeleton({
      templateId: "etl-dws-hive-sql",
      baseline: 12,
      targetTable: "dws_olist_trade_d",
      database: "olist_dws",
      layer: "dws",
      metric: {
        entityId: "metric:olist_m07_aov",
        code: "olist_m07_aov",
        computation: { kind: "expr", formula: "gmv / valid_order_cnt" },
        sourceTable: "dws_olist_trade_d",
        metricTime: { field: "order_date", grain: "day", role: "order" },
        drillable: ["olist_dim.dim_olist_customer.customer_state"],
      },
    }, "hive")
    const metricIdx = skeleton.content.indexOf("-- @metric: olist_m07_aov numerator=<numerator_col> denominator=<denominator_col>")
    const timeIdx = skeleton.content.indexOf("-- @metric-time:", metricIdx)
    const drillIdx = skeleton.content.indexOf("-- @metric-drillable: olist_dim.dim_olist_customer.customer_state", metricIdx)
    const useIdx = skeleton.content.indexOf("-- @metric-use: olist_m07_aov numerator=<numerator_col> denominator=<denominator_col>", metricIdx)
    const insertIdx = skeleton.content.indexOf("INSERT OVERWRITE TABLE")
    expect(metricIdx).toBeGreaterThanOrEqual(0)
    expect(timeIdx).toBeGreaterThan(metricIdx)
    expect(drillIdx).toBeGreaterThan(timeIdx)
    expect(useIdx).toBeGreaterThan(drillIdx)
    expect(insertIdx).toBeGreaterThan(useIdx)
  })

  it("质检骨架 @quality 含 target 与 METRIC_CONSISTENCY metricRef", () => {
    const dq = renderSkeleton({
      templateId: "dq-job-hive",
      baseline: 12,
      targetTable: "dwd_order",
      database: "olist_dwd",
      layer: "dwd",
      qualityRules: [
        { entityId: "quality:q01", ruleCode: "q01", ruleType: "METRIC_CONSISTENCY", metricRef: "olist_m01_gmv", column: "order_id" },
      ],
    }, "hive")
    expect(dq.content).toContain("-- @quality: q01 type=METRIC_CONSISTENCY target=olist_dwd.dwd_order fields=order_id metricRef=olist_m01_gmv")
    expect(staticLint(dq.content)).toEqual([])
  })

  it("staticLint 校验 @metric-time grain / @cleaning version / @quality target 与 ETL @entity+@layer", () => {
    const componentHeader = "-- @metric: m_rate numerator=a denominator=b\n"
    expect(staticLint(`${componentHeader}-- @metric-time: field=pay_time, grain=minute, role=pay, required_filter=false\nSELECT 1`).length).toBe(0)
    expect(staticLint(`${componentHeader}-- @metric-time: field=pay_time, grain=second, role=pay, required_filter=false\nSELECT 1`).some((issue) => issue.message.includes("grain"))).toBe(true)
    expect(staticLint("-- @cleaning: c action=dedupe version=v1.2 target=row\nSELECT ROW_NUMBER() OVER () AS rn").length).toBe(0)
    expect(staticLint("-- @cleaning: c action=dedupe version=1 target=row\nSELECT ROW_NUMBER() OVER () AS rn").some((issue) => issue.message.includes("version"))).toBe(true)
    expect(staticLint("-- @quality: q type=NOT_NULL target=olist_dwd.dwd_order fields=order_id\nSELECT 1").length).toBe(0)
    expect(staticLint("-- @quality: q type=NOT_NULL target=dwd_order fields=order_id\nSELECT 1").some((issue) => issue.message.includes("target"))).toBe(true)
    expect(staticLint("-- @segment header\n-- @publish: 1\n-- @entity: olist_dwd.dwd_order\n-- @layer: dwd\nSELECT 1").length).toBe(0)
    expect(staticLint("-- @segment header\n-- @publish: 1\n-- @entity: olist_dwd.dwd_order（dwd）\nSELECT 1").some((issue) => issue.message.includes("@layer"))).toBe(true)
    expect(staticLint("-- @metric-binding: m target=x\nSELECT 1").some((issue) => issue.message.includes("legacy"))).toBe(true)
  })

  it("staticLint 校验列形式 @metric / @metric-use 紧邻 SELECT 输出项（ANCHOR_PLACEMENT_INVALID 前移）", () => {
    const time = "-- @metric-time: field=pay_time, grain=day, role=pay, required_filter=false"
    const drillable = "-- @metric-drillable: olist_dwd.dwd_order.pay_time"
    const valid = [
      "INSERT OVERWRITE TABLE olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT",
      "  -- @metric: m_gmv",
      `  ${time}`,
      `  ${drillable}`,
      "  SUM(pay_amt) AS gmv,",
      "  -- @metric-use: m_other column=other_amt",
      "  SUM(other_amt) AS other_amt",
      "FROM olist_dwd.dwd_order",
      "WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(valid)).toEqual([])

    // @metric-use 与输出列之间有空行 → 报错
    const useWithBlank = valid.replace("  -- @metric-use: m_other column=other_amt\n", "  -- @metric-use: m_other column=other_amt\n\n")
    expect(staticLint(useWithBlank).some((issue) => issue.message.includes("@metric-use 列形式必须紧邻"))).toBe(true)

    // @metric 与 @metric-use 同列堆叠：@metric 块被其他锚点隔断
    const stacked = [
      "SELECT",
      "  -- @metric: m1",
      `  ${time}`,
      "  -- @metric-use: m1 column=c1",
      "  SUM(x) AS c1",
      "FROM t;",
    ].join("\n")
    expect(staticLint(stacked).some((issue) => issue.message.includes("@metric 列形式必须紧邻"))).toBe(true)

    // 列形式锚点位于文件头（首个 SQL 之前）→ 报错
    const inHeader = ["-- @metric-use: m1 column=c1", "SELECT", "  SUM(x) AS c1", "FROM t;"].join("\n")
    expect(staticLint(inHeader).some((issue) => issue.message.includes("@metric-use 列形式必须紧邻"))).toBe(true)

    // 孤立 @metric-time（不在 @metric 块内）→ 报错
    expect(staticLint(`${time}\nSELECT 1`).some((issue) => issue.message.includes("必须位于 @metric 锚点块内"))).toBe(true)
  })
})

describe("deriveDependencies", () => {
  it("匹配工作区 @entity 并拼完整任务名；缺部署环境按作业名兜底；缺项目编码返回 unresolved", () => {
    const root = fs.mkdtempSync(path.join(tmp, "dep-"))
    fs.mkdirSync(path.join(root, "sql/hive/dwd"), { recursive: true })
    fs.writeFileSync(path.join(root, "sql/hive/dwd/dwd_order.sql"), "-- @entity: dwd_order（dwd）\nSELECT 1;\n", "utf8")
    const withContext = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"], projectCode: "olist", deployEnv: "prod" })
    expect(withContext.dependencies).toEqual(["olist.olist_hive_dwd_prod_dwd_order"])
    expect(withContext.unresolved).toEqual([])
    const noContext = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"] })
    expect(noContext.dependencies).toEqual([])
    expect(noContext.unresolved).toEqual(["dwd_order"])
    expect(noContext.reason).toContain("项目编码")
    expect(noContext.reason).not.toContain("deployEnv（部署环境）")
    // 真实 code 会话默认只有 projectCode：输出环境无关的 {项目编码}.{作业名}，避免 @依赖 恒为空
    const noEnv = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"], projectCode: "olist" })
    expect(noEnv.dependencies).toEqual(["olist.dwd_order"])
    expect(noEnv.unresolved).toEqual([])
    expect(noEnv.reason).toBeUndefined()
    const selfDep = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"], targetTable: "dwd_order", projectCode: "olist", deployEnv: "prod" })
    expect(selfDep.dependencies).toEqual([])
    expect(selfDep.unresolved).toEqual([])
  })

  it("匹配 Java/Scala @entity（按 package 拼中段）、sqls 扫描与无法拼名归入 unresolved", () => {
    const root = fs.mkdtempSync(path.join(tmp, "dep-jvm-"))
    fs.mkdirSync(path.join(root, "spark-app/src/main/scala/com/dataforge/ods/olist/job"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "spark-app/src/main/scala/com/dataforge/ods/olist/job/OrdersJob.scala"),
      "// @entity: ods_olist_orders（ods）\npackage com.dataforge.ods.olist.job\nobject OrdersJob {}\n",
      "utf8",
    )
    fs.mkdirSync(path.join(root, "sqls/dim"), { recursive: true })
    fs.writeFileSync(path.join(root, "sqls/dim/dim_customer.sql"), "-- @entity: dim_customer（dim）\nSELECT 1;\n", "utf8")
    // 无 package 的 Java 产物匹配到上游，但拼不出完整任务名 → 归入 unresolved
    fs.mkdirSync(path.join(root, "spark-app/src/main/java/com/dataforge/dwd"), { recursive: true })
    fs.writeFileSync(
      path.join(root, "spark-app/src/main/java/com/dataforge/dwd/Bad.java"),
      "// @entity: dwd_bad\npublic class Bad {}\n",
      "utf8",
    )
    const result = deriveDependencies({
      workspaceRoot: root,
      upstreamTables: ["ods_olist_orders", "dim_customer", "dwd_bad"],
      projectCode: "olist",
      deployEnv: "prod",
    })
    expect(result.dependencies.sort()).toEqual([
      "olist.olist_dim_prod_dim_customer",
      "olist.olist_ods_olist_job_prod_OrdersJob",
    ])
    expect(result.unresolved).toEqual(["dwd_bad"])
  })

  it("上游产物尚未落盘时按 tableMappings 合成非 ODS 任务引用；ODS 源表不合成", () => {
    const root = fs.mkdtempSync(path.join(tmp, "dep-synth-"))
    const mappings = [
      { layer: "ods", database: "olist_ods", table: "ods_olist_orders", engine: "hive" },
      { layer: "dwd", database: "olist_dwd", table: "olist_dwd.dwd_order", engine: "hive" },
    ]
    const withEnv = deriveDependencies({
      workspaceRoot: root,
      upstreamTables: ["olist_dwd.dwd_order", "olist_ods.ods_olist_orders"],
      targetTable: "olist_dws.dws_summary",
      projectCode: "olist",
      deployEnv: "prod",
      mappings,
    })
    expect(withEnv.dependencies).toEqual(["olist.olist_hive_olist_dwd_prod_dwd_order"])
    expect(withEnv.unresolved).toEqual(["olist_ods.ods_olist_orders"])
    const noEnv = deriveDependencies({
      workspaceRoot: root,
      upstreamTables: ["olist_dwd.dwd_order"],
      targetTable: "olist_dws.dws_summary",
      projectCode: "olist",
      mappings,
    })
    expect(noEnv.dependencies).toEqual(["olist.dwd_order"])
  })

  it("deriveDependenciesForFile 从 @entity / @quality target 与设计文档 tableMappings 推导", () => {
    const root = fs.mkdtempSync(path.join(tmp, "dep-file-"))
    fs.mkdirSync(path.join(root, "docs/DEPF"), { recursive: true })
    const model = emptyDesignDocModel()
    model.design = {
      layers: [{ code: "dwd" }, { code: "dws" }],
      tableMappings: [
        { code: "TM_F_DWD", layer: "dwd", database: "olist_dwd", table: "dwd_depf_order", engine: "hive", materializes: [] },
        { code: "TM_F_DWS", layer: "dws", database: "olist_dws", table: "dws_depf_summary", engine: "hive", materializes: [], sources: ["olist_dwd.dwd_depf_order"] },
      ],
    }
    fs.writeFileSync(path.join(root, "docs/DEPF/DEPF_数仓设计.md"), createDocumentFromDesignDocModel(model, "DEPF"), "utf8")
    const etl = deriveDependenciesForFile({
      workspaceRoot: root,
      file: "sql/hive/olist_dws/dws_depf_summary.sql",
      content: "-- @entity: olist_dws.dws_depf_summary\nSELECT 1;",
      projectCode: "olist",
      deployEnv: "prod",
    })
    expect(etl.isQuality).toBe(false)
    expect(etl.dependencies).toEqual(["olist.olist_hive_olist_dwd_prod_dwd_depf_order"])
    const quality = deriveDependenciesForFile({
      workspaceRoot: root,
      file: "sql/hive/olist_quality/q_depf.sql",
      content: "-- @quality: q_depf type=NOT_NULL target=olist_dwd.dwd_depf_order fields=order_id\nSELECT 1;",
      projectCode: "olist",
      deployEnv: "prod",
    })
    expect(quality.isQuality).toBe(true)
    expect(quality.dependencies).toEqual(["olist.olist_hive_olist_dwd_prod_dwd_depf_order"])
  })

  it("同名表跨目录产物全部匹配（hive/doris）", () => {
    const root = fs.mkdtempSync(path.join(tmp, "dep-same-"))
    for (const engine of ["hive", "doris"]) {
      fs.mkdirSync(path.join(root, `sql/${engine}/dwd`), { recursive: true })
      fs.writeFileSync(path.join(root, `sql/${engine}/dwd/dwd_order.sql`), "-- @entity: dwd_order（dwd）\nSELECT 1;\n", "utf8")
    }
    const result = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"], projectCode: "olist", deployEnv: "prod" })
    expect(result.dependencies.sort()).toEqual([
      "olist.olist_doris_dwd_prod_dwd_order",
      "olist.olist_hive_dwd_prod_dwd_order",
    ])
  })
})

describe("staticLint 多语句 ETL 写模式与目标校验（P2）", () => {
  const header = [
    "-- @segment header",
    "-- @publish: 1",
    "-- @entity: olist_dwd.dwd_order",
    "-- @layer: dwd",
  ].join("\n")

  it("同文件多条 INSERT INTO（APPEND）同一目标表且目标在 @entity 内时允许", () => {
    const sql = [
      header,
      "INSERT INTO olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';",
      "INSERT INTO TABLE olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_order_items WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(sql)).toEqual([])
  })

  it("多条 INSERT OVERWRITE 或 OVERWRITE/INSERT INTO 混用同一目标表报 DEPENDENCY_MULTIPLE_PRODUCERS", () => {
    const twoOverwrite = [
      header,
      "INSERT OVERWRITE TABLE olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';",
      "INSERT OVERWRITE TABLE olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_order_items WHERE dt = '${dt}';",
    ].join("\n")
    const overwriteIssues = staticLint(twoOverwrite)
    expect(overwriteIssues.some(issue => issue.message.includes("DEPENDENCY_MULTIPLE_PRODUCERS"))).toBe(true)

    const mixed = [
      header,
      "INSERT OVERWRITE TABLE olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';",
      "INSERT INTO olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_order_items WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(mixed).some(issue => issue.message.includes("DEPENDENCY_MULTIPLE_PRODUCERS"))).toBe(true)
  })

  it("多语句目标表不在 @entity 主目标表集合内报 ETL_ENTITY_TARGET_MISMATCH；多 @entity 声明允许", () => {
    const mismatch = [
      header,
      "INSERT INTO olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';",
      "INSERT INTO olist_dwd.dwd_other PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_order_items WHERE dt = '${dt}';",
    ].join("\n")
    const issues = staticLint(mismatch)
    expect(issues.some(issue => issue.message.includes("ETL_ENTITY_TARGET_MISMATCH") && issue.message.includes("olist_dwd.dwd_other"))).toBe(true)

    const multiEntity = [
      "-- @segment header",
      "-- @publish: 1",
      "-- @entity: olist_dwd.dwd_order",
      "-- @entity: olist_dwd.dwd_other",
      "-- @layer: dwd",
      "INSERT INTO olist_dwd.dwd_order PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';",
      "INSERT INTO olist_dwd.dwd_other PARTITION (dt = '${dt}')",
      "SELECT order_id FROM olist_ods.olist_order_items WHERE dt = '${dt}';",
    ].join("\n")
    expect(staticLint(multiEntity).some(issue => issue.message.includes("ETL_ENTITY_TARGET_MISMATCH"))).toBe(false)
  })

  it("禁止混入 UPDATE/DELETE/MERGE/TRUNCATE 等 DML 写操作与 DDL", () => {
    for (const writeSql of [
      "UPDATE olist_dwd.dwd_order SET order_id = 'x' WHERE dt = '${dt}';",
      "DELETE FROM olist_dwd.dwd_order WHERE dt = '${dt}';",
      "MERGE INTO olist_dwd.dwd_order t USING src s ON t.id = s.id;",
      "TRUNCATE TABLE olist_dwd.dwd_order;",
    ]) {
      const sql = [header, "INSERT INTO olist_dwd.dwd_order SELECT order_id FROM olist_ods.olist_orders WHERE dt = '${dt}';", writeSql].join("\n")
      expect(staticLint(sql).some(issue => issue.message.includes("禁止写操作")), writeSql).toBe(true)
    }
    const ddl = [header, "INSERT INTO olist_dwd.dwd_order SELECT order_id FROM olist_ods.olist_orders;", "CREATE TABLE olist_dwd.dwd_x (id STRING);"].join("\n")
    expect(staticLint(ddl).some(issue => issue.message.includes("不生成 DDL"))).toBe(true)
  })
})
