import { describe, expect, it } from "vitest"
import {
  COMMON_CODE_PROMPT,
  buildEngineGuidance,
  normalizeCodeEngine,
  resolveEngineVariant,
} from "../../src/core/code/engine-specs"
import { buildDesignDelta } from "../../src/core/code/delta"
import { buildIncrementalPlan } from "../../src/core/code/incremental"
import { emptyDesignDocModel } from "../../src/core/design-doc-model/store"

describe("公共规范常驻 + 引擎片段动态注入", () => {
  it("公共提示词不内嵌单一引擎专属参数，明确要求消费 engineGuidance / delta / incrementalPlan", () => {
    expect(COMMON_CODE_PROMPT).toContain("engineGuidance")
    expect(COMMON_CODE_PROMPT).toContain("delta")
    expect(COMMON_CODE_PROMPT).toContain("incrementalPlan")
    for (const engineOnly of [
      "hive.merge.mapfiles",
      "spark.sql.adaptive.enabled",
      "spark.sql.shuffle.partitions",
      "SparkSession.builder()",
      "MAPJOIN(dim)",
    ]) {
      expect(COMMON_CODE_PROMPT).not.toContain(engineOnly)
    }
  })

  it("按引擎返回不同规范片段：hive / spark(SQL/JVM) / flink / 其他 SQL 引擎", () => {
    const hive = buildEngineGuidance("hive")!
    expect(hive.engine).toBe("hive")
    expect(hive.variants).toEqual(["sql"])
    expect(hive.rules).toContain("MAPJOIN(dim)")
    expect(hive.rules).toContain("hive.merge.mapfiles=true")
    expect(hive.rules).not.toContain("spark.sql.adaptive.enabled")
    expect(hive.rules).not.toContain("SparkSession")

    const sparkAll = buildEngineGuidance("spark")!
    expect(sparkAll.variants).toEqual(["sql", "jvm"])
    expect(sparkAll.rules).toContain("spark.sql.adaptive.enabled")
    expect(sparkAll.rules).toContain("SparkSession.builder()")
    expect(sparkAll.rules).not.toContain("hive.merge.mapfiles")

    const sparkSql = buildEngineGuidance("spark", "sql")!
    expect(sparkSql.variants).toEqual(["sql"])
    expect(sparkSql.rules).toContain("BROADCAST(dim)")
    expect(sparkSql.rules).not.toContain("SparkSession.builder()")

    const sparkJvm = buildEngineGuidance("spark", "jvm")!
    expect(sparkJvm.variants).toEqual(["jvm"])
    expect(sparkJvm.rules).toContain("SparkSession.builder()")
    expect(sparkJvm.rules).toContain("com.dataforge.<layer>")
    expect(sparkJvm.rules).toContain("broadcast(df)")

    const flinkJvm = buildEngineGuidance("flink", "jvm")!
    expect(flinkJvm.variants).toEqual(["jvm"])
    expect(flinkJvm.rules).toContain("checkpoint")
    expect(flinkJvm.rules).toContain("TTL")
    expect(flinkJvm.rules).toContain("禁止先提交 offset")
    expect(flinkJvm.rules).not.toContain("SparkSession")

    const flinkSql = buildEngineGuidance("flink", "sql")!
    expect(flinkSql.variants).toEqual(["sql"])
    expect(flinkSql.rules).toContain("Flink SQL")
    expect(flinkSql.rules).not.toContain("SparkSession")

    for (const engine of ["doris", "starrocks", "clickhouse", "mysql", "pg"]) {
      const guidance = buildEngineGuidance(engine)!
      expect(guidance.engine).toBe(engine)
      expect(guidance.variants).toEqual(["sql"])
      expect(guidance.rules).toContain("不套用 Hive/Spark")
      expect(guidance.rules).not.toContain("hive.merge.mapfiles")
      expect(guidance.rules).not.toContain("spark.sql.adaptive.enabled")
    }

    expect(buildEngineGuidance("unknown-engine")).toBeUndefined()
    expect(normalizeCodeEngine(" Hive ")).toBe("hive")
    expect(normalizeCodeEngine("oceanbase")).toBeUndefined()
  })

  it("模板/文件推断规范变体", () => {
    expect(resolveEngineVariant("etl-dwd-hive-sql", "sql/hive/dwd/x.sql")).toBe("sql")
    expect(resolveEngineVariant("etl-dwd-spark-java", "spark-app/src/main/java/X.java")).toBe("jvm")
    expect(resolveEngineVariant("etl-dwd-spark-python", "spark-app/src/main/python/x.py")).toBe("python")
    expect(resolveEngineVariant("dq-job-hive", "sql/hive/order_quality/x.sql")).toBe("sql")
    expect(resolveEngineVariant(undefined, "flink-app/src/main/scala/X.scala")).toBe("jvm")
  })
})

describe("设计模型增量摘要 buildDesignDelta", () => {
  it("无当前/基线模型（或无快照）时返回空摘要", () => {
    const empty = { hasChanges: false, metrics: [], cleaningRules: [], qualityRules: [], deliveryObjects: [], affectedTables: [] }
    expect(buildDesignDelta(undefined, undefined)).toEqual(empty)
    expect(buildDesignDelta(emptyDesignDocModel(), undefined)).toEqual(empty)
    expect(buildDesignDelta(undefined, emptyDesignDocModel())).toEqual(empty)
    const unchange = emptyDesignDocModel()
    unchange.indicators = [{ code: "metric_old", name: "旧指标", fields: { definition: "口径" } }]
    expect(buildDesignDelta(unchange, unchange)).toEqual(empty)
  })

  it("按 code 求差集（added/changed/removed）并映射受影响目标表", () => {
    const baseline = emptyDesignDocModel()
    baseline.indicators = [
      { code: "metric_old", name: "旧指标", fields: { definition: "旧口径" } },
      { code: "metric_changed", name: "改口径", fields: { definition: "旧定义" } },
    ]
    baseline.cleaningRules = [{ code: "r_changed", name: "改清洗", fields: { meaning: "旧" } }]
    baseline.qualityRules = [{ code: "q_removed", name: "删质检", fields: { meaning: "旧" } }]
    baseline.deliveryObjects = [{ code: "DLV_OLD", name: "旧交付", fields: {} }]
    const current = emptyDesignDocModel()
    current.indicators = [
      { code: "metric_new", name: "新指标", fields: {} },
      { code: "metric_old", name: "旧指标", fields: { definition: "旧口径" } },
      { code: "metric_changed", name: "改口径", fields: { definition: "新定义" } },
    ]
    current.cleaningRules = [{ code: "r_changed", name: "改清洗", fields: { meaning: "新" } }]
    current.qualityRules = []
    current.deliveryObjects = [
      { code: "DLV_OLD", name: "旧交付", fields: {} },
      { code: "DLV_ORDER", name: "订单交付", fields: {} },
    ]
    current.design = {
      layers: [{ code: "dwd" }],
      tableMappings: [{
        code: "M1", layer: "dwd", database: "dwd_olist_prod", table: "dwd_order", engine: "hive",
        materializes: ["metric_new"], deliveryCode: "DLV_ORDER",
      }],
      cleaningMappings: [{ ruleCode: "r_changed", targetTable: "dwd_order", targetLayer: "dwd" }],
      qualityMappings: [{ ruleCode: "q_removed", targetTable: "dwd_order" }],
    }
    const delta = buildDesignDelta(current, baseline)
    expect(delta.hasChanges).toBe(true)
    expect(delta.metrics).toEqual([
      { code: "metric_new", name: "新指标", status: "added" },
      { code: "metric_changed", name: "改口径", status: "changed" },
    ])
    expect(delta.cleaningRules).toEqual([{ code: "r_changed", name: "改清洗", status: "changed" }])
    expect(delta.qualityRules).toEqual([{ code: "q_removed", name: "删质检", status: "removed" }])
    expect(delta.deliveryObjects).toEqual([{ code: "DLV_ORDER", name: "订单交付", status: "added" }])
    expect(delta.affectedTables).toEqual([{
      layer: "dwd",
      database: "dwd_olist_prod",
      table: "dwd_order",
      engine: "hive",
      reasons: ["metric:metric_new", "delivery:DLV_ORDER", "cleaning:r_changed", "quality:q_removed"],
    }])
  })
})

describe("既有文件增量计划 buildIncrementalPlan", () => {
  const etlContent = [
    "/*",
    " * @备注: 目标表 dwd_olist_prod.dwd_order：测试",
    " * @引擎: hive",
    " * @依赖: 无",
    " * @程序参数: --dt ${dt}",
    " * @数据源: olist_hive_prod",
    " */",
    "-- @segment header",
    "-- @publish: 12",
    "-- @entity: dwd_olist_prod.dwd_order",
    "-- @layer: dwd",
    "-- @segment main",
    "-- @cleaning: r_old action=fill-missing version=v1 target=user_id",
    "-- @metric: metric_old",
    "INSERT OVERWRITE TABLE dwd_olist_prod.dwd_order PARTITION (dt = '${dt}')",
    "SELECT 1;",
  ].join("\n")

  it("ETL 既有文件列出缺失 cleaning/metric 与 INSERT 前插入位置", () => {
    const plan = buildIncrementalPlan({
      file: "sql/hive/olist_dwd/dwd_order.sql",
      content: etlContent,
      artifactKind: "etl",
      metrics: [{ code: "metric_old" }, { code: "metric_new" }],
      cleaning: [
        { code: "r_old", action: "fill-missing" },
        { code: "r_new", action: "fill-missing", targetField: "user_id", executionOrder: 10 },
      ],
    })
    expect(plan.upToDate).toBe(false)
    expect(plan.present.metricBindings).toEqual(["metric_old"])
    expect(plan.present.cleaningRules).toEqual(["r_old"])
    expect(plan.missing.metricBindings).toEqual(["metric_new"])
    expect(plan.missing.cleaningRules).toEqual(["r_new"])
    expect(plan.actions.map((action) => action.kind)).toEqual(["cleaning", "metric"])
    expect(plan.actions[0]?.anchor).toBe("-- @cleaning: r_new action=fill-missing version=v1 target=user_id")
    expect(plan.actions[0]?.insertBeforeLine).toBe(15)
    expect(plan.actions[1]?.anchor).toBe("-- @metric: metric_new")
    expect(plan.actions[1]?.insertBeforeLine).toBe(15)
    expect(plan.note).toContain("逆序")
  })

  it("期望锚点全部存在时 upToDate=true 且无 actions", () => {
    const plan = buildIncrementalPlan({
      file: "sql/hive/olist_dwd/dwd_order.sql",
      content: etlContent,
      artifactKind: "etl",
      metrics: [{ code: "metric_old" }],
      cleaning: [{ code: "r_old", action: "fill-missing" }],
    })
    expect(plan.upToDate).toBe(true)
    expect(plan.actions).toEqual([])
    expect(plan.note).toBeUndefined()
  })

  it("质检既有文件追加缺失 @quality 锚点到 main 段末尾（含 target 与 metricRef）", () => {
    const qualityContent = [
      "/*",
      " * @备注: 目标表 dwd_olist_prod.dwd_order：质检",
      " * @引擎: hive",
      " * @依赖: 无",
      " * @程序参数: --dt ${dt}",
      " * @数据源: olist_hive_prod",
      " */",
      "-- @segment header",
      "-- @publish: 12",
      "-- @note: 质检",
      "-- @segment main",
      "-- @quality: qr_old type=NOT_NULL target=dwd_olist_prod.dwd_order",
      "SELECT COUNT(*) AS abnormal_cnt FROM dwd_order WHERE dt = '${dt}' AND (pay_amt IS NULL OR TRIM(pay_amt) = '');",
    ].join("\n")
    const plan = buildIncrementalPlan({
      file: "sql/hive/order_quality/dwd_order.sql",
      content: qualityContent,
      artifactKind: "quality",
      quality: [
        { code: "qr_old", type: "NOT_NULL" },
        { code: "qr_new", type: "METRIC_CONSISTENCY", targetTable: "dwd_olist_prod.dwd_order", metricRef: "metric_gmv" },
      ],
    })
    expect(plan.upToDate).toBe(false)
    expect(plan.missing.qualityRules).toEqual(["qr_new"])
    expect(plan.actions).toHaveLength(1)
    expect(plan.actions[0]).toMatchObject({
      kind: "quality",
      code: "qr_new",
      anchor: "-- @quality: qr_new type=METRIC_CONSISTENCY target=dwd_olist_prod.dwd_order metricRef=metric_gmv",
    })
    expect(plan.actions[0]?.insertBeforeLine).toBeGreaterThan(11)
  })

  it("JVM 已有文件使用 // 注释前缀", () => {
    const javaContent = [
      "/*",
      " * @备注: 目标表 dws_olist_prod.dws_order：汇总",
      " * @引擎: spark",
      " * @依赖: 无",
      " * @程序参数: 无",
      " * @数据源: 无",
      " */",
      "// @segment main",
      "// @metric: metric_old",
      "package com.dataforge.dws.olist.job;",
      "public class OrderJob { public static void main(String[] args) {} }",
    ].join("\n")
    const plan = buildIncrementalPlan({
      file: "spark-app/src/main/java/com/dataforge/dws/olist/job/OrderJob.java",
      content: javaContent,
      artifactKind: "etl",
      metrics: [{ code: "metric_new" }],
    })
    expect(plan.missing.metricBindings).toEqual(["metric_new"])
    expect(plan.actions[0]?.anchor).toBe("// @metric: metric_new")
  })
})
