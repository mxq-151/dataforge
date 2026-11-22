/**
 * 预算记账：查询次数与返回行数。
 *
 * 与 task-diag 的 `calls/bytes` 是**不同语义**，因此不共用其 budget 模块
 * （那套绑定 `.diag` 路径、D05 码与扫描字节）。这里的硬失败是 A05，
 * 读写仍走 `shared/lib/io` 的写锁事务。
 */
import { budgetSpend, budgetSummary as sharedSummary, type BudgetState as SharedBudgetState } from "../../shared/lib/budget"
import { nowIso, readJson, updateJson } from "../../shared/lib/io"
import { CODES, LIMITS, budgetPath } from "./constants"
import { aError } from "./client"

export type BudgetCost = { queries?: number; rows?: number }

export type BudgetState = {
  runId: string
  limit: { queries: number; rows: number }
  used: { queries: number; rows: number }
  updatedAt: string
  trail: { at: string; label: string; queries: number; rows: number }[]
}

function toShared(state: BudgetState): SharedBudgetState {
  return {
    limits: { calls: state.limit.queries, rows: state.limit.rows },
    usage: { calls: state.used.queries, rows: state.used.rows },
    updatedAt: state.updatedAt,
    trail: state.trail.map((entry) => ({
      at: entry.at,
      label: entry.label,
      cost: { calls: entry.queries, rows: entry.rows },
    })),
  }
}

function fromShared(base: BudgetState, shared: SharedBudgetState): BudgetState {
  return {
    ...base,
    limit: {
      queries: shared.limits.calls ?? base.limit.queries,
      rows: shared.limits.rows ?? base.limit.rows,
    },
    used: {
      queries: shared.usage.calls ?? 0,
      rows: shared.usage.rows ?? 0,
    },
    updatedAt: shared.updatedAt,
    trail: shared.trail.map((entry) => ({
      at: entry.at,
      label: entry.label,
      queries: entry.cost.calls ?? 0,
      rows: entry.cost.rows ?? 0,
    })),
  }
}

function stateOf(runId: string): BudgetState {
  return {
    runId,
    limit: { queries: LIMITS.maxQueries, rows: LIMITS.maxRows },
    used: { queries: 0, rows: 0 },
    updatedAt: nowIso(),
    trail: [],
  }
}

export function initBudget(
  root: string,
  runId: string,
  limit?: { queries?: number; rows?: number },
): BudgetState {
  const existing = readJson<BudgetState>(budgetPath(root, runId))
  if (existing) return existing
  const next: BudgetState = {
    ...stateOf(runId),
    limit: {
      queries: limit?.queries ?? LIMITS.maxQueries,
      rows: limit?.rows ?? LIMITS.maxRows,
    },
  }
  updateJson<BudgetState>(budgetPath(root, runId), () => next)
  return next
}

export function peekBudget(root: string, runId: string): BudgetState {
  return readJson<BudgetState>(budgetPath(root, runId)) ?? stateOf(runId)
}

export type SpendResult = {
  state: BudgetState
  remaining: { queries: number; rows: number }
}

/** 扣减预算；超限抛 A05，且不写入任何扣减（保持账实一致）。 */
export function spend(root: string, runId: string, cost: BudgetCost, label: string): SpendResult {
  const queries = Math.max(0, Math.trunc(cost.queries ?? 0))
  const rows = Math.max(0, Math.trunc(cost.rows ?? 0))

  let exhausted: { queries: number; rows: number; limit: BudgetState["limit"] } | null = null

  const result = updateJson<BudgetState>(budgetPath(root, runId), (current) => {
    const base = current ?? stateOf(runId)
    const spent = budgetSpend(toShared(base), { calls: queries, rows }, label)
    if (!spent.ok) {
      exhausted = {
        queries: base.used.queries + queries,
        rows: base.used.rows + rows,
        limit: {
          queries: spent.state.limits.calls ?? base.limit.queries,
          rows: spent.state.limits.rows ?? base.limit.rows,
        },
      }
      return undefined
    }
    return fromShared(base, spent.state)
  })

  if (exhausted) {
    const hit = exhausted as { queries: number; rows: number; limit: BudgetState["limit"] }
    throw aError(
      CODES.BUDGET_EXHAUSTED,
      `预算耗尽：本次需要累计 ${hit.queries} 次查询 / ${hit.rows} 行，上限为 ${hit.limit.queries} 次 / ${hit.limit.rows} 行。请停止取数并输出「证据不足」。`,
    )
  }

  const state = result.value ?? stateOf(runId)
  return {
    state,
    remaining: {
      queries: Math.max(0, state.limit.queries - state.used.queries),
      rows: Math.max(0, state.limit.rows - state.used.rows),
    },
  }
}

export function budgetSummary(state: BudgetState): {
  queriesUsed: number
  queriesLimit: number
  rowsUsed: number
  rowsLimit: number
  queriesLeft: number
  rowsLeft: number
  exhausted: boolean
} {
  const summary = sharedSummary(toShared(state))
  const queries = summary.dimensions.find((item) => item.dimension === "calls")
  const rows = summary.dimensions.find((item) => item.dimension === "rows")
  return {
    queriesUsed: queries?.used ?? 0,
    queriesLimit: queries?.limit ?? 0,
    rowsUsed: rows?.used ?? 0,
    rowsLimit: rows?.limit ?? 0,
    queriesLeft: queries?.remaining ?? 0,
    rowsLeft: rows?.remaining ?? 0,
    exhausted: (queries?.remaining ?? 0) === 0 || (rows?.remaining ?? 0) === 0,
  }
}
