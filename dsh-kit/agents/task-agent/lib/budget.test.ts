/**
 * Phase 3：task-diag 仍保持 calls/bytes 硬失败 D05。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { budgetSummary, initBudget, peekBudget, spend } from "./budget"
import { CODES } from "./constants"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "diag-budget-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("task-diag 预算", () => {
  it("正常扣减并保留 remaining", () => {
    initBudget(root, "r1", { calls: 2, bytes: 10 })
    const result = spend(root, "r1", { calls: 1, bytes: 4 }, "log")
    expect(result.remaining).toEqual({ calls: 1, bytes: 6 })
    expect(peekBudget(root, "r1").used).toEqual({ calls: 1, bytes: 4 })
  })

  it("超限抛 D05 且不写扣减", () => {
    initBudget(root, "r1", { calls: 1, bytes: 10 })
    spend(root, "r1", { calls: 1 }, "first")
    expect(() => spend(root, "r1", { calls: 1 }, "second")).toThrow()
    try {
      spend(root, "r1", { calls: 1 }, "third")
    } catch (error: any) {
      expect(error.code).toBe(CODES.BUDGET_EXHAUSTED)
    }
    expect(peekBudget(root, "r1").used.calls).toBe(1)
    expect(budgetSummary(peekBudget(root, "r1")).exhausted).toBe(true)
  })
})
