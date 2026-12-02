import { describe, expect, it } from "vitest"
import type { SemanticMetricVO } from "../../shared/lib/ontology"
import { buildAnswer } from "./answer"
import { createBudget } from "./budget"
import type { QaQueryPlan, QaRunState, QaSql, SemanticFact } from "./types"

const metric: SemanticMetricVO = {
  assetId: "metric:gmv",
  metricCode: "gmv",
  name: "销售额",
  caliber: "按下单金额求和；退款不计入。",
  unit: "元",
  computation: { kind: "agg", fn: "sum", fromField: ["pay_amount"] },
  timeBinding: { eventTimeField: "dt" },
  sourceTables: ["dw.orders"],
  sourceFields: [{ table: "dw.orders", column: "pay_amount" }],
  dimensionCodes: ["region", "channel"],
}

const plan: QaQueryPlan = {
  factTable: "dw.orders",
  datasourceId: 9,
  dialect: "mysql",
  metric: { metricCode: "gmv", agg: "sum", table: "dw.orders", column: "pay_amount" },
  joins: [],
  timeRange: { field: "dt", from: "2026-11-02", to: "2026-12-02" },
  filters: [{ field: "region", op: "=", value: "华东", valueBasis: "value-resolution" }],
  groupBy: ["region"],
  orderBy: [{ field: "gmv", direction: "desc" }],
  limit: 200,
  columnRefs: {
    dt: { table: "dw.orders", column: "dt" },
    region: { table: "dw.orders", column: "region" },
    pay_amount: { table: "dw.orders", column: "pay_amount" },
  },
  warnings: [],
}

const sql: QaSql = {
  sql: "SELECT SUM(`pay_amount`) AS `gmv` FROM `dw`.`orders` WHERE `region` = ? LIMIT ?",
  params: ["华东", 200],
  dialect: "mysql",
  plan,
}

function makeRun(overrides: Partial<QaRunState> = {}): QaRunState {
  return {
    version: 1,
    runId: "qa-test",
    question: "华东最近 30 天销售额",
    createdAt: "2026-12-02T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    stage: "S8",
    publishVersion: 9,
    schemaVersion: "bs-9",
    capabilities: { available: true, intents: [] },
    cardinality: null,
    budget: createBudget(),
    metricAssetId: metric.assetId,
    metricContracts: { [metric.assetId]: metric },
    facts: [],
    plan,
    sql,
    validation: null,
    result: {
      queryId: "qa-test-q1",
      datasourceId: 9,
      columns: [{ name: "gmv", type: "decimal", masked: false }],
      rows: [{ gmv: 12345.6 }],
      rowCount: 1,
      truncated: false,
      elapsedMs: 12,
      warnings: [],
      retried: false,
    },
    queryId: "qa-test-q1",
    warnings: [],
    counters: {},
    ...overrides,
  }
}

const facts: SemanticFact[] = [
  {
    subject: "华东",
    predicate: "enumOf",
    object: "east",
    confidence: 0.95,
    origin: "rule",
    rule: "ENUM_MEMBERSHIP",
    basis: ["entity:customer"],
    explanation: "字面值命中枚举",
  },
]

describe("buildAnswer：固定六段答案", () => {
  it("输出六段且顺序固定，口径/assetId/queryId 原样回显", () => {
    const answer = buildAnswer({ run: makeRun(), metric, plan, sql, facts })
    expect(answer.sections.map((section) => section.title)).toEqual([
      "结论",
      "口径",
      "SQL",
      "数据范围",
      "假设与限制",
      "可继续追问",
    ])
    expect(answer.markdown).toContain("## 结论")
    expect(answer.markdown).toContain("## 口径")
    expect(answer.markdown).toContain("按下单金额求和；退款不计入。")
    expect(answer.markdown).toContain("metric:gmv")
    expect(answer.markdown).toContain("qa-test-q1")
    expect(answer.markdown).toContain("ENUM_MEMBERSHIP")
    expect(answer.markdown).toContain("'华东'")
    expect(answer.followUps.length).toBeGreaterThanOrEqual(2)
    expect(answer.followUps.length).toBeLessThanOrEqual(3)
  })

  it("截断/空值/金额异常只标注仅供参考，不改数字", () => {
    const run = makeRun({
      result: {
        queryId: "qa-test-q2",
        datasourceId: 9,
        columns: [{ name: "gmv", type: "decimal", masked: false }],
        rows: [{ gmv: 0 }],
        rowCount: 200,
        truncated: true,
        elapsedMs: 10,
        warnings: [],
        retried: false,
      },
    })
    const answer = buildAnswer({ run, metric, plan, sql })
    expect(answer.anomalies.join("；")).toContain("结果被截断")
    expect(answer.anomalies.join("；")).toContain("金额类指标")
    expect(answer.disclaimer).toContain("仅供参考")
    const range = answer.sections.find((section) => section.key === "range")
    expect(range?.content).toContain("已截断")
    expect(answer.markdown).toContain("gmv=0")
  })

  it("敏感列掩码与空结果进入假设与限制", () => {
    const run = makeRun({
      result: {
        queryId: "qa-test-q3",
        datasourceId: 9,
        columns: [{ name: "phone", type: "string", masked: true }],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs: 8,
        warnings: [],
        retried: true,
      },
    })
    const answer = buildAnswer({ run, metric, plan, sql })
    expect(answer.markdown).toContain("查询结果为空")
    expect(answer.assumptions.join("；")).toContain("phone")
    expect(answer.markdown).toContain("未返回数据")
  })

  it("没有结果时不编造数字，只给口径与限制", () => {
    const answer = buildAnswer({ run: makeRun({ result: null }), metric, plan, sql })
    expect(answer.sections[0].content).toContain("未执行查询")
    expect(answer.sections[0].content).not.toMatch(/\d{4,}/)
  })
})
