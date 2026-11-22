/**
 * Phase 3 共享预算账本：只记账，不决定硬/软策略。
 */
import { describe, expect, it, vi } from "vitest"
import {
  BudgetStore,
  budgetAdd,
  budgetPause,
  budgetApprove,
  budgetSpend,
  budgetSummary,
  createBudgetState,
} from "../lib/budget"

describe("budgetSpend", () => {
  it("未超限时写入并返回剩余", () => {
    const state = createBudgetState({ calls: 2, bytes: 10 })
    const result = budgetSpend(state, { calls: 1, bytes: 4 }, "query")
    expect(result.ok).toBe(true)
    expect(result.state.usage).toEqual({ calls: 1, bytes: 4 })
    expect(result.remaining).toEqual({ calls: 1, bytes: 6 })
    expect(result.state.trail).toHaveLength(1)
  })

  it("超限时不写扣减，并返回超限维度", () => {
    const state = createBudgetState({ calls: 2 })
    const first = budgetSpend(state, { calls: 2 }, "first")
    const second = budgetSpend(first.state, { calls: 1 }, "second")
    expect(second.ok).toBe(false)
    expect(second.exceeded).toEqual(["calls"])
    expect(second.state.usage.calls).toBe(2)
    expect(second.state.trail).toHaveLength(1)
  })

  it("支持 rows/usd/tokens 多维度", () => {
    const state = createBudgetState({ rows: 10, usd: 1, tokens: 100 })
    const result = budgetSpend(state, { rows: 3, usd: 0.25, tokens: 40 }, "mixed")
    expect(result.ok).toBe(true)
    expect(result.state.usage).toEqual({ rows: 3, usd: 0.25, tokens: 40 })
  })
})

describe("budgetAdd / pause / approve", () => {
  it("budgetAdd 即使超限也记账，适合建议性上限", () => {
    const state = createBudgetState({ calls: 1 })
    const next = budgetAdd(state, { calls: 5 }, "over")
    expect(next.usage.calls).toBe(5)
    expect(budgetSummary(next).exhausted).toBe(true)
  })

  it("pause/approve 保留原因并可恢复", () => {
    const paused = budgetPause(createBudgetState({ usd: 1 }), "soft limit")
    expect(budgetSummary(paused).paused).toBe(true)
    expect(budgetSummary(paused).pausedReason).toBe("soft limit")
    const approved = budgetApprove(paused)
    expect(budgetSummary(approved).paused).toBe(false)
    expect(budgetSummary(approved).pausedReason).toBeNull()
  })
})

describe("BudgetStore", () => {
  it("只有成功 spend 才持久化", () => {
    const persist = vi.fn()
    const store = new BudgetStore(createBudgetState({ calls: 1 }), persist)
    expect(store.spend({ calls: 1 }, "ok").ok).toBe(true)
    expect(store.spend({ calls: 1 }, "over").ok).toBe(false)
    expect(persist).toHaveBeenCalledTimes(1)
    expect(store.peek().usage.calls).toBe(1)
  })
})
