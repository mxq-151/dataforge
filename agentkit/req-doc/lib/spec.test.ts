import { describe, expect, it } from "vitest"
import {
  computeDocHash,
  computeSpecHash,
  emptySpec,
  mergeSpecSection,
  nextId,
  normalizeProposedId,
  type CleaningRuleSpec,
  type MetricSpec,
  type ReqSpec,
} from "./spec"
import { validateSpec, type SpecContext } from "./spec-validate"

function baseSpec(): ReqSpec {
  return emptySpec({
    specId: "REQ-sales-20261202-a1b2",
    requirement: {
      title: "销售渠道经营分析需求",
      businessName: "销售",
      domainCodes: ["sales"],
      userRequirement: "按渠道分析成交总额",
      requestedBy: "user",
      createdAt: "2026-12-02T10:00:00+08:00",
    },
    binding: {
      publishVersionRef: "run",
      contentHash: "sha256:abc",
      schemaRelease: "v1.22",
      assetCount: 9,
      retrieval: { status: "HIT", terms: ["销售"], counts: { table: 2 }, relaxed: false },
    },
  })
}

function metric(overrides: Partial<MetricSpec> = {}): MetricSpec {
  return {
    id: "M-1",
    assetId: "metric:dw/gmv",
    status: "existing",
    indicatorKind: "atomic",
    code: "GMV",
    name: "成交总额",
    caliber: "支付成功订单金额之和",
    computation: { kind: "agg", fn: "sum", formula: null, operands: null, nullHandling: "exclude" },
    source: { table: "orders", fields: ["amount"], assetIds: ["field:c1/dw/orders/amount"] },
    timeBinding: { eventTimeField: "dt", grain: "day", timezone: "Asia/Shanghai", window: null, partitionField: "dt" },
    dimensions: [],
    unit: "元",
    additivity: "additive",
    direction: "higher_better",
    refresh: "daily",
    provenance: { source: "ontology", basis: ["metric:dw/gmv"], confidence: "high" },
    validation: { status: "unverified", checks: {}, notes: [] },
    ...overrides,
  }
}

function ctx(overrides: Partial<SpecContext> = {}): SpecContext {
  return {
    tables: [
      { assetId: "table:c1/dw/orders", name: "orders", display: "dw.orders", fields: [{ column: "amount" }, { column: "dt" }, { column: "order_id" }] },
    ],
    metricAssets: [
      { assetId: "metric:dw/gmv", code: "GMV", caliber: "支付成功订单金额之和", unit: "元", refresh: "daily", indicatorKind: "atomic" },
    ],
    ...overrides,
  }
}

function specWith(metricOverrides: Partial<MetricSpec>, context = ctx()) {
  const spec = baseSpec()
  spec.metrics = [metric(metricOverrides)]
  spec.delivery = [
    {
      id: "D-1",
      assetId: null,
      proposedId: "delivery:dw/sales",
      status: "proposed",
      name: "销售看板",
      layerCode: "ads",
      deliveredTables: ["dw.orders"],
      metrics: ["M-1"],
      validation: { status: "pass", checks: {}, notes: [] },
    },
  ]
  return validateSpec(spec, context).issues
}

describe("spec 稳定 ID 与哈希", () => {
  it("按前缀分配递增 ID", () => {
    expect(nextId([{ id: "M-1" }, { id: "M-3" }], "M")).toBe("M-4")
    expect(nextId([], "C")).toBe("C-1")
  })

  it("proposedId 统一小写", () => {
    expect(normalizeProposedId("metric:DW/GMV")).toBe("metric:dw/gmv")
  })

  it("specHash 与 docHash 稳定，且排除 trace 哈希/时间戳字段（避免循环依赖与写盘抖动）", () => {
    const spec = baseSpec()
    const first = computeSpecHash(spec)
    spec.trace.specHash = first
    spec.trace.docHash = computeDocHash("# doc")
    spec.trace.generatedAt = "2026-12-02T11:11:11+08:00"
    expect(computeSpecHash(spec)).toBe(first)
    expect(computeDocHash("# doc")).toMatch(/^sha256:/)
    expect(computeDocHash("# doc")).not.toBe(computeDocHash("# doc2"))
  })
})

describe("spec 合并", () => {
  it("未带 ID 的条目自动补号，重复写入幂等", () => {
    const spec = baseSpec()
    const first = mergeSpecSection(spec, "metrics", [metric({ id: undefined as unknown as string })])
    expect(first.spec.metrics[0].id).toBe("M-1")
    const second = mergeSpecSection(first.spec, "metrics", [metric({ id: "M-1" })])
    expect(second.spec.metrics).toHaveLength(1)
    expect(second.changed).toBe(false)
  })

  it("同区块重复 ID 报 E_SPEC_ID_COLLISION", () => {
    const spec = baseSpec()
    const merged = mergeSpecSection(spec, "metrics", [metric(), metric()])
    expect(merged.issues.some((issue) => issue.code === "E_SPEC_ID_COLLISION")).toBe(true)
  })
})

describe("spec 语义校验（验收用例 2–8）", () => {
  it("指标口径与发布版不一致 → E_METRIC_CALIBER_DRIFT", () => {
    const issues = specWith({ caliber: "支付金额减退款" })
    expect(issues.some((issue) => issue.code === "E_METRIC_CALIBER_DRIFT")).toBe(true)
  })

  it("来源列不在表 → E_FIELD_NOT_IN_TABLE", () => {
    const issues = specWith({ source: { table: "orders", fields: ["no_such_col"], assetIds: [] } })
    expect(issues.some((issue) => issue.code === "E_FIELD_NOT_IN_TABLE")).toBe(true)
  })

  it("维度枚举未登记 → E_ENUM_NOT_MEMBER（不自动 LIKE 猜测）", () => {
    const issues = specWith({
      dimensions: [{ code: "region", assetId: "dimension:dw/region", enumValues: ["华东"], resolution: "NOT_REGISTERED" }],
    })
    expect(issues.some((issue) => issue.code === "E_ENUM_NOT_MEMBER")).toBe(true)
  })

  it("公式含除法未声明空值 → E_DIVISION_NULL_HANDLING", () => {
    const issues = specWith({
      indicatorKind: "derived",
      computation: { kind: "derived", fn: null, formula: "A / B", operands: ["A", "B"], nullHandling: null },
    })
    expect(issues.some((issue) => issue.code === "E_DIVISION_NULL_HANDLING")).toBe(true)
  })

  it("清洗动作不在词表 → E_CLEANING_ACTION_INVALID", () => {
    const spec = baseSpec()
    spec.cleaningRules = [
      {
        id: "C-1",
        assetId: null,
        proposedId: "cleaning:dw/orders/CLN_001/v1",
        status: "proposed",
        ruleCode: "CLN_001",
        phase: "fill-missing-nonkey",
        action: "explode",
        target: { table: "orders", fields: ["amount"], assetIds: [] },
        scope: "field",
        params: {},
        idempotency: "idempotent",
        materialization: "logical",
        provenance: { source: "user", basis: ["用户要求"], confidence: "high" },
        validation: { status: "unverified", checks: {}, notes: [] },
      },
    ]
    const issues = validateSpec(spec, ctx()).issues
    expect(issues.some((issue) => issue.code === "E_CLEANING_ACTION_INVALID")).toBe(true)
  })

  it("质量规则类型非法 → E_QUALITY_RULE_TYPE_INVALID", () => {
    const spec = baseSpec()
    spec.qualityRules = [
      {
        id: "Q-1",
        assetId: null,
        proposedId: "quality:dw/GMV_CHECK",
        status: "proposed",
        ruleType: "MAGIC",
        targets: [{ kind: "Metric", ref: "M-1" }],
        severity: "P0",
        expression: "gmv >= 0",
        threshold: null,
        remediation: "告警",
        trigger: "periodic",
        provenance: { source: "user", basis: ["用户要求"], confidence: "high" },
        validation: { status: "unverified", checks: {}, notes: [] },
      },
    ]
    const issues = validateSpec(spec, ctx()).issues
    expect(issues.some((issue) => issue.code === "E_QUALITY_RULE_TYPE_INVALID")).toBe(true)
  })

  it("可落地指标无交付对象 → E_DELIVERY_METRIC_UNCOVERED", () => {
    const spec = baseSpec()
    spec.metrics = [metric()]
    const issues = validateSpec(spec, ctx()).issues
    expect(issues.some((issue) => issue.code === "E_DELIVERY_METRIC_UNCOVERED")).toBe(true)
  })

  it("时效 latency 不完整 → E_FRESHNESS_LATENCY_INVALID；refresh 冲突 → E_FRESHNESS_CONFLICT", () => {
    const spec = baseSpec()
    spec.metrics = [metric()]
    spec.freshness = [
      {
        id: "F-1",
        appliesTo: [{ kind: "Metric", ref: "M-1" }],
        refresh: "hourly",
        latency: { target: "T+1", deadlineLocalTime: "8:00", maxDelayMinutes: 0 },
        validation: { status: "unverified", checks: {}, notes: [] },
      },
    ]
    const issues = validateSpec(spec, ctx()).issues
    expect(issues.some((issue) => issue.code === "E_FRESHNESS_LATENCY_INVALID")).toBe(true)
    expect(issues.some((issue) => issue.code === "E_FRESHNESS_CONFLICT")).toBe(true)
  })
})

describe("清洗规则产出硬门禁", () => {
  const cleaningRule: CleaningRuleSpec = {
    id: "C-1",
    assetId: null,
    proposedId: "clean-amount-normalize",
    status: "proposed",
    ruleCode: "amount_normalize",
    phase: "normalize-format",
    action: "normalize",
    target: { table: "dw.orders", fields: ["amount"], assetIds: [] },
    scope: "field",
    params: {},
    idempotency: "idempotent",
    materialization: "logical",
    provenance: { source: "user", basis: ["需求原文"], confidence: "medium" },
    validation: { status: "unverified", checks: {}, notes: [] },
  }

  it("装载侧无 CleaningRule 且 spec 没有 proposed C-* → E_CLEANING_PROPOSAL_MISSING", () => {
    const issues = validateSpec(baseSpec(), ctx({ cleaningAssetIds: [] })).issues
    const finding = issues.find((issue) => issue.code === "E_CLEANING_PROPOSAL_MISSING")
    expect(finding?.severity).toBe("error")
  })

  it("写入 1 条 proposed 清洗规则后门禁解除", () => {
    const spec = baseSpec()
    spec.cleaningRules = [cleaningRule]
    const issues = validateSpec(spec, ctx({ cleaningAssetIds: [] })).issues
    expect(issues.some((issue) => issue.code === "E_CLEANING_PROPOSAL_MISSING")).toBe(false)
  })

  it("cleaningAssetIds 未登记（undefined）时不启用门禁，保持向后兼容", () => {
    const issues = validateSpec(baseSpec(), ctx()).issues
    expect(issues.some((issue) => issue.code === "E_CLEANING_PROPOSAL_MISSING")).toBe(false)
  })
})
