/**
 * Phase 3：data-analysis 仍保持 queries/rows 硬失败 A05。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { budgetSummary, initBudget, peekBudget, spend } from "./budget"
import { CODES } from "./constants"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ana-budget-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("data-analysis 预算", () => {
  it("queries 映射到共享 calls 维度，正常扣减", () => {
    initBudget(root, "r1", { queries: 2, rows: 10 })
    const result = spend(root, "r1", { queries: 1, rows: 4 }, "query")
    expect(result.remaining).toEqual({ queries: 1, rows: 6 })
    expect(peekBudget(root, "r1").used).toEqual({ queries: 1, rows: 4 })
  })

  it("超限抛 A05 且不写扣减", () => {
    initBudget(root, "r1", { queries: 1, rows: 10 })
    spend(root, "r1", { queries: 1 }, "first")
    try {
      spend(root, "r1", { queries: 1 }, "second")
      throw new Error("应当抛 A05")
    } catch (error: any) {
      expect(error.code).toBe(CODES.BUDGET_EXHAUSTED)
    }
    expect(peekBudget(root, "r1").used.queries).toBe(1)
    expect(budgetSummary(peekBudget(root, "r1")).exhausted).toBe(true)
  })
})
