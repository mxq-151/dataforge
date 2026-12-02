/**
 * 单次问数的预算账本（纯数据结构，持久化交给 run.ts）。
 *
 * 预算口径（docs/qa-agent-design.md §5.3）：
 * - calls：单次问数工具调用 ≤ 12；
 * - retrieval：检索 ≤ 3；
 * - reasoning：推理 ≤ 2（合并 seeds 批量）；
 * - executions：SQL 执行 1 次 + 超时/空结果重试 ≤ 1；
 * - repairs：SQL 修复 ≤ 2 轮。
 *
 * `spend` 超限时不写入任何扣减，返回 ok=false 与超出的维度，由调用方决定
 * 硬失败还是软告警（qa-answer 只告警，不阻断交付）。
 */
import { nowIso } from "../../shared/lib/io"

export type QaBudgetDimension = "calls" | "retrieval" | "reasoning" | "executions" | "repairs"

export type QaBudgetLimits = Record<QaBudgetDimension, number>
export type QaBudgetUsage = Partial<Record<QaBudgetDimension, number>>
export type QaBudgetCost = Partial<Record<QaBudgetDimension, number>>

export type QaBudgetTrailEntry = {
  at: string
  label: string
  cost: QaBudgetCost
}

export type QaBudget = {
  limits: QaBudgetLimits
  usage: QaBudgetUsage
  trail: QaBudgetTrailEntry[]
}

export type QaBudgetSpendResult = {
  ok: boolean
  exceeded: QaBudgetDimension[]
  budget: QaBudget
  remaining: Partial<Record<QaBudgetDimension, number>>
}

export const DEFAULT_BUDGET_LIMITS: QaBudgetLimits = {
  calls: 12,
  retrieval: 3,
  reasoning: 2,
  executions: 2,
  repairs: 2,
}

const DIMENSIONS: QaBudgetDimension[] = ["calls", "retrieval", "reasoning", "executions", "repairs"]

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function createBudget(limits: Partial<QaBudgetLimits> = {}): QaBudget {
  return {
    limits: { ...DEFAULT_BUDGET_LIMITS, ...limits },
    usage: {},
    trail: [],
  }
}

export function budgetRemaining(budget: QaBudget): Partial<Record<QaBudgetDimension, number>> {
  const out: Partial<Record<QaBudgetDimension, number>> = {}
  for (const dimension of DIMENSIONS) {
    out[dimension] = Math.max(0, budget.limits[dimension] - (budget.usage[dimension] ?? 0))
  }
  return out
}

/** 记账；任一维度超限则整次不记账并返回 exceeded。 */
export function spendBudget(
  budget: QaBudget,
  cost: QaBudgetCost,
  label: string,
  at = nowIso(),
): QaBudgetSpendResult {
  const next: QaBudget = clone(budget)
  const exceeded: QaBudgetDimension[] = []
  for (const dimension of DIMENSIONS) {
    const delta = Math.max(0, cost[dimension] ?? 0)
    if (delta === 0) continue
    next.usage[dimension] = (next.usage[dimension] ?? 0) + Math.trunc(delta)
    if (next.usage[dimension] > next.limits[dimension]) exceeded.push(dimension)
  }
  if (exceeded.length > 0) {
    return { ok: false, exceeded, budget: clone(budget), remaining: budgetRemaining(budget) }
  }
  next.trail = [...next.trail, { at, label, cost: { ...cost } }].slice(-60)
  return { ok: true, exceeded: [], budget: next, remaining: budgetRemaining(next) }
}

export type QaBudgetSummary = {
  dimensions: Array<{ dimension: QaBudgetDimension; limit: number; used: number; remaining: number; over: boolean }>
  exhausted: boolean
}

export function budgetSummary(budget: QaBudget): QaBudgetSummary {
  const dimensions = DIMENSIONS.map((dimension) => {
    const limit = budget.limits[dimension]
    const used = budget.usage[dimension] ?? 0
    return { dimension, limit, used, remaining: Math.max(0, limit - used), over: used > limit }
  })
  return { dimensions, exhausted: dimensions.some((item) => item.over) }
}
