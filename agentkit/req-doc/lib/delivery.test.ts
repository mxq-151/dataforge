import { describe, expect, it } from "vitest"
import { buildDeliveryMap } from "./delivery"
import { buildHandoffV3, advanceProposal, computeReadiness, type ProposalRecord } from "./handoff"
import { buildDocView } from "./model"
import { emptySpec, type ReqSpec } from "./spec"
import { salesModel } from "./testdata"

function specFixture(): ReqSpec {
  const model = salesModel()
  const spec = emptySpec({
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
      assetCount: model.assetCount ?? 9,
      retrieval: { status: "HIT", terms: ["销售"], counts: { table: 2 }, relaxed: false },
    },
  })
  spec.metrics.push({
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
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.cleaningRules.push({
    id: "C-1",
    assetId: null,
    proposedId: "cleaning:dw/orders/CLN_ORDER_001/v1",
    status: "proposed",
    ruleCode: "CLN_ORDER_001",
    phase: "fill-missing-nonkey",
    action: "fill-missing",
    target: { table: "orders", fields: ["amount"], assetIds: ["field:c1/dw/orders/amount"] },
    scope: "field",
    params: { value: 0 },
    idempotency: "idempotent",
    materialization: "logical",
    provenance: { source: "user", basis: ["用户需求原文：缺金额按 0 处理"], confidence: "high" },
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.delivery.push({
    id: "D-1",
    assetId: null,
    proposedId: "delivery:dw/sales",
    status: "proposed",
    name: "销售看板",
    layerCode: "ads",
    deliveredTables: ["dw.orders"],
    metrics: ["M-1"],
    validation: { status: "pass", checks: {}, notes: [] },
  })
  spec.openQuestions.push({
    id: "S-1",
    question: "渠道维度是否需要拆分线上线下？",
    category: "scope",
    blocking: false,
    affects: ["M-1"],
    status: "open",
    proposedId: "question:dw_sales/q_001",
    source: "user",
  })
  return spec
}

describe("交付映射与 handoff v3", () => {
  it("交付映射指标行带前端固定消费键", () => {
    const model = salesModel()
    const view = buildDocView(model, "销售")
    const map = buildDeliveryMap(view, { contentHash: model.contentHash }) as {
      metrics: Array<Record<string, unknown>>
      tables: Array<{ fields: unknown[] }>
      model: Record<string, unknown>
    }
    expect(map.metrics).toHaveLength(2)
    for (const metric of map.metrics) {
      expect(metric).toHaveProperty("shortName")
      expect(metric).toHaveProperty("name")
      expect(metric).toHaveProperty("domainCode")
      expect(metric).toHaveProperty("formula")
      expect(metric).toHaveProperty("unit")
      expect(metric).toHaveProperty("timeField")
    }
    expect(map.metrics[1]).toMatchObject({ code: "PAY_RATE", unit: "%", timeField: "dt" })
    expect(map.tables[1].fields).toHaveLength(3)
    expect(map.model).toMatchObject({ contentHash: "sha256:abc" })
    expect(map.model).not.toHaveProperty("publishVersion")
    expect(map.model).not.toHaveProperty("modelVersion")
  })

  it("handoff v3 携带 spec/doc 哈希、覆盖度、readiness 与完整 proposals", () => {
    const spec = specFixture()
    const handoff = buildHandoffV3({
      spec,
      runId: "req-1",
      specPath: "/tmp/req/requirement-spec.json",
      specHash: "sha256:spec",
      docPath: "/tmp/req/销售_开发需求.md",
      docHash: "sha256:doc",
      deliveryMapPath: "/tmp/req/delivery-map.json",
      createdAt: "2026-12-02T10:20:00+08:00",
    })
    expect(handoff.version).toBe(3)
    expect(handoff.binding.publishVersionRef).toBe("run")
    expect(handoff.requirement).toMatchObject({ specId: "REQ-sales-20261202-a1b2", specHash: "sha256:spec", docHash: "sha256:doc" })
    expect(handoff.coverage).toMatchObject({ metrics: 1, cleaningRules: 1, deliveryObjects: 1, blockingOpenQuestions: 0 })
    expect(handoff.proposals.map((item) => item.reqRef).sort()).toEqual(["C-1", "S-1"])
    expect(handoff.readiness.dwDev).toBe("ready")
  })

  it("proposals 状态机只前进，被拒时保持原状", () => {
    expect(advanceProposal("not-pushed", "pushed")).toBe("pushed")
    expect(advanceProposal("pushed", "approval-pending")).toBe("approval-pending")
    expect(advanceProposal("approval-pending", "published")).toBe("published")
    expect(advanceProposal("published", "pushed")).toBe("published")
    expect(advanceProposal("pushed", "rejected")).toBe("pushed")
  })

  it("readiness：校验 block → blocked；force 只降级为 warning；阻断问题不可豁免", () => {
    const spec = specFixture()
    spec.metrics[0].validation = { status: "block", checks: {}, notes: [] }
    expect(computeReadiness(spec).dwDev).toBe("blocked")
    expect(computeReadiness(spec, { forced: true }).dwDev).toBe("partial")

    const blockedQuestion = specFixture()
    blockedQuestion.openQuestions[0].blocking = true
    expect(computeReadiness(blockedQuestion, { forced: true }).dwDev).toBe("blocked")
  })

  it("已有 proposals 状态不被重置", () => {
    const spec = specFixture()
    const previous: ProposalRecord[] = [
      {
        reqRef: "C-1",
        kind: "cleaning",
        proposedId: "cleaning:dw/orders/CLN_ORDER_001/v1",
        status: "approval-pending",
        approvalIds: [123],
        assetId: null,
        assetVersion: null,
        updatedAt: "2026-12-02T10:30:00+08:00",
      },
    ]
    const handoff = buildHandoffV3({
      spec,
      runId: "req-1",
      specPath: "/s.json",
      specHash: "sha256:s",
      docPath: "/d.md",
      docHash: "sha256:d",
      deliveryMapPath: "/m.json",
      previousProposals: previous,
    })
    const record = handoff.proposals.find((item) => item.reqRef === "C-1")!
    expect(record.status).toBe("approval-pending")
    expect(record.approvalIds).toEqual([123])
  })
})
