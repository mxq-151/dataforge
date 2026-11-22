/**
 * req-doc 预算：建议性上限，超限只提示、不抛错。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { seedRun } from "../test-helpers"
import { budgetNote, initBudget, peekBudget, spendAdvisory } from "./budget"
import reqBudget from "../tool/req-budget"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "req-doc-budget-"))
  seedRun(root)
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("req-doc 建议性预算", () => {
  it("init 后默认 calls=60、tokens=200000", () => {
    const state = initBudget(root)
    expect(state.limits).toEqual({ calls: 60, tokens: 200_000 })
    expect(peekBudget(root).limits.calls).toBe(60)
  })

  it("超限仍然记账，只标记 over", () => {
    initBudget(root, { calls: 1 })
    expect(spendAdvisory(root, { calls: 1 }, "first").over).toBe(false)
    const second = spendAdvisory(root, { calls: 1 }, "second")
    expect(second.over).toBe(true)
    expect(second.state.usage.calls).toBe(2)
    expect(second.summary.exhausted).toBe(true)
  })

  it("budgetNote 只回摘要，不回整本账", () => {
    initBudget(root)
    spendAdvisory(root, { calls: 1, tokens: 1000 }, "tool")
    const note = budgetNote(root)
    expect(note.calls.used).toBe(1)
    expect(note.calls.remaining).toBe(59)
    expect(note.tokens.used).toBe(1000)
    expect(note.over).toBe(false)
  })

  it("req-budget 超限仍返回 ok=true，只标记 over", async () => {
    initBudget(root, { calls: 1 })
    const result = JSON.parse(
      String(await reqBudget.execute({ action: "spend", calls: 2 }, { directory: root } as any)),
    )
    expect(result.ok).toBe(true)
    expect(result.over).toBe(true)
    expect(result.budget.calls.used).toBe(2)
  })

  it("req-budget pause/approve 可查询状态", async () => {
    initBudget(root)
    const paused = JSON.parse(
      String(await reqBudget.execute({ action: "pause", reason: "manual" }, { directory: root } as any)),
    )
    expect(paused.paused).toBe(true)
    const approved = JSON.parse(
      String(await reqBudget.execute({ action: "approve" }, { directory: root } as any)),
    )
    expect(approved.paused).toBe(false)
  })
})
