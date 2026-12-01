import { describe, expect, it } from "vitest"
import { buildDeliveryMap, buildHandoff } from "./delivery"
import { buildDocView } from "./model"
import { salesModel } from "./testdata"

describe("交付映射与 handoff v2", () => {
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
    // 发布版号不得进入交付映射（会经文件流入下游 agent）。
    expect(map.model).not.toHaveProperty("publishVersion")
    expect(map.model).not.toHaveProperty("modelVersion")
  })

  it("handoff 为 v2，domains 数组保留单条目指针与统计", () => {
    const model = salesModel()
    const handoff = buildHandoff({
      runId: "req-1",
      businessName: "销售",
      doc: {
        name: "销售",
        code: "doc",
        dir: "requirement-docs/销售",
        docPath: "/tmp/proj/requirement-docs/销售/销售_开发需求.md",
        deliveryPath: "/tmp/procs/runs/req-1/req-doc/outputs/domains/销售/delivery-map.json",
        tableCount: model.tables.length,
        metricCount: model.metrics.length,
        weak: false,
      },
      model: { contentHash: model.contentHash },
      finalizedAt: "2026-11-26T00:00:00.000Z",
    }) as Record<string, unknown> & { domains: Array<Record<string, unknown>> }

    expect(handoff).toMatchObject({ version: 2, kit: "req-doc", runId: "req-1", docDir: "requirement-docs" })
    expect(handoff.domains).toHaveLength(1)
    expect(handoff.domains[0]).toMatchObject({ code: "doc", tableCount: 2, metricCount: 2 })
    expect(String(handoff.domains[0].deliveryPath).startsWith("/")).toBe(true)
    expect((handoff.model as Record<string, unknown>).contentHash).toBe("sha256:abc")
  })
})
