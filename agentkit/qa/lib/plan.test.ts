import { describe, expect, it } from "vitest"
import type { QueryTargetsVO, SemanticContextVO, SemanticMetricVO } from "../../shared/lib/ontology"
import { buildQueryPlan, type PlanRequest } from "./plan"
import type { SemanticFact } from "./types"

const metric: SemanticMetricVO = {
  assetId: "metric:gmv",
  metricCode: "gmv",
  name: "销售额",
  caliber: "按下单金额求和；退款不计入。",
  unit: "元",
  computation: { kind: "agg", fn: "sum", fromField: ["pay_amount"] },
  timeBinding: { eventTimeField: "dt" },
  sourceTables: ["dw.orders"],
  sourceFields: [{ table: "dw.orders", column: "pay_amount", fieldAssetId: "field:pay_amount" }],
  dimensionCodes: ["region"],
}

const targets: QueryTargetsVO = {
  targets: [
    {
      datasourceId: 9,
      name: "dw",
      type: "MYSQL",
      dialect: "mysql",
      tables: [
        { physicalId: "dw.orders", assetId: "table:orders", permitted: true },
        { physicalId: "dw.customer", assetId: "table:customer", permitted: true },
        { physicalId: "dw.secret", assetId: "table:secret", permitted: false, denyReason: "敏感级限制", sensitivityLevel: "S3" },
      ],
    },
  ],
}

const context: Pick<SemanticContextVO, "entities" | "relations"> = {
  entities: [
    {
      entityCode: "order",
      physical: { tables: ["dw.orders"] },
      attributes: [
        { code: "pay_amount", source: { table: "dw.orders", column: "pay_amount" } },
        { code: "dt", source: { table: "dw.orders", column: "dt" } },
        { code: "customer_key", source: { table: "dw.orders", column: "customer_key" } },
      ],
    },
    {
      entityCode: "customer",
      physical: { tables: ["dw.customer"] },
      enumIndividuals: [{ code: "east", label: "华东" }],
      attributes: [
        { code: "region", source: { table: "dw.customer", column: "region" } },
        { code: "customer_key", source: { table: "dw.customer", column: "customer_key" } },
      ],
    },
  ],
  relations: [
    {
      relationCode: "orders_customer",
      fromEntity: "order",
      toEntity: "customer",
      cardinality: "many_to_one",
      join: {
        status: "RESOLVED",
        fromTable: "dw.orders",
        fromColumns: ["customer_key"],
        toTable: "dw.customer",
        toColumns: ["customer_key"],
      },
    },
  ],
}

function request(overrides: Partial<PlanRequest> = {}): PlanRequest {
  return {
    metric,
    targets,
    context,
    facts: [],
    timeRange: { from: "2026-11-02", to: "2026-12-02" },
    groupBy: ["region"],
    limit: 200,
    ...overrides,
  }
}

function go(overrides: Partial<PlanRequest> = {}) {
  return buildQueryPlan(request(overrides))
}

describe("buildQueryPlan：事实表与 join", () => {
  it("取 permitted 承载表并按 RESOLVED 关系生成 join", () => {
    const outcome = go()
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.plan.factTable).toBe("dw.orders")
    expect(outcome.plan.datasourceId).toBe(9)
    expect(outcome.plan.dialect).toBe("mysql")
    expect(outcome.plan.metric).toMatchObject({ metricCode: "gmv", agg: "sum", column: "pay_amount", table: "dw.orders" })
    expect(outcome.plan.joins).toHaveLength(1)
    expect(outcome.plan.joins[0]).toMatchObject({
      relationCode: "orders_customer",
      fromTable: "dw.orders",
      toTable: "dw.customer",
      on: [["customer_key", "customer_key"]],
      status: "RESOLVED",
    })
    expect(outcome.plan.columnRefs.region).toEqual({ table: "dw.customer", column: "region" })
    expect(outcome.plan.timeRange).toEqual({ field: "dt", from: "2026-11-02", to: "2026-12-02" })
    expect(outcome.plan.limit).toBe(200)
  })

  it("指标有时间字段但未给时间窗 → E_QA_TIME_WINDOW_MISSING", () => {
    const outcome = go({ timeRange: null })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.code).toBe("E_QA_TIME_WINDOW_MISSING")
      expect(outcome.detail).toMatchObject({ field: "dt" })
    }
  })

  it("join 未解析时拒绝，不猜外键", () => {
    const outcome = go({
      context: {
        ...context,
        relations: [
          {
            ...context.relations[0],
            join: { status: "UNRESOLVED", issue: "NO_FK_METADATA" },
          },
        ],
      },
    })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.code).toBe("E_QA_JOIN_UNRESOLVED")
  })

  it("domain/range 冲突的 join 拒绝", () => {
    const facts: SemanticFact[] = [
      {
        subject: "orders_customer",
        predicate: "orders_customer",
        object: "customer",
        confidence: 0.9,
        origin: "rule",
        rule: "RDFS_DOMAIN",
        basis: ["table:orders"],
        explanation: "domain 不匹配",
      },
    ]
    const outcome = go({ facts })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.code).toBe("E_QA_JOIN_ILLEGAL")
  })

  it("显式事实表无权限 → E_QA_PERMISSION_DENIED", () => {
    const outcome = go({ groupBy: [], timeRange: null, requireTime: false, factTable: "dw.secret" })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.code).toBe("E_QA_PERMISSION_DENIED")
      expect(outcome.detail).toMatchObject({ table: "dw.secret" })
    }
  })

  it("limit 超过硬上限时收敛到 1000", () => {
    const outcome = go({ groupBy: [], limit: 5000 })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.plan.limit).toBe(1000)
  })
})

describe("buildQueryPlan：过滤值与枚举", () => {
  it("推理命中枚举时把 basis 提升为 value-resolution", () => {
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
    const outcome = go({
      facts,
      filters: [{ field: "region", op: "=", value: "华东" }],
    })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.plan.filters[0]).toMatchObject({ field: "region", valueBasis: "value-resolution" })
  })

  it("枚举字段值未命中时要求澄清，不硬猜", () => {
    const outcome = go({ filters: [{ field: "region", op: "=", value: "华西" }] })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.code).toBe("E_QA_AMBIGUOUS_TERM")
      expect(outcome.detail).toMatchObject({ field: "region", options: ["华东"] })
    }
  })

  it("声明 value-resolution 但推理未命中 → 澄清", () => {
    const outcome = go({ filters: [{ field: "region", op: "=", value: "华西", valueBasis: "value-resolution" }] })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.code).toBe("E_QA_AMBIGUOUS_TERM")
  })

  it("匿名维度允许用户原文作为 user-literal", () => {
    const order = context.entities[0]
    const outcome = go({
      filters: [{ field: "channel", op: "=", value: "线上" }],
      context: {
        ...context,
        entities: [
          { ...order, attributes: [...(order.attributes ?? []), { code: "channel", source: { table: "dw.orders", column: "channel" } }] },
          context.entities[1],
        ],
      },
    })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.plan.filters[0].valueBasis).toBe("user-literal")
  })
})
