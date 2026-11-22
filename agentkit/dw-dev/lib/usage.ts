/**
 * 成本估算（设计文档 4.6）。
 *
 * 文档要求 usage_collector 确定性采集、禁止模型自报。opencode 会话的 usage 数据
 * 不在工具层可直接拿到，因此这里提供：
 * - 价目表加载（procs 下 `dw-dev/model_prices.yaml`，人工维护）；
 * - 由 state.recordUsage 写入的账本聚合（见 state.usageSummary）；
 * - init 阶段的预算预估（tables × 单表均耗 + 固定开销）。
 * 偏差：自动采集未接通时，record-usage 只能由宿主/人工注入，不能由模型自报。
 */
import path from "node:path"
import { readText } from "../../shared/lib/io"
import { procsRoot } from "../../shared/lib/procs"
import { parseYaml } from "./yaml"

export type ModelPrice = {
  inputPer1M: number
  outputPer1M: number
  cachedPer1M: number
  fixedOverheadUsd: number
  tokensPerTable: number
}

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "anthropic/claude-sonnet-4-5": {
    inputPer1M: 3,
    outputPer1M: 15,
    cachedPer1M: 0.3,
    fixedOverheadUsd: 0.2,
    tokensPerTable: 12_000,
  },
  "anthropic/claude-haiku-4-5": {
    inputPer1M: 0.8,
    outputPer1M: 4,
    cachedPer1M: 0.08,
    fixedOverheadUsd: 0.05,
    tokensPerTable: 4_000,
  },
  default: {
    inputPer1M: 3,
    outputPer1M: 15,
    cachedPer1M: 0.3,
    fixedOverheadUsd: 0.2,
    tokensPerTable: 12_000,
  },
}

export function loadPrices(root: string): Record<string, ModelPrice> {
  const text = readText(path.join(procsRoot(root), "dw-dev", "model_prices.yaml"))
  if (!text) return DEFAULT_PRICES
  try {
    const parsed = parseYaml(text) as { models?: Record<string, Record<string, unknown>> } | null
    const models = parsed?.models
    if (!models) return DEFAULT_PRICES
    const prices: Record<string, ModelPrice> = { ...DEFAULT_PRICES }
    for (const [model, value] of Object.entries(models)) {
      prices[model] = {
        inputPer1M: Number(value.input_per_1m ?? DEFAULT_PRICES.default.inputPer1M),
        outputPer1M: Number(value.output_per_1m ?? DEFAULT_PRICES.default.outputPer1M),
        cachedPer1M: Number(value.cached_per_1m ?? DEFAULT_PRICES.default.cachedPer1M),
        fixedOverheadUsd: Number(value.fixed_overhead_usd ?? DEFAULT_PRICES.default.fixedOverheadUsd),
        tokensPerTable: Number(value.tokens_per_table ?? DEFAULT_PRICES.default.tokensPerTable),
      }
    }
    return prices
  } catch {
    return DEFAULT_PRICES
  }
}

export function priceOf(prices: Record<string, ModelPrice>, model: string): ModelPrice {
  return prices[model] ?? prices.default
}

export function estimateCost(
  prices: Record<string, ModelPrice>,
  usage: { model: string; inputTokens: number; outputTokens: number; cachedTokens?: number },
): number {
  const price = priceOf(prices, usage.model)
  const cached = usage.cachedTokens ?? 0
  const inputCost = ((usage.inputTokens - cached) / 1_000_000) * price.inputPer1M
  const cachedCost = (cached / 1_000_000) * price.cachedPer1M
  const outputCost = (usage.outputTokens / 1_000_000) * price.outputPer1M
  return Number((inputCost + cachedCost + outputCost).toFixed(6))
}

/** init 预算预估：固定开销 + 表数 × 单表均耗（按 input/output 各半的 token 量折算）。 */
export function estimateBudget(prices: Record<string, ModelPrice>, model: string, tableCount: number): number {
  const price = priceOf(prices, model)
  const tokens = Math.max(1, tableCount) * price.tokensPerTable
  const tokenCost = (tokens / 1_000_000) * (price.inputPer1M + price.outputPer1M)
  return Number((price.fixedOverheadUsd + tokenCost).toFixed(4))
}
