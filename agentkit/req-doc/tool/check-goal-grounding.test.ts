/**
 * R20 目标依据单测：只在该拦的时候拦，目录不可用/旧文档必须 skip。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun, testWorkPath } from "../test-helpers"
import checkGoalGrounding from "./check-goal-grounding"

let root: string

function context() {
  return { directory: root } as any
}

function writeWork(name: string, value: unknown) {
  const dir = path.join(root, ".work")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2))
}

function writeSection(id: number, payload: unknown) {
  writeWork(`sec${id}.json`, { chapter: id, payload, submittedAt: "2026-01-01T00:00:00.000Z", revision: 1 })
}

async function run() {
  return JSON.parse(String(await checkGoalGrounding.execute({}, context())))
}

const INVENTORY = {
  status: "ok",
  source: "asset-catalog",
  tables: [
    { id: 101, ref: "test_db.order_detail", name: "订单明细", comment: "订单明细表", detailStatus: "ok" },
  ],
  indicators: [{ id: 7, code: "order_timeout_rate", name: "订单超时率", tableRef: "test_db.order_detail" }],
  quality: [{ tableId: 101, tableRef: "test_db.order_detail", status: "ok", ruleCount: 0, errorCount: 0, problemRuleCount: 0 }],
  previews: [{ tableId: 101, tableRef: "test_db.order_detail", status: "ok", rowCount: 20 }],
  evidence: [
    { kind: "table", id: 101, ref: "test_db.order_detail", name: "订单明细", reason: "订单明细表" },
    { kind: "indicator", id: 7, ref: "order_timeout_rate", name: "订单超时率", reason: "关联表 test_db.order_detail" },
  ],
}

const BASE_SEC1 = {
  requirementId: "REQ-001",
  dataOwner: "交易数据组",
  businessGoal: "降低订单履约超时率",
  audiences: ["履约运营"],
  decisionScenes: ["每日超时订单跟踪"],
  expectedValue: "提升履约时效",
  goalSource: "derived",
  goalConfidence: "high",
  goalEvidence: [{ kind: "indicator", ref: "order_timeout_rate" }],
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-grounding-"))
  seedRun(root)
  writeWork("data-inventory.json", INVENTORY)
  writeSection(1, BASE_SEC1)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("check-goal-grounding：跳过场景", () => {
  it("旧文档没有 goalSource 时 skip", async () => {
    const { goalSource, ...old } = BASE_SEC1
    writeSection(1, old)
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.skippedReason).toContain("goalSource_missing")
  })

  it("data-inventory 缺失时 skip，不误判", async () => {
    fs.rmSync(testWorkPath(root, "data-inventory.json"))
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.skippedReason).toContain("inventory_missing")
  })

  it("data-inventory 为 auth 时 skip，不误判", async () => {
    writeWork("data-inventory.json", { ...INVENTORY, status: "auth" })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.skippedReason).toContain("inventory_auth")
  })
})

describe("check-goal-grounding：derived 目标", () => {
  it("derived 且 goalEvidence 为空报 E20_GOAL_UNGROUNDED", async () => {
    writeSection(1, { ...BASE_SEC1, goalEvidence: [] })
    const result = await run()
    expect(result.ok).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "E20_GOAL_UNGROUNDED", severity: "error" })]),
    )
  })

  it("derived 有依据但第 9 章没有确认问题时给 warning，不阻断", async () => {
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.blocking).toBe(0)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "E20_GOAL_UNCONFIRMED", severity: "warning" })]),
    )
  })

  it("第 9 章有对应确认问题时不报未确认", async () => {
    writeSection(9, {
      questions: [{ question: "业务目标「降低订单履约超时率」是根据现有数据推断的，请确认是否符合预期", impact: "不确认会影响指标选择与场景范围" }],
    })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.issues.some((item: any) => item.code === "E20_GOAL_UNCONFIRMED")).toBe(false)
  })

  it("derived-confirmed 不再要求第 9 章问题", async () => {
    writeSection(1, { ...BASE_SEC1, goalSource: "derived-confirmed" })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.issues).toHaveLength(0)
  })

  it("evidence 未在 inventory 命中时只给 warning", async () => {
    writeSection(1, { ...BASE_SEC1, goalEvidence: [{ kind: "table", ref: "test_db.not_exist" }] })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "E20_GOAL_EVIDENCE_UNKNOWN", severity: "warning" })]),
    )
  })

  it("inventory 为 partial 时仍检查，不 skip", async () => {
    writeWork("data-inventory.json", { ...INVENTORY, status: "partial" })
    const result = await run()
    expect(result.skipped).toBe(false)
  })
})

describe("check-goal-grounding：user 目标", () => {
  it("user 不要求数据依据，仅做场景一致性提示", async () => {
    writeSection(1, { ...BASE_SEC1, goalSource: "user" })
    writeSection(2, { scenes: [{ name: "门店库存周转" }] })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "E20_SCENE_GOAL_MISMATCH", severity: "info" })]),
    )
  })

  it("user 的场景与目标相关时不提示", async () => {
    writeSection(1, { ...BASE_SEC1, goalSource: "user" })
    writeSection(2, { scenes: [{ name: "订单履约超时跟踪" }] })
    const result = await run()
    expect(result.ok).toBe(true)
    expect(result.issues.some((item: any) => item.code === "E20_SCENE_GOAL_MISMATCH")).toBe(false)
  })
})
