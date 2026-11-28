import { describe, expect, it } from "vitest"
import { composeSql } from "./compose"
import { resolveMetric } from "./index"
import { renderReport, type ReportInput } from "./report"
import { analysisDataset } from "./testdata"

const dataset = analysisDataset()

function baseInput(overrides: Partial<ReportInput> = {}): ReportInput {
  const metric = resolveMetric(dataset, "GMV").metric!
  const compose = composeSql(dataset, { metricCodes: ["GMV"] })
  return {
    runId: "AN-20260101-000000-abcd",
    question: "最近一周成交总额趋势如何？",
    analysisType: "trend",
    createdAt: "2026-01-01T00:00:00.000Z",
    dataset: {
      publishVersion: dataset.publishVersion,
      contentHash: dataset.contentHash,
      releaseVersion: dataset.releaseVersion,
      status: dataset.status,
      integrity: dataset.integrity,
      gating: dataset.gating,
      resolvedBy: dataset.resolvedBy,
      unverifiedScope: [],
      warnings: [],
    },
    metrics: [metric],
    drafts: [{ metricCodes: ["GMV"], sql: compose.sql, assumptions: compose.assumptions, caveats: compose.caveats }],
    ...overrides,
  }
}

describe("analysis report", () => {
  it("renders 6 sections with version, metrics and the query draft", () => {
    const text = renderReport(baseInput())
    for (let index = 1; index <= 6; index += 1) {
      expect(text).toMatch(new RegExp(`^## ${index}\\.`, "m"))
    }
    expect(text).toContain("v7")
    expect(text).toContain("sha256:abc")
    expect(text).toContain("成交总额")
    expect(text).toContain("```sql")
    expect(text).toContain("sum(amount) AS gmv")
    expect(text).toContain("趋势")
  })

  it("states that no data conclusion exists when queries were not executed", () => {
    const text = renderReport(baseInput())
    expect(text).toContain("未形成数据结论")
    expect(text).toContain("本套件不执行查询")
    expect(text).not.toContain("同比上升")
  })

  it("keeps supplied conclusions scoped and lists caveats and warnings", () => {
    const text = renderReport(
      baseInput({
        conclusions: ["口径一致，待执行查询后确认趋势方向"],
        dataset: { ...baseInput().dataset, warnings: ["E_SNAPSHOT_UNVERIFIED: 1 个实体未验证"] },
        drafts: [{ metricCodes: ["NET_GMV"], caveats: ["E_COMPOSE_DERIVED_MANUAL: 需人工展开"] }],
      }),
    )
    expect(text).toContain("口径一致，待执行查询后确认趋势方向")
    expect(text).toContain("E_SNAPSHOT_UNVERIFIED")
    expect(text).toContain("E_COMPOSE_DERIVED_MANUAL")
    expect(text).toContain("当前仅为口径与草案级结论")
  })
})
