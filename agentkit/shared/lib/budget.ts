/**
 * 跨 kit 的预算账本（L1 运行协议）。
 *
 * 只负责记账与查询：
 * - 维度可插拔：calls / bytes / rows / usd / tokens；
 * - `spend` 超限时不写入任何扣减，返回 `ok:false` 与 `exceeded`，由各 kit 决定硬失败还是软暂停；
 * - 阈值、硬/软策略、门禁行为仍留在各 kit，不在此处统一；
 * - 纯数据结构 + 可选持久化回调，不持有全局单例。
 */
import { nowIso } from "./io"

export type BudgetDimension = "calls" | "bytes" | "rows" | "usd" | "tokens"

export type BudgetLimits = Partial<Record<BudgetDimension, number>>
export type BudgetUsage = Partial<Record<BudgetDimension, number>>
export type BudgetCost = Partial<Record<BudgetDimension, number>>

export type BudgetTrailEntry = {
  at: string
  label: string
  cost: BudgetCost
}

export type BudgetState = {
  limits: BudgetLimits
  usage: BudgetUsage
  paused?: boolean
  pausedReason?: string
  pausedAt?: string
  updatedAt: string
  trail: BudgetTrailEntry[]
}

export type BudgetRemaining = Partial<Record<BudgetDimension, number | null>>

export type BudgetSpendResult = {
  ok: boolean
  exceeded: BudgetDimension[]
  state: BudgetState
  remaining: BudgetRemaining
  summary: BudgetSummary
}

export type BudgetSummary = {
  dimensions: Array<{
    dimension: BudgetDimension
    limit: number | null
    used: number
    remaining: number | null
    over: boolean
  }>
  paused: boolean
  pausedReason: string | null
  exhausted: boolean
}

const INTEGER_DIMENSIONS: BudgetDimension[] = ["calls", "bytes", "rows", "tokens"]

function sanitize(dimension: BudgetDimension, value: number | undefined): number {
  const number = Math.max(0, value ?? 0)
  return INTEGER_DIMENSIONS.includes(dimension) ? Math.trunc(number) : number
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function createBudgetState(limits: BudgetLimits = {}): BudgetState {
  return {
    limits: { ...limits },
    usage: {},
    updatedAt: nowIso(),
    trail: [],
  }
}

export function budgetPeek(state: BudgetState): BudgetState {
  return clone(state)
}

/** 无条件记账，不检查上限；用于「建议性上限」场景或先记账后判定。 */
export function budgetAdd(
  state: BudgetState,
  cost: BudgetCost,
  label: string,
  at = nowIso(),
): BudgetState {
  const usage: BudgetUsage = { ...state.usage }
  for (const dimension of Object.keys(cost) as BudgetDimension[]) {
    if (cost[dimension] === undefined) continue
    usage[dimension] = sanitize(dimension, (usage[dimension] ?? 0) + (cost[dimension] ?? 0))
  }
  return {
    ...state,
    usage,
    updatedAt: at,
    trail: [...state.trail, { at, label, cost: { ...cost } }].slice(-40),
  }
}

/** 超限时不修改 state；返回结果由调用方决定抛错或暂停。 */
export function budgetSpend(
  state: BudgetState,
  cost: BudgetCost,
  label: string,
  at = nowIso(),
): BudgetSpendResult {
  const next = budgetAdd(state, cost, label, at)
  const dimensions = Object.keys(cost) as BudgetDimension[]
  const exceeded = dimensions.filter((dimension) => {
    const limit = state.limits[dimension]
    return typeof limit === "number" && (next.usage[dimension] ?? 0) > limit
  })

  if (exceeded.length > 0) {
    return {
      ok: false,
      exceeded,
      state: clone(state),
      remaining: budgetRemaining(state),
      summary: budgetSummary(state),
    }
  }

  return {
    ok: true,
    exceeded: [],
    state: next,
    remaining: budgetRemaining(next),
    summary: budgetSummary(next),
  }
}

export function budgetPause(state: BudgetState, reason: string, at = nowIso()): BudgetState {
  return { ...state, paused: true, pausedReason: reason, pausedAt: at, updatedAt: at }
}

export function budgetApprove(state: BudgetState, at = nowIso()): BudgetState {
  const next = { ...state, paused: false, updatedAt: at }
  delete next.pausedReason
  delete next.pausedAt
  return next
}

export function budgetRemaining(state: BudgetState): BudgetRemaining {
  const out: BudgetRemaining = {}
  for (const dimension of Object.keys(state.limits) as BudgetDimension[]) {
    const limit = state.limits[dimension]
    if (typeof limit !== "number") {
      out[dimension] = null
      continue
    }
    out[dimension] = Math.max(0, limit - (state.usage[dimension] ?? 0))
  }
  return out
}

export function budgetSummary(state: BudgetState): BudgetSummary {
  const dimensions = (Object.keys(state.limits) as BudgetDimension[]).map((dimension) => {
    const limit = state.limits[dimension]
    const used = state.usage[dimension] ?? 0
    const numeric = typeof limit === "number" ? limit : null
    return {
      dimension,
      limit: numeric,
      used,
      remaining: numeric === null ? null : Math.max(0, numeric - used),
      over: numeric !== null && used > numeric,
    }
  })
  return {
    dimensions,
    paused: state.paused === true,
    pausedReason: state.pausedReason ?? null,
    exhausted: dimensions.some((item) => item.over),
  }
}

/**
 * 有状态门面：适合需要持久化的 kit。
 * `persist` 由调用方提供，负责写回 kit 自己的 state 文件；本类不碰文件路径。
 */
export class BudgetStore {
  private state: BudgetState
  private readonly persist?: (state: BudgetState) => void

  constructor(state: BudgetState, persist?: (state: BudgetState) => void) {
    this.state = clone(state)
    this.persist = persist
  }

  static init(limits: BudgetLimits = {}, persist?: (state: BudgetState) => void): BudgetStore {
    return new BudgetStore(createBudgetState(limits), persist)
  }

  peek(): BudgetState {
    return budgetPeek(this.state)
  }

  spend(cost: BudgetCost, label: string): BudgetSpendResult {
    const result = budgetSpend(this.state, cost, label)
    if (result.ok) {
      this.state = result.state
      this.persist?.(this.state)
    }
    return result
  }

  pause(reason: string): BudgetState {
    this.state = budgetPause(this.state, reason)
    this.persist?.(this.state)
    return this.peek()
  }

  approve(): BudgetState {
    this.state = budgetApprove(this.state)
    this.persist?.(this.state)
    return this.peek()
  }

  summary(): BudgetSummary {
    return budgetSummary(this.state)
  }
}
