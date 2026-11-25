import { describe, expect, it } from "vitest"
import { buildDeliveryMap, buildHandoff, uniqueHandoffDomains } from "./delivery"
import { buildDomainView } from "./model"
import { salesDataset } from "./testdata"

describe("交付映射与 handoff v2", () => {
  it("交付映射指标行带前端固定消费键", () => {
    const dataset = salesDataset()
    const view = buildDomainView(dataset, dataset.domains[0], "销售")
    const map = buildDeliveryMap(view, dataset) as {
      metrics: Array<Record<string, unknown>>
      tables: Array<{ fields: unknown[] }>
      dataset: Record<string, unknown>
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
    expect(map.metrics[1]).toMatchObject({ code: "PAY_RATE", domainCode: "sales", unit: "%", timeField: "dw.orders.dt" })
    expect(map.tables[1].fields).toHaveLength(3)
    expect(map.dataset).toMatchObject({ snapshotId: "snap-1", instanceVersion: 5, status: "ok" })
  })

  it("handoff 为 v2，指针保留绝对路径与域统计", () => {
    const dataset = salesDataset()
    const handoff = buildHandoff({
      runId: "req-1",
      projectKey: "proj",
      businessName: "销售",
      domains: [
        {
          name: "销售",
          code: "sales",
          dir: "requirement-docs/销售",
          docPath: "/tmp/proj/requirement-docs/销售/销售_开发需求.md",
          deliveryPath: "/tmp/procs/runs/req-1/req-doc/outputs/domains/销售/delivery-map.json",
          tableCount: 2,
          metricCount: 2,
          weak: false,
        },
      ],
      dataset,
      finalizedAt: "2026-11-25T00:00:00.000Z",
    }) as Record<string, unknown> & { domains: Array<Record<string, unknown>> }

    expect(handoff).toMatchObject({ version: 2, kit: "req-doc", runId: "req-1", docDir: "requirement-docs" })
    expect(handoff.domains[0]).toMatchObject({ code: "sales", tableCount: 2, metricCount: 2 })
    expect(String(handoff.domains[0].deliveryPath).startsWith("/")).toBe(true)
    expect((handoff.dataset as Record<string, unknown>).snapshotId).toBe("snap-1")
  })

  it("同名域目录去重时追加域码", () => {
    const base = {
      name: "销售",
      docPath: "/a",
      deliveryPath: "/b",
      tableCount: 1,
      metricCount: 1,
      weak: false,
    }
    const result = uniqueHandoffDomains([
      { ...base, code: "sales", dir: "requirement-docs/销售" },
      { ...base, code: "sales_eu", dir: "requirement-docs/销售" },
    ])
    expect(result.map((item) => item.dir)).toEqual(["requirement-docs/销售", "requirement-docs/销售-sales_eu"])
  })
})
