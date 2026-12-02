import { describe, expect, it } from "vitest"
import { budgetRemaining, budgetSummary, createBudget, spendBudget } from "./budget"

describe("qa 预算账本", () => {
  it("默认预算与文档一致", () => {
    const budget = createBudget()
    expect(budget.limits).toMatchObject({ calls: 12, retrieval: 3, reasoning: 2, executions: 2, repairs: 2 })
    expect(budgetRemaining(budget).calls).toBe(12)
  })

  it("超限时整次不扣减并返回 exceeded", () => {
    let budget = createBudget({ calls: 2 })
    const first = spendBudget(budget, { calls: 1 }, "a")
    expect(first.ok).toBe(true)
    budget = first.budget
    const second = spendBudget(budget, { calls: 1 }, "b")
    expect(second.ok).toBe(true)
    budget = second.budget
    const third = spendBudget(budget, { calls: 1 }, "c")
    expect(third.ok).toBe(false)
    expect(third.exceeded).toEqual(["calls"])
    expect(third.budget.usage.calls).toBe(2)
    expect(third.budget.trail).toHaveLength(2)
  })

  it("多维度分别记账并可汇总", () => {
    let budget = createBudget()
    budget = spendBudget(budget, { retrieval: 3, reasoning: 2 }, "search").budget
    const summary = budgetSummary(budget)
    expect(summary.exhausted).toBe(false)
    expect(summary.dimensions.find((item) => item.dimension === "retrieval")).toMatchObject({ used: 3, remaining: 0 })
    const over = spendBudget(budget, { retrieval: 1 }, "more")
    expect(over.ok).toBe(false)
    expect(over.exceeded).toEqual(["retrieval"])
  })
})
