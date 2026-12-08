/**
 * 子 agent 上下文管理器——按父 agent 类各配一份业务策略。
 *
 * 上下文管理分两条线，都由管理器负责：
 * 1. 跨派发历史（dispatch ledger）：派发结束提炼落库（distill），派发前按目标相关性
 *    筛选注入（select），渲染成提示词章节（render）；
 * 2. 即时派发输入：父 facts + instruction → 子 agent input（buildInput），
 *    通用派发输入与各 agent 的业务字段取舍集中在这里。
 *
 * 约定：业务管理器用 `{ ...defaultContextManager, id, distill?, ... }` 展开，
 * 只覆盖有业务差异的方法；DSH dispatch 始终选择对应管理器，方法不需要判空。
 */
import {
  renderSubagentHistory,
  type SubagentRunRecord,
} from "./lib/subagent-context"
import type { ContextBudget, ContextBundle } from "./context-bundle"

/** distill 入参：一次刚结束的派发。 */
export interface DistillInput {
  agentId: string
  status: SubagentRunRecord["status"]
  output: unknown
  error: { code: string; message: string } | null
}

/** select 入参：即将派发某个子 agent，需要决定注入哪些历史。 */
export interface SelectInput {
  /** 本次要派发的子 agent ID。 */
  target: string
  /** 本次派发的指令。 */
  instruction: unknown
  /** 台账里的历史记录（已按存储层预算裁剪，时间线正序）。 */
  history: SubagentRunRecord[]
  /** 父 agent 当前 facts。 */
  facts: Record<string, unknown>
}

/** buildInput 入参：构造子 agent 的即时输入。 */
export interface BuildSubInputParams {
  parentInput: unknown
  instruction: unknown
  facts: Record<string, unknown>
  workspace?: string
  /** 同一 target 是否已有历史派发；用于区分首次完整切片与后续增量引用。 */
  priorTargetRuns?: number
  objective?: unknown
}

export interface MainContextInput {
  /** 当前阶段；initialState 时也会调用。 */
  state: string
  /** state-guard 累积事实（已按工具 observe 更新）。 */
  facts: Record<string, unknown>
  /** run 原始输入，用于提取显式文档/需求/表范围。 */
  input: unknown
  /** 工作区，供需要读取快照的策略使用；共享层不做 IO。 */
  workspace?: string
}

/**
 * 主 agent 上下文策略。
 *
 * 与 buildInput（子 agent 即时输入）不同：这里决定主 agent 每一轮在 facts
 * 之外还应该看到哪些阶段产物。返回值交给共享 buildContextBundle 统一裁剪和记录清单。
 */
export interface MainContextStrategy {
  /** run 首步上下文；缺省时使用 buildStageContext。 */
  buildInitialContext?(input: MainContextInput): ContextBundle
  /** 每次状态决策的阶段上下文；input.state 为当前阶段。 */
  buildStageContext(input: MainContextInput): ContextBundle
  budget?: Partial<ContextBudget>
  /**
   * 已由阶段上下文承载的大 facts 键；通用 facts 区不再重复注入。
   * 只列大字段，路径/hash/计数等小事实仍保留，便于状态机定位。
   */
  omitFactKeys?: string[]
}

export interface SubagentContextManager {
  /** 管理器所属父 agent ID；默认管理器为 "*"。 */
  id: string
  /**
   * 派发结束后的提炼：决定这条结论在台账里保留哪些业务字段。
   * 返回 undefined 走默认策略（原文截断保留）；只处理 completed 的已知子 agent，
   * 非 completed 的由 dispatch 兜底记 error。
   */
  distill(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined
  /** 派发前的历史筛选/排序（在存储层预算之内再做业务取舍）。 */
  select(input: SelectInput): SubagentRunRecord[]
  /** 历史记录 → 提示词文本；缺省时间线渲染。 */
  render(records: readonly SubagentRunRecord[]): string
  /** 即时派发输入构造。 */
  buildInput(params: BuildSubInputParams): Record<string, unknown>
  /** 可选：主 agent 初始/阶段上下文选择；不实现时使用通用 facts 摘要。 */
  main?: MainContextStrategy
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * 按「字段 → 数组上限」白名单提取；数组截到上限，缺失字段省略。
 * 大数组（evidence/metrics/tables…）在台账里只留摘要，原文由父 transcript 与
 * facts 承载——台账存的是跨派发仍可引用的结论骨架。
 */
export function pickFields(
  record: Record<string, unknown>,
  fields: Record<string, number | undefined>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, cap] of Object.entries(fields)) {
    const value = record[key]
    if (value === undefined) continue
    out[key] = Array.isArray(value) && cap !== undefined ? value.slice(0, cap) : value
  }
  return out
}

/** 默认的即时派发输入：父级 run input、instruction 与关键 facts 的通用形态。 */
function defaultBuildSubInput({ parentInput, instruction, facts }: BuildSubInputParams): Record<string, unknown> {
  const base = asRecord(parentInput)
  return {
    ...(base ?? { requestText: parentInput }),
    instruction: instruction ?? base?.instruction,
    artifactPath: facts.artifactPath,
    docHash: facts.docHash,
    domain: facts.domain,
    previousIssues: facts.lastReviewIssues ?? [],
    requirementSummary: facts.requirementSummary,
    designSummary: facts.designSummary,
    tables: facts.tables,
    designValidated: facts.designValidated,
    designModelHash: facts.designModelHash,
  }
}

/** 默认管理器：时间线全量（存储层预算内）、原文截断落库、通用渲染与输入构造。 */
export const defaultContextManager: SubagentContextManager = {
  id: "*",
  distill: () => undefined,
  select: ({ history }) => history,
  render: renderSubagentHistory,
  buildInput: defaultBuildSubInput,
}
