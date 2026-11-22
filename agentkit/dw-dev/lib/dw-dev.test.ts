/**
 * dw-dev 确定性单测（设计文档核心判定点）。
 * 只测纯函数与落盘状态机；不依赖网络、JDK、集群。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { statePath } from "./constants"
import { parseDdl, checkDdl, parseDdlPath } from "./ddl"
import { buildDdl, buildScheduling } from "./templates"
import { lintFile, parseHeader } from "./header"
import {
  backfillMetrics,
  ddlPathOf,
  expectedArtifacts,
  normalizeType,
  validateContract,
  validateMetricBindings,
} from "./contract"
import { lintDdlFile } from "./ddl"
import { checkQuality, evaluateTable } from "./quality"
import { checkSql } from "./sql"
import { checkDependencies } from "./deps"
import { buildDocs } from "./docs"
import {
  initRun,
  startStage,
  finishStage,
  getRun,
  reopenContract,
  reviewRun,
  registerArtifact,
  setExpected,
  checkExpected,
  usageSummary,
  recordUsage,
  budgetStatus,
  isContractFrozen,
} from "./state"
import { formatCheckTable, registerTask, reserveColumn, reserveDomain, reserveMetric, reserveTable, toCamel } from "./registry"
import { stringifyYaml, parseYaml } from "./yaml"
import type { Contract, MetricsFile } from "./schema"
import { isDwdContractFrozen, codeWriteViolation } from "../../shared/plugin/guard"

const temps: string[] = []

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-dev-"))
  temps.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function contractFixture(): Contract {
  const fqn = "dw.dws.dws_trade_order_agg_1d"
  return {
    run_id: "r1",
    tables: [
      {
        fqn,
        cn_name: "交易域订单日汇总",
        layer: "dws",
        domain: "trade",
        period: "1d",
        physical_engine: "hive",
        replicas: ["doris"],
        external: false,
        partition_spec: { columns: ["dt"], type: "string", format: "yyyy-MM-dd" },
        grain: ["dt", "region_id"],
        columns: [
          { fqn: `${fqn}.dt`, type: "string", partition: true, cn_name: "日期分区" },
          { fqn: `${fqn}.region_id`, type: "string", cn_name: "地区", comment: "收货地区" },
          {
            fqn: `${fqn}.gmv_amt`,
            type: "decimal(18,2)",
            binding: "output",
            metric_codes: ["M_TRADE_ORDER_GMV_D"],
            cn_name: "成交金额",
            comment: "支付成功且未全额退款的订单金额之和",
            source_fqn: "dw.dwd.dwd_trade_order_detail_df.pay_amt",
          },
          { fqn: `${fqn}.etl_time`, type: "datetime", cn_name: "加工时间" },
          { fqn: `${fqn}.etl_source`, type: "string", cn_name: "来源系统" },
        ],
        audit_columns: ["etl_time", "etl_source"],
        quality_rules: [
          { rule_type: "pk_unique", params: { keys: ["dt", "region_id"] } },
          { rule_type: "row_count_fluctuation", params: { days: 7 }, threshold: 0.5 },
        ],
        sources: ["dw.dwd.dwd_trade_order_detail_df"],
        produced_by: "dw_project.dws_trade_order_agg_1d",
      },
    ],
    metrics: [
      {
        metric_code: "M_TRADE_ORDER_GMV_D",
        output_table: fqn,
        output_columns: [`${fqn}.dt`, `${fqn}.gmv_amt`],
      },
    ],
  }
}

function metricsFixture(): MetricsFile {
  return {
    metrics: [
      {
        metric_code: "M_TRADE_ORDER_GMV_D",
        metric_name: "交易订单成交金额（日）",
        domain: "trade",
        business_process: "下单支付",
        caliber: "支付成功且未全额退款的订单金额之和",
        formula: "SUM(pay_amt) WHERE pay_status='PAID' AND refund_status<>'FULL'",
        grain: "day",
        dimensions: ["dt", "region_id"],
        output_table: "dw.dws.dws_trade_order_agg_1d",
        output_columns: ["dw.dws.dws_trade_order_agg_1d.dt", "dw.dws.dws_trade_order_agg_1d.gmv_amt"],
        source_tables: ["dw.dwd.dwd_trade_order_detail_df"],
      },
    ],
  }
}

describe("yaml", () => {
  it("roundtrip 支持嵌套映射/对象数组/标量数组", () => {
    const value = {
      run_id: "r1",
      requirements: [
        {
          id: "REQ-1",
          owner: "交易",
          acceptance: ["T+1", "可复算"],
          business_objects: [{ short_name: "order_detail", definition: "订单明细" }],
          metrics: [],
        },
      ],
    }
    expect(parseYaml(stringifyYaml(value))).toEqual(value)
  })
})

describe("registry", () => {
  it("reserve domain/table/column，并拒绝同 FQN 不同义", () => {
    const root = tempRoot()
    reserveDomain(root, { domain: "trade", definition: "交易域" })
    const table = reserveTable(root, {
      fqn: "dw.dws.dws_trade_order_agg_1d",
      definition: "交易域订单日汇总",
    })
    expect(table.fqn).toBe("dw.dws.dws_trade_order_agg_1d")
    expect(() =>
      reserveTable(root, { fqn: "dw.dws.dws_trade_order_agg_1d", definition: "另一个定义" }),
    ).toThrow(/N02/)
    reserveColumn(root, {
      tableFqn: table.fqn,
      column: "gmv_amt",
      definition: "成交金额",
      dataType: "decimal(18,2)",
    })
    expect(() =>
      reserveColumn(root, {
        tableFqn: table.fqn,
        column: "gmv_amt",
        definition: "退款金额",
        dataType: "decimal(18,2)",
      }),
    ).toThrow(/N02/)
    expect(toCamel("dws_trade_order_agg_1d")).toBe("DwsTradeOrderAgg1d")
  })

  it("domain 未登记时拒绝建表；指标编码格式强校验", () => {
    const root = tempRoot()
    expect(() =>
      reserveTable(root, { fqn: "dw.dwd.dwd_trade_order_df", definition: "订单明细" }),
    ).toThrow(/N07/)
    reserveDomain(root, { domain: "trade", definition: "交易域" })
    expect(() =>
      reserveMetric(root, {
        metricCode: "m_trade_order_gmv",
        metricName: "GMV",
        domain: "trade",
        definition: "成交金额",
      }),
    ).toThrow(/N05/)
    const metric = reserveMetric(root, {
      metricCode: "M_TRADE_ORDER_GMV_D",
      metricName: "GMV",
      domain: "trade",
      definition: "成交金额",
    })
    expect(metric.metricCode).toBe("M_TRADE_ORDER_GMV_D")
  })

  it("表名 B1/B2 正则", () => {
    expect(formatCheckTable("dws_trade_order_agg_1d")).toHaveLength(0)
    expect(formatCheckTable("dws_trade_order_agg")).toHaveLength(1)
    expect(formatCheckTable("ods_log_server_di")).toHaveLength(0)
    expect(formatCheckTable("dim_user_df")).toHaveLength(0)
  })
})

describe("contract", () => {
  it("合法契约无 blocker；缺审计列/period 错/双 output 绑定会拦截", () => {
    const contract = contractFixture()
    const okFindings = validateContract(contract, { metrics: metricsFixture() })
    expect(okFindings.filter((item) => item.level === "blocker")).toEqual([])

    const noAudit = structuredClone(contract)
    noAudit.tables[0].columns = noAudit.tables[0].columns.filter((column) => !column.fqn.endsWith("etl_time"))
    expect(
      validateContract(noAudit).some((item) => item.code === "C05_CONTRACT_AUDIT"),
    ).toBe(true)

    const wrongPeriod = structuredClone(contract)
    wrongPeriod.tables[0].period = "7d"
    expect(validateContract(wrongPeriod).some((item) => item.code === "C03_CONTRACT_PERIOD")).toBe(true)

    const twoOutputs = structuredClone(contract)
    twoOutputs.tables[0].columns.push({
      fqn: "dw.dws.dws_trade_order_agg_1d.gmv_amt_copy",
      type: "decimal(18,2)",
      binding: "output",
      metric_codes: ["M_TRADE_ORDER_GMV_D"],
    })
    expect(validateContract(twoOutputs).some((item) => item.code === "C06_CONTRACT_BINDING")).toBe(true)
  })

  it("期望产物覆盖主引擎 + 副本 + 代码 + DQC + 调度", () => {
    const items = expectedArtifacts(contractFixture())
    const paths = items.map((item) => item.path)
    expect(paths).toContain("ddl/hive/dws/dws.dws_trade_order_agg_1d.sql")
    expect(paths).toContain("ddl/doris/dws/dws.dws_trade_order_agg_1d.sql")
    expect(paths).toContain("code/sql/dws/trade/dws_trade_order_agg_1d.sql")
    expect(paths).toContain("code/sql/dws/trade/dws_trade_order_agg_1d_dqc.sql")
    expect(paths).toContain("scheduling/dws_trade_order_agg_1d.yaml")
    expect(paths).toContain("scheduling/dws_trade_order_agg_1d_dqc.yaml")
    expect(ddlPathOf(contractFixture().tables[0], "doris")).toBe("ddl/doris/dws/dws.dws_trade_order_agg_1d.sql")
  })

  it("回填 metrics 的 output 绑定", () => {
    const metrics = metricsFixture()
    metrics.metrics[0].output_table = undefined
    metrics.metrics[0].output_columns = []
    const result = backfillMetrics(metrics, contractFixture())
    expect(result.metrics.metrics[0].output_table).toBe("dw.dws.dws_trade_order_agg_1d")
    expect(result.metrics.metrics[0].output_columns).toHaveLength(2)
    expect(result.findings).toEqual([])
  })

  it("B6：filter/scenario 必须随指标进入契约", () => {
    const contract = contractFixture()
    const metrics = metricsFixture()
    metrics.metrics[0].filter = "pay_status='PAID'"
    metrics.metrics[0].scenario = "经营日报"

    let findings = validateMetricBindings(contract, metrics)
    expect(findings.some((item) => item.rule === "filter 对齐")).toBe(true)
    expect(findings.some((item) => item.rule === "scenario 对齐")).toBe(true)

    contract.metrics![0].filter = "pay_status='PAID'"
    contract.metrics![0].scenario = "经营日报"
    findings = validateMetricBindings(contract, metrics)
    expect(findings.some((item) => /filter|scenario/.test(item.rule))).toBe(false)
  })
})

describe("header", () => {
  const root = (): string => {
    const dir = tempRoot()
    fs.mkdirSync(path.join(dir, "code/sql/dws/trade"), { recursive: true })
    reserveDomain(dir, { domain: "trade", definition: "交易域" })
    reserveMetric(dir, {
      metricCode: "M_TRADE_ORDER_GMV_D",
      metricName: "GMV",
      domain: "trade",
      definition: "成交金额",
    })
    return dir
  }

  const valid = `/*
 * @备注: 计算 DWS 交易域订单日汇总
 * @引擎: kyuubi
 * @依赖: 无
 * @程序参数: --day \${day}
 * @数据源: dw_hive
 * @指标编码: M_TRADE_ORDER_GMV_D
 * @产出表: dw.dws.dws_trade_order_agg_1d
 */
INSERT OVERWRITE TABLE dw.dws.dws_trade_order_agg_1d PARTITION (dt = '\${day}')
SELECT dt, region_id, SUM(gmv_amt) AS gmv_amt FROM dw.dwd.dwd_trade_order_detail_df GROUP BY dt, region_id;
`

  it("解析必填键与续行", () => {
    const parsed = parseHeader(valid, "a.sql")
    expect(parsed.keys["@引擎"]).toBeUndefined()
    expect(parsed.keys["引擎"]).toBe("kyuubi")
    expect(parsed.keys["产出表"]).toBe("dw.dws.dws_trade_order_agg_1d")
  })

  it("缺键/使用行注释/$[ 均拦截", () => {
    const dir = root()
    const file = path.join(dir, "code/sql/dws/trade/dws_trade_order_agg_1d.sql")
    fs.writeFileSync(file, valid)
    const report = lintFile({ root: dir, file, contract: contractFixture() })
    expect(report.passed).toBe(true)

    const missing = valid.replace(" * @数据源: dw_hive\n", "")
    fs.writeFileSync(file, missing)
    expect(lintFile({ root: dir, file, contract: contractFixture() }).passed).toBe(false)

    const badVar = valid.replace("SELECT dt", "SELECT dt, '$[yyyyMMdd-1]' AS bad")
    fs.writeFileSync(file, badVar)
    expect(
      lintFile({ root: dir, file, contract: contractFixture() }).issues.some((issue) => issue.rule.includes("$[")),
    ).toBe(true)

    const lineComment = valid.replace("/*", "-- fake header\n/*")
    fs.writeFileSync(file, lineComment)
    expect(lintFile({ root: dir, file, contract: contractFixture() }).passed).toBe(false)
  })
})

describe("ddl", () => {
  it("三种引擎生成的 DDL 与契约一致", () => {
    for (const engine of ["hive", "doris", "clickhouse"]) {
      const ddl = buildDdl(contractFixture().tables[0], engine)
      const parsed = parseDdl(ddl)
      const findings = checkDdl(parsed, contractFixture().tables[0], engine, `ddl/${engine}/x.sql`)
      expect(findings.filter((item) => item.level === "blocker"), `${engine}: ${JSON.stringify(findings)}`).toEqual([])
    }
  })

  it("类型/注释不一致会拦截，路径解析正确", () => {
    const ddl = buildDdl(contractFixture().tables[0], "hive").replace("gmv_amt decimal(18,2)", "gmv_amt bigint")
    const parsed = parseDdl(ddl)
    const findings = checkDdl(parsed, contractFixture().tables[0], "hive", "ddl/hive/dws/x.sql")
    expect(findings.some((item) => item.code === "D04_DDL_TYPE")).toBe(true)
    expect(parseDdlPath("ddl/doris/dws/dws.dws_trade_order_agg_1d.sql")?.engine).toBe("doris")
    expect(normalizeType("DECIMAL(18, 2)")).toBe("decimal(18,2)")
  })

  it("lintDdlFile 校验文件名与契约", () => {
    const dir = tempRoot()
    const file = path.join(dir, "ddl/hive/dws/dws.dws_trade_order_agg_1d.sql")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, buildDdl(contractFixture().tables[0], "hive"))
    expect(lintDdlFile(dir, "ddl/hive/dws/dws.dws_trade_order_agg_1d.sql", contractFixture())).toEqual([])
  })
})

describe("sql", () => {
  it("SELECT *、GROUP BY 与 grain 不一致、契约外字段", () => {
    const table = contractFixture().tables[0]
    const bad = `SELECT * FROM dw.dws.dws_trade_order_agg_1d
INSERT OVERWRITE TABLE dw.dws.dws_trade_order_agg_1d PARTITION (dt='\${day}')
SELECT dt, SUM(gmv_amt) FROM dw.dws.dws_trade_order_agg_1d GROUP BY dt`
    const findings = checkSql(bad, contractFixture(), table)
    expect(findings.some((item) => item.rule === "禁止 SELECT *")).toBe(true)
    expect(findings.some((item) => item.rule === "GROUP BY 与 grain")).toBe(true)
  })
})

describe("quality", () => {
  it("pk_unique 通过/失败，row_count 缺历史为 unverified", () => {
    const table = contractFixture().tables[0]
    const pass = evaluateTable(table, {
      rows: [
        { dt: "2026-01-01", region_id: "r1", gmv_amt: 1 },
        { dt: "2026-01-01", region_id: "r2", gmv_amt: 2 },
      ],
      history: [2, 2, 2, 2],
      present: true,
    })
    expect(pass.find((item) => item.rule === "pk_unique")?.status).toBe("pass")
    expect(pass.find((item) => item.rule === "row_count_fluctuation")?.status).toBe("pass")

    const dup = evaluateTable(table, {
      rows: [
        { dt: "2026-01-01", region_id: "r1", gmv_amt: 1 },
        { dt: "2026-01-01", region_id: "r1", gmv_amt: 2 },
      ],
      history: [],
      present: true,
    })
    expect(dup.find((item) => item.rule === "pk_unique")?.status).toBe("fail")
    expect(dup.find((item) => item.rule === "row_count_fluctuation")?.status).toBe("unverified")

    const dir = tempRoot()
    const result = checkQuality(contractFixture(), dir)
    expect(result.findings.some((item) => item.code === "Q02_QUALITY_SAMPLE")).toBe(true)
  })
})

describe("state", () => {
  it("单一 active run、3 次失败 blocked、reopen 解冻、review", () => {
    const root = tempRoot()
    initRun(root, { runId: "r1", reqPath: "doc/req.md", budgetEstUsd: 10 })
    expect(() => initRun(root, { runId: "r2", reqPath: "doc/req2.md" })).toThrow(/W02/)
    startStage(root, "r1", "G1")
    expect(finishStage(root, { runId: "r1", stageId: "G1", verdict: "pass" }).attempt).toBe(1)
    startStage(root, "r1", "G2")
    finishStage(root, { runId: "r1", stageId: "G2", verdict: "pass" })

    startStage(root, "r1", "G3")
    finishStage(root, { runId: "r1", stageId: "G3", verdict: "pass" })
    expect(isContractFrozen(root, "r1")).toBe(true)

    // 本用例只验证状态机顺序；设计评审内容由 docs-review 专项用例覆盖，这里用人工 waiver 越过。
    startStage(root, "r1", "G3.5")
    finishStage(root, {
      runId: "r1",
      stageId: "G3.5",
      verdict: "pass",
      waiver: true,
      decidedBy: "alice",
      reasons: ["状态机用例放行"],
    })

    startStage(root, "r1", "G4")
    finishStage(root, { runId: "r1", stageId: "G4", verdict: "fail", reasons: ["x"] })
    startStage(root, "r1", "G4")
    finishStage(root, { runId: "r1", stageId: "G4", verdict: "fail", reasons: ["x"] })
    startStage(root, "r1", "G4")
    const third = finishStage(root, { runId: "r1", stageId: "G4", verdict: "fail", reasons: ["x"] })
    expect(third.run.status).toBe("blocked")

    reopenContract(root, "r1", "alice", "字段变更")
    expect(isContractFrozen(root, "r1")).toBe(false)
    expect(getRun(root, "r1")?.stages.G3.status).toBe("pending")

    finishStage(root, { runId: "r1", stageId: "G3", verdict: "pass" })
    startStage(root, "r1", "G3.5")
    finishStage(root, {
      runId: "r1",
      stageId: "G3.5",
      verdict: "pass",
      waiver: true,
      decidedBy: "alice",
      reasons: ["状态机用例放行"],
    })
    startStage(root, "r1", "G4")
    finishStage(root, { runId: "r1", stageId: "G4", verdict: "pass" })
    startStage(root, "r1", "G5")
    finishStage(root, { runId: "r1", stageId: "G5", verdict: "pass" })
    startStage(root, "r1", "G6")
    finishStage(root, { runId: "r1", stageId: "G6", verdict: "pass" })
    startStage(root, "r1", "G7")
    finishStage(root, { runId: "r1", stageId: "G7", verdict: "pass" })
    expect(getRun(root, "r1")?.status).toBe("pending_review")
    reviewRun(root, "r1", true)
    expect(getRun(root, "r1")?.status).toBe("passed")
  })

  it("artifact 冲突与 expected 覆盖", () => {
    const root = tempRoot()
    initRun(root, { runId: "r1", reqPath: "doc/req.md" })
    fs.mkdirSync(path.join(root, "code/sql/dws/trade"), { recursive: true })
    fs.writeFileSync(path.join(root, "code/sql/dws/trade/a.sql"), "select 1")
    registerArtifact(root, { runId: "r1", path: "code/sql/dws/trade/a.sql", kind: "code", producedBy: "codegen-sql" })
    expect(() =>
      registerArtifact(root, { runId: "r1", path: "code/sql/dws/trade/a.sql", kind: "code", producedBy: "other" }),
    ).toThrow(/W07/)
    setExpected(root, "r1", "G4", [
      { path: "code/sql/dws/trade/a.sql", kind: "code" },
      { path: "code/sql/dws/trade/b.sql", kind: "code" },
    ])
    const check = checkExpected(root, "r1", "G4")
    expect(check.ok).toBe(false)
    expect(check.missing.map((item) => item.path)).toContain("code/sql/dws/trade/b.sql")
  })

  it("token 账本与预算分级", () => {
    const root = tempRoot()
    initRun(root, { runId: "r1", reqPath: "doc/req.md", budgetEstUsd: 1 })
    recordUsage(root, "r1", { agent: "dw-modeler", model: "m", inputTokens: 10, outputTokens: 5, costUsd: 0.5 })
    expect(usageSummary(root, "r1").total.costUsd).toBe(0.5)
    const budget = budgetStatus(root, "r1")
    expect(budget.level).toBe("soft")
    expect(budget.retryCap).toBe(1)

    recordUsage(root, "r1", { agent: "dw-modeler", model: "m", inputTokens: 10, outputTokens: 5, costUsd: 1.1 })
    expect(getRun(root, "r1")?.status).toBe("budget_paused")
    expect(() => startStage(root, "r1", "G1")).toThrow(/W06/)
  })

  it("G5/G6 错误指纹不收敛时提前 blocked", () => {
    const root = tempRoot()
    initRun(root, { runId: "r1", reqPath: "doc/req.md" })
    for (const gate of ["G1", "G2", "G3"] as const) {
      startStage(root, "r1", gate)
      finishStage(root, { runId: "r1", stageId: gate, verdict: "pass" })
    }
    startStage(root, "r1", "G3.5")
    finishStage(root, {
      runId: "r1",
      stageId: "G3.5",
      verdict: "pass",
      waiver: true,
      decidedBy: "alice",
      reasons: ["状态机用例放行"],
    })
    startStage(root, "r1", "G4")
    finishStage(root, { runId: "r1", stageId: "G4", verdict: "pass" })
    startStage(root, "r1", "G5")
    finishStage(root, { runId: "r1", stageId: "G5", verdict: "fail", reasons: ["grain mismatch in code/sql/a.sql:12"] })
    startStage(root, "r1", "G5")
    const second = finishStage(root, { runId: "r1", stageId: "G5", verdict: "fail", reasons: ["grain mismatch in code/sql/b.sql:99"] })
    expect(second.run.status).toBe("blocked")
  })
})

describe("deps", () => {
  function writeTask(dir: string, name: string, dep: string): void {
    const file = path.join(dir, `code/sql/dws/trade/${name}.sql`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      `/*
 * @备注: ${name}
 * @引擎: kyuubi
 * @依赖: ${dep}
 * @数据源: dw_hive
 * @产出表: dw.dws.${name}
 */
SELECT 1;
`,
    )
    const schedule = `task_name: ${name}
project: dw_project
schedule_type: cron
cron: "0 30 0 * * ? *"
timeout_min: 120
retry: {times: 2, interval_min: 5}
alarm_group: dw_p1
priority: medium
queue: dw_batch
worker_group: default
params: {}
depends_on: [${dep}]
`
    fs.mkdirSync(path.join(dir, "scheduling"), { recursive: true })
    fs.writeFileSync(path.join(dir, `scheduling/${name}.yaml`), schedule)
    registerTask(dir, { taskName: name, project: "dw_project", outputFqn: `dw.dws.${name}`, path: `code/sql/dws/trade/${name}.sql` })
  }

  it("合法 DAG 通过；成环报 P02", () => {
    const dir = tempRoot()
    writeTask(dir, "dws_a_1d", "无")
    writeTask(dir, "dws_b_1d", "dw_project.dws_a_1d")
    const result = checkDependencies(dir)
    expect(result.findings.filter((item) => item.level === "blocker")).toEqual([])

    writeTask(dir, "dws_a_1d", "dw_project.dws_b_1d")
    const cycle = checkDependencies(dir)
    expect(cycle.findings.some((item) => item.code === "P02_DEP_CYCLE")).toBe(true)
  })

  it("依赖不存在报 P01", () => {
    const dir = tempRoot()
    writeTask(dir, "dws_a_1d", "无")
    writeTask(dir, "dws_b_1d", "dw_project.dws_missing_1d")
    expect(checkDependencies(dir).findings.some((item) => item.code === "P01_DEP_MISSING")).toBe(true)
  })
})

describe("docs", () => {
  it("渲染 6 份文档且字段覆盖完整", () => {
    const root = tempRoot()
    const result = buildDocs({
      root,
      runId: "r1",
      contract: contractFixture(),
      metrics: metricsFixture(),
      reqSpec: {
        requirements: [
          {
            id: "REQ-1",
            owner: "交易",
            acceptance: "T+1 可复算",
            business_objects: [{ short_name: "order_detail", definition: "订单明细", fqn: "dw.dws.dws_trade_order_agg_1d" }],
            metrics: [{ short_name: "gmv", definition: "成交金额", fqn: "dw.dws.dws_trade_order_agg_1d.gmv_amt" }],
            dimensions: [],
          },
        ],
      },
      lintReports: [],
      testReport: null,
      ddlReports: [],
    })
    expect(Object.keys(result.files)).toHaveLength(6)
    expect(result.files["00_需求追溯矩阵.md"]).toContain("M_TRADE_ORDER_GMV_D")
    expect(result.files["03_数据字典.md"]).toContain("dw.dws.dws_trade_order_agg_1d.gmv_amt")
    expect(result.files["05_代码头规范符合性报告.md"]).toContain("缺失")
  })
})

describe("templates", () => {
  it("scheduling 模板包含参数映射与依赖", () => {
    const text = buildScheduling(contractFixture().tables[0], {
      project: "dw_project",
      dependsOn: ["dw_project.dwd_trade_order_detail_df"],
    })
    expect(text).toContain('params: {day: "$[yyyyMMdd-1]"}')
    expect(text).toContain("depends_on: [dw_project.dwd_trade_order_detail_df]")
  })
})

describe("guard", () => {
  it("G3 冻结后 contracts 写入被判定为冻结；reopen pending 放行", () => {
    const root = tempRoot()
    const stateFile = statePath(root)
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ activeRunId: "r1", runs: { r1: { stages: { G3: { status: "passed" } }, reopen: null } } }),
    )
    expect(isDwdContractFrozen(root)).toBe(true)
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ activeRunId: "r1", runs: { r1: { stages: { G3: { status: "passed" } }, reopen: { pending: true } } } }),
    )
    expect(isDwdContractFrozen(root)).toBe(false)
  })

  it("代码/DDL 缺代码头或含 $[ 被拦截", () => {
    expect(codeWriteViolation("code/sql/x.sql", "SELECT 1", true)).toBe("header")
    expect(codeWriteViolation("code/sql/x.sql", "/*\n * @备注: a\n */\nSELECT 1", true)).toBe("header")
    expect(
      codeWriteViolation(
        "code/sql/x.sql",
        "/*\n * @备注: a\n * @引擎: kyuubi\n * @依赖: 无\n * @数据源: dw_hive\n * @产出表: dw.dws.x\n */\nSELECT 1",
        true,
      ),
    ).toBe(null)
    expect(codeWriteViolation("code/sql/x.sql", "WHERE dt='$[yyyyMMdd-1]'", false)).toBe("ds-var")
    expect(codeWriteViolation("docs/a.md", "anything", true)).toBe(null)
  })
})
