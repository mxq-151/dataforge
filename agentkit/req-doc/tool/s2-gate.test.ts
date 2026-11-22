/**
 * s2-gate 合并 R20：E20 只进 S2 门禁，不写 logic-errors，避免误伤 finalize。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun } from "../test-helpers"
import { workPath } from "../lib/constants"
import s2Gate from "./s2-gate"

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

async function run() {
  return JSON.parse(String(await s2Gate.execute({}, context())))
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-s2-"))
  seedRun(root)
  writeWork("data-inventory.json", { status: "ok", tables: [], indicators: [] })
  writeSection(1, {
    requirementId: "REQ-001",
    dataOwner: "交易数据组",
    businessGoal: "降低履约超时率",
    audiences: ["履约运营"],
    decisionScenes: ["每日跟踪"],
    expectedValue: "提升时效",
    goalSource: "derived",
    goalEvidence: [],
  })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("s2-gate：R20 合并", () => {
  it("derived 无依据时进入 blocking，并写入 logic.goalGrounding", async () => {
    const result = await run()
    expect(result.blocking).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "E20_GOAL_UNGROUNDED", chapter: 1 })]),
    )
    expect(result.logic.goalGrounding.skipped).toBe(false)
    expect(result.logic.goalGrounding.blocking).toBeGreaterThan(0)
    expect(result.files.goalGrounding).toBe(workPath(root, "goal-grounding.json"))
  })

  it("目录不可用时 R20 skip，不把 E20 放进 blocking", async () => {
    writeWork("data-inventory.json", { status: "auth" })
    const result = await run()
    expect(result.logic.goalGrounding.skipped).toBe(true)
    expect(result.blocking.some((item: any) => String(item.code).startsWith("E20_"))).toBe(false)
  })

  it("E20 不写入 logic-errors.json，避免 finalize 被误伤", async () => {
    await run()
    const logic = JSON.parse(fs.readFileSync(path.join(root, ".work", "logic-errors.json"), "utf8"))
    expect(logic.issues.some((item: any) => String(item.code).startsWith("E20_"))).toBe(false)
  })
})
