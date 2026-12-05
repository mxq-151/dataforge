/**
 * 主 agent 上下文包：共享预算、裁剪、清单与渲染原语。
 *
 * 与 SubagentContextManager 的分工：
 * - 各 agent 的 ContextManager 决定“当前阶段需要哪些字段/产物”；
 * - 本模块只负责把候选 section 按预算裁剪、生成 ContextSection 清单并渲染；
 * - 不包含 docs/code 的业务取舍，也不访问网络或文件系统。
 */
import crypto from "node:crypto"

export type ContextLayer = "baseline" | "stage" | "history" | "facts"

export interface ContextCandidate {
  /** 稳定键，如 doc.snapshot / code.plan / review.issues。 */
  key: string
  /** 来源标识（工具、产物路径或事实键），用于审计。 */
  sourceId: string
  layer: ContextLayer
  /** 必需项：预算不足时保留摘要/引用，不能静默丢弃。 */
  required?: boolean
  /** 原始条目数；单值对象记 1。 */
  itemCount?: number
  /** 策略已经裁剪后实际保留的条目数（如 issues 只保留最近 12 条）。 */
  returnedCount?: number
  /** 直接提供文本；否则将 value JSON 序列化。 */
  text?: string
  value?: unknown
  /** 该 section 的字符上限；缺省使用层预算。 */
  maxChars?: number
  warnings?: string[]
}

export interface ContextSection {
  key: string
  sourceId: string
  layer: ContextLayer
  required: boolean
  itemCount: number
  returnedCount: number
  omittedCount: number
  chars: number
  hash: string
  truncated: boolean
  warnings: string[]
}

export interface ContextBundle {
  /** 可直接插入提示词的章节正文（不含外层标题）。 */
  text: string
  sections: ContextSection[]
  totalChars: number
  omittedCount: number
}

export interface ContextBudget {
  /** facts + 基线 + 阶段资源的总字符预算。 */
  totalChars: number
  baselineRatio: number
  stageRatio: number
  historyRatio: number
}

/**
 * 默认按 30% 基线 / 45% 阶段 / 25% 历史分配；调用方可按模型窗口覆盖。
 * 这里的 history 指 facts 中的上次审查、最近问题等，不包含独立的子 agent 台账章节。
 */
export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  totalChars: 32_000,
  baselineRatio: 0.3,
  stageRatio: 0.45,
  historyRatio: 0.25,
}

function hashText(text: string): string {
  return `sha256:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)}`
}

function serializeCandidate(candidate: ContextCandidate): string {
  if (candidate.text !== undefined) return candidate.text
  if (candidate.value === undefined) return ""
  if (typeof candidate.value === "string") return candidate.value
  try {
    return JSON.stringify(candidate.value, null, 2)
  } catch {
    return String(candidate.value)
  }
}

function countItems(value: unknown, fallback?: number): number {
  if (fallback !== undefined) return fallback
  return Array.isArray(value) ? value.length : value === undefined ? 0 : 1
}

/**
 * 按字符预算裁剪文本。优先保留头部（结构化 JSON 的关键字段通常在前），
 * 但对数组会优先保留末尾的最近记录；调用方应提前按相关性排序。
 */
function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  if (maxChars <= 0) return { text: "", truncated: true }
  const marker = `\n…[truncated ${text.length - maxChars} chars; full content retained at source]`
  const keep = Math.max(0, maxChars - marker.length)
  return { text: `${text.slice(0, keep)}${marker}`, truncated: true }
}

function renderSection(candidate: ContextCandidate, body: string): string {
  return `### ${candidate.key}\n${body}`
}

/**
 * 构建上下文包。
 *
 * 规则：
 * 1. 先按 layer 分配预算，required section 在同层优先；
 * 2. 单 section 可通过 maxChars 进一步收窄；
 * 3. 超预算的 section 记录 omitted/truncated，不伪造完整内容；
 * 4. 空 section 不输出，也不占预算。
 */
export function buildContextBundle(
  candidates: ContextCandidate[],
  budget: Partial<ContextBudget> = {},
): ContextBundle {
  const resolved: ContextBudget = { ...DEFAULT_CONTEXT_BUDGET, ...budget }
  const layerBudgets: Record<ContextLayer, number> = {
    baseline: Math.floor(resolved.totalChars * resolved.baselineRatio),
    stage: Math.floor(resolved.totalChars * resolved.stageRatio),
    history: Math.floor(resolved.totalChars * resolved.historyRatio),
    // facts 作为向后兼容的兜底分类，与 stage 共用额度。
    facts: Math.floor(resolved.totalChars * resolved.stageRatio),
  }
  const used: Record<ContextLayer, number> = { baseline: 0, stage: 0, history: 0, facts: 0 }
  const sections: ContextSection[] = []
  const blocks: string[] = []

  const ordered = [...candidates].sort((left, right) => {
    if (Boolean(left.required) !== Boolean(right.required)) return left.required ? -1 : 1
    return 0
  })

  for (const candidate of ordered) {
    const raw = serializeCandidate(candidate)
    if (!raw.trim()) continue
    const totalItems = countItems(candidate.value, candidate.itemCount)
    const strategyReturned = candidate.returnedCount ?? totalItems
    const layerRemaining = layerBudgets[candidate.layer] - used[candidate.layer]
    const maxChars = Math.max(0, Math.min(layerRemaining, candidate.maxChars ?? Number.POSITIVE_INFINITY))
    // required 且层预算耗尽时仍给一个引用位，避免完全丢失产物定位信息。
    const allowance = candidate.required && maxChars === 0 ? Math.min(raw.length, 240) : maxChars
    const clipped = clipText(raw, allowance)
    if (!clipped.text) {
      sections.push({
        key: candidate.key,
        sourceId: candidate.sourceId,
        layer: candidate.layer,
        required: Boolean(candidate.required),
        itemCount: totalItems,
        returnedCount: 0,
        omittedCount: totalItems,
        chars: 0,
        hash: hashText(raw),
        truncated: true,
        warnings: [...(candidate.warnings ?? []), "section 因层预算耗尽未注入"],
      })
      continue
    }
    used[candidate.layer] += clipped.text.length
    const returnedCount = clipped.truncated
      ? Math.max(0, Math.min(strategyReturned, Math.floor(strategyReturned * (clipped.text.length / raw.length))))
      : strategyReturned
    sections.push({
      key: candidate.key,
      sourceId: candidate.sourceId,
      layer: candidate.layer,
      required: Boolean(candidate.required),
      itemCount: totalItems,
      returnedCount,
      omittedCount: Math.max(0, totalItems - returnedCount),
      chars: clipped.text.length,
      hash: hashText(raw),
      truncated: clipped.truncated,
      warnings: candidate.warnings ?? [],
    })
    blocks.push(renderSection(candidate, clipped.text))
  }

  return {
    text: blocks.join("\n\n"),
    sections,
    totalChars: blocks.reduce((total, block) => total + block.length, 0),
    omittedCount: sections.reduce((total, section) => total + section.omittedCount, 0),
  }
}

/** 将 ContextBundle 包成固定的提示词章节；空包返回空串。 */
export function renderContextBundle(bundle: ContextBundle, title = "## 阶段上下文"): string {
  if (!bundle.text) return ""
  return `${title}\n以下内容由代码按当前阶段选择；需要正文时使用对应读取工具，不要假设摘要包含全部细节。\n\n${bundle.text}`
}

/** 从 facts 中安全取对象/数组，避免各 agent 重复写类型守卫。 */
export function factRecord(facts: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = facts[key]
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

export function factArray(facts: Record<string, unknown>, key: string): unknown[] {
  return Array.isArray(facts[key]) ? (facts[key] as unknown[]) : []
}

/** 只保留白名单字段；用于把大 facts 收缩成阶段摘要。 */
export function pickFactFields(
  facts: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    if (facts[field] !== undefined) out[field] = facts[field]
  }
  return out
}
