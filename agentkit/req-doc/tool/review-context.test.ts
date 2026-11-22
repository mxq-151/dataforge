/**
 * review-context 首轮携带 goalSelection 与 dataInventorySummary，复审不重复灌目录。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun } from "../test-helpers"
import reviewContext from "./review-context"

let root: string

function context() {
  return { directory: root } as any
}

function writeWork(name: string, value: unknown) {
  const dir = path.join(root, ".work")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value))
}

function writeSection(id: number, payload: unknown) {
  writeWork(`sec${id}.json`, { chapter: id, payload, submittedAt: "2026-01-01T00:00:00.000Z", revision: 1 })
}

async function run(args: Record<string, unknown>) {
  return JSON.parse(String(await reviewContext.execute(args as any, context())))
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-review-context-"))
  seedRun(root)
  writeSection(1, { businessGoal: "降低履约超时率" })
  writeSection(2, { scenes: [{ name: "超时跟踪" }] })
  writeSection(3, [{ name: "订单超时率" }])
  writeWork("goal-selection.json", {
    goal: "降低履约超时率",
    source: "derived",
    confidence: "high",
    audiences: ["履约运营"],
    decisionScenes: ["每日跟踪"],
    evidence: [{ kind: "indicator", ref: "order_timeout_rate" }],
  })
  writeWork("data-inventory.json", {
    status: "ok",
    source: "asset-catalog",
    stats: { tableCount: 1, indicatorCount: 1, qualityCount: 0, previewCount: 0 },
    tables: [{ id: 101, ref: "test_db.order_detail", name: "订单明细", detailStatus: "ok" }],
    indicators: [{ id: 7, name: "订单超时率", code: "order_timeout_rate", tableRef: "test_db.order_detail" }],
    quality: [],
    evidence: [{ kind: "table", id: 101, ref: "test_db.order_detail", name: "订单明细" }],
    gaps: [],
  })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("review-context：目标依据上下文", () => {
  it("首轮返回 goalSelection 与精简的 dataInventorySummary", async () => {
    const result = await run({ mode: "first" })
    expect(result.goalSelection).toMatchObject({ goal: "降低履约超时率", source: "derived", confidence: "high" })
    expect(result.dataInventorySummary).toMatchObject({ status: "ok", source: "asset-catalog" })
    expect(result.dataInventorySummary.tables).toHaveLength(1)
    expect(result.dataInventorySummary.indicators[0].code).toBe("order_timeout_rate")
  })

  it("复审仍给 goalSelection，但不重复灌 dataInventorySummary", async () => {
    const result = await run({ mode: "recheck" })
    expect(result.goalSelection).toMatchObject({ goal: "降低履约超时率" })
    expect(result.dataInventorySummary).toBeUndefined()
  })
})
