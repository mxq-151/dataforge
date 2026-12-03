import { describe, expect, it } from "vitest"
import type { ReasoningInferenceVO } from "../../shared/lib/ontology"
import { alignSection, specContextFromModel } from "./align"
import { emptySpec, type ReqSpec } from "./spec"
import type { SpecContext } from "./spec-validate"

function baseSpec(): ReqSpec {
  return emptySpec({
    specId: "REQ-sales-20261202-a1b2",
    requirement: { title: "t", businessName: "销售", domainCodes: ["sales"], userRequirement: "u", requestedBy: "user", createdAt: "2026-12-02" },
    binding: { publishVersionRef: "run", contentHash: "sha256:abc", schemaRelease: "v1.22", assetCount: 1, retrieval: { status: "HIT", terms: [], counts: {}, relaxed: false } },
  })
}

const ctx: SpecContext = {
  tables: [{ assetId: "table:c1/dw/orders", name: "orders", display: "dw.orders", fields: [{ column: "amount" }] }],
  metricAssets: [{ assetId: "metric:dw/gmv", code: "GMV", caliber: "支付成功订单金额之和", unit: "元", refresh: "daily" }],
  enumIndex: { "dimension:dw/channel": ["线上", "线下"] },
}

function metricCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "M-1",
    assetId: "metric:dw/gmv",
    status: "existing",
    indicatorKind: "atomic",
    code: "GMV",
    name: "成交总额",
    caliber: "支付成功订单金额之和",
    computation: { kind: "agg", fn: "sum" },
    source: { table: "orders", fields: ["amount"], assetIds: ["field:c1/dw/orders/amount"] },
    timeBinding: { eventTimeField: "dt", grain: "day", partitionField: "dt" },
    unit: "元",
    additivity: "additive",
    refresh: "daily",
    provenance: { source: "ontology", basis: ["metric:dw/gmv"], confidence: "high" },
    ...overrides,
  }
}

describe("req-align 语义对齐", () => {
  it("合法指标通过；口径被改写时 block", () => {
    const spec = baseSpec()
    const ok = alignSection({ section: "metric", items: [metricCandidate()], spec, ctx })
    expect(ok.summary.pass).toBe(1)

    const drifted = alignSection({ section: "metric", items: [metricCandidate({ caliber: "任意改写" })], spec, ctx })
    expect(drifted.summary.block).toBe(1)
    expect(drifted.issues.some((issue) => issue.code === "E_METRIC_CALIBER_DRIFT")).toBe(true)
  })

  it("推理结论进入 validation.notes；strict 时 RDFS_RANGE 升级为 block", () => {
    const inference: ReasoningInferenceVO = {
      subject: "metric:dw/gmv",
      predicate: "rdfs:range",
      object: "field:c1/dw/orders/amount",
      rule: "RDFS_RANGE",
      basis: ["metric:dw/gmv", "field:c1/dw/orders/amount"],
      confidence: 0.95,
      explanation: "指标值域应为金额",
      origin: "rule",
    }
    const relaxed = alignSection({ section: "metric", items: [metricCandidate()], spec: baseSpec(), ctx, reasoning: [inference] })
    expect(relaxed.items[0].validation.notes.some((note) => note.includes("RDFS_RANGE"))).toBe(true)
    expect(relaxed.items[0].validation.checks.domainRange).toBe("warn")
    expect(relaxed.summary.warn).toBe(1)

    const strict = alignSection({ section: "metric", items: [metricCandidate()], spec: baseSpec(), ctx, reasoning: [inference], strict: true })
    expect(strict.summary.block).toBe(1)
  })

  it("中置信推理只写入待确认说明，不升级校验状态", () => {
    const inference: ReasoningInferenceVO = {
      subject: "metric:dw/gmv",
      predicate: "belongsTo",
      object: "bdomain:sales",
      rule: "DOMAIN_HINT",
      basis: ["metric:dw/gmv"],
      confidence: 0.7,
      explanation: "疑似销售域",
      origin: "rule",
    }
    const result = alignSection({ section: "metric", items: [metricCandidate()], spec: baseSpec(), ctx, reasoning: [inference] })
    expect(result.items[0].validation.notes.some((note) => note.includes("中置信"))).toBe(true)
    expect(result.summary.pass).toBe(1)
  })

  it("从本体模型建立校验上下文", () => {
    const fact = specContextFromModel({
      tables: [{ assetId: "table:c1/dw/orders", name: "orders", display: "dw.orders", fields: [{ id: "f1", column: "amount" }] }],
      metrics: [{ assetId: "metric:dw/gmv", code: "GMV", caliber: "x", unit: "元", sourceTable: "orders", sourceFields: ["amount"] }],
      cleaningRules: [],
    })
    expect(fact.tables[0].fields[0].column).toBe("amount")
    expect(fact.metricAssets[0].code).toBe("GMV")
    expect(fact.cleaningAssetIds).toEqual([])
  })

  it("cleaning block 时返回 expected 模板与词表；按模板修正后 pass", () => {
    const wrong = alignSection({
      section: "cleaning",
      items: [{ id: "C-1", rule: "统一金额精度", phase: "preprocess", action: "金额精度归一", target: { table: "", fields: [], assetIds: [] } }],
      spec: baseSpec(),
      ctx,
    })
    expect(wrong.summary.block).toBe(1)
    expect(wrong.expected?.template).toBeTruthy()
    expect(wrong.expected?.vocabulary.phase).toContain("normalize-format")

    const fixed = alignSection({
      section: "cleaning",
      items: [
        {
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
        },
      ],
      spec: baseSpec(),
      ctx,
    })
    expect(fixed.summary.pass).toBe(1)
  })
})
