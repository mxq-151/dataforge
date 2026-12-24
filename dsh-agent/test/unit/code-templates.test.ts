import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { jvmEntryClassName, renderSchedulingHeader, renderSkeleton } from "../../src/core/code/templates"
import { parseSchedulingHeader, validateSchedulingHeader } from "../../src/core/code/scheduling-header"
import { staticLint } from "../../src/core/code/sandbox"
import { deriveDependencies } from "../../src/core/code/dependencies"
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
    expect(skeleton.file).toBe("sql/hive/dwd/dwd_olist_order_detail_d.sql")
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
    expect(skeleton.content).toContain("-- @entity: dwd_olist_prod.dwd_olist_order_detail_d（dwd）")
  })

  it("带库前缀的目标表路径去库前缀，layer 覆盖同时作用于路径/package/@entity", () => {
    const etl = renderSkeleton({
      templateId: "etl-dwd-hive-sql",
      baseline: 12,
      targetTable: "dwd_olist_prod.dwd_olist_order_detail_d",
      database: "dwd_olist_prod",
      layer: "dwd",
    }, "hive")
    expect(etl.file).toBe("sql/hive/dwd/dwd_olist_order_detail_d.sql")
    expect(etl.content).toContain("-- @entity: dwd_olist_prod.dwd_olist_order_detail_d（dwd）")
    const jvm = renderSkeleton({
      templateId: "etl-dwd-spark-java",
      baseline: 12,
      targetTable: "dwd_olist_prod.dwd_olist_order_detail_d",
      layer: "dws",
    }, "spark")
    expect(jvm.file).toBe("spark-app/src/main/java/com/dataforge/dws/olist/job/OlistOrderDetailDJob.java")
    expect(jvm.content).toContain("package com.dataforge.dws.olist.job;")
    expect(jvm.content).toContain("// @entity: dwd_olist_prod.dwd_olist_order_detail_d（dws）")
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

  it("质检 SQL 骨架包含 dt 分区过滤、OR 条件括号与 duplicate_cnt", () => {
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
    expect(dq.content).toContain("WHERE dt = '${dt}' AND (pay_amt IS NULL OR TRIM(pay_amt) = '')")
    expect(dq.content).toContain("FROM dwd_olist_prod.dwd_order")
    expect(dq.content).toContain("WHERE dt = '${dt}'")
    expect(dq.content).toContain("COUNT(*) AS duplicate_cnt")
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

  it("旧行注释头不触发块代码头校验（兼容旧文件）", () => {
    const legacy = "-- @publish: 12\n-- @segment main\nSELECT 1;"
    expect(parseSchedulingHeader(legacy).style).toBe("line")
    expect(validateSchedulingHeader(legacy)).toEqual([])
  })

  it("强制块头、未使用变量、空白依赖与 SQL @数据源 必填", () => {
    expect(validateSchedulingHeader("-- @segment main\nSELECT 1;", "sql/hive/dwd/x.sql", { requireBlock: true })
      .map((issue) => issue.code)).toContain("VDS_GATE_HEADER_MISSING")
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

  it("块注释内 DDL/SELECT * 不误报；正文禁止 SELECT * 与无 LIMIT 的 ORDER BY", () => {
    const commented = "/*\n * CREATE TABLE x (a INT) SELECT * FROM y ORDER BY a\n */\nSELECT a FROM y;"
    expect(staticLint(commented)).toEqual([])
    expect(staticLint("SELECT * FROM y;").some((issue) => issue.message.includes("SELECT *"))).toBe(true)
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

describe("deriveDependencies", () => {
  it("匹配工作区 @entity 并拼完整任务名；缺上下文返回 unresolved", () => {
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
    const selfDep = deriveDependencies({ workspaceRoot: root, upstreamTables: ["dwd_order"], targetTable: "dwd_order", projectCode: "olist", deployEnv: "prod" })
    expect(selfDep.dependencies).toEqual([])
    expect(selfDep.unresolved).toEqual([])
  })
})
