/**
 * req-doc 预算账本：默认 calls=60、tokens=200000，**只做建议性提示**。
 *
 * 与 diag/analysis 不同：超限不抛错、不阻断写作，只在工具返回里带
 * `budget: {over: true, ...}`，由编排器决定是否收敛。账本本身复用
 * `shared/lib/budget.ts`，不重写计数逻辑。
 */
import {
  budgetAdd,
  budgetSummary,
  createBudgetState,
  type BudgetCost,
  type BudgetState,
  type BudgetSummary,
} from "../../shared/lib/budget"
import { nowIso, readJson, updateJson } from "../../shared/lib/io"
import { workPath } from "./constants"

export const REQ_BUDGET_DEFAULTS = { calls: 60, tokens: 200_000 } as const

export function budgetPath(root: string): string {
  return workPath(root, "budget.json")
}

export function initBudget(root: string, limits: Partial<Record<"calls" | "tokens", number>> = {}): BudgetState {
  const existing = readJson<BudgetState>(budgetPath(root))
  if (existing) return existing
  const state = createBudgetState({
    calls: limits.calls ?? REQ_BUDGET_DEFAULTS.calls,
    tokens: limits.tokens ?? REQ_BUDGET_DEFAULTS.tokens,
  })
  updateJson<BudgetState>(budgetPath(root), () => state)
  return state
}

export function peekBudget(root: string): BudgetState {
  return readJson<BudgetState>(budgetPath(root)) ?? createBudgetState(REQ_BUDGET_DEFAULTS)
}

export type AdvisorySpend = {
  state: BudgetState
  summary: BudgetSummary
  over: boolean
}

/** 建议性记账：即使超限也写入，便于事后分析；绝不抛错。 */
export function spendAdvisory(root: string, cost: BudgetCost, label: string): AdvisorySpend {
  const result = updateJson<BudgetState>(budgetPath(root), (current) => {
    const base = current ?? createBudgetState(REQ_BUDGET_DEFAULTS)
    return budgetAdd(base, cost, label)
  })
  const state = result.value ?? createBudgetState(REQ_BUDGET_DEFAULTS)
  const summary = budgetSummary(state)
  return { state, summary, over: summary.exhausted }
}

/** 工具返回里可附带的一行预算摘要，避免把整本账塞进上下文。 */
export function budgetNote(root: string): {
  over: boolean
  calls: { used: number; limit: number | null; remaining: number | null }
  tokens: { used: number; limit: number | null; remaining: number | null }
} {
  const summary = budgetSummary(peekBudget(root))
  const pick = (dimension: "calls" | "tokens") => {
    const item = summary.dimensions.find((entry) => entry.dimension === dimension)
    return { used: item?.used ?? 0, limit: item?.limit ?? null, remaining: item?.remaining ?? null }
  }
  return { over: summary.exhausted, calls: pick("calls"), tokens: pick("tokens") }
}

export function now(): string {
  return nowIso()
}
