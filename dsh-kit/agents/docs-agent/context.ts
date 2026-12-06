/**
 * docs-agent 的上下文管理器——文档演进链业务。
 *
 * 与通用台账的差异：
 * - distill：按子 agent 结论类型提炼骨架。稿件类只留 artifactPath/docHash/domain/summary；
 *   审查类留 passed/summary/issues（≤8）与计数，丢 metrics/cleaningRules/qaRules 大数组
 *   （它们经 guard observe 已进父 facts，跨派发引用只需要结论与问题清单）；
 * - select：文档是版本演进链，旧稿会误导（审查要核对 docHash 是否最新稿）——
 *   每个稿件类子 agent 只保留最新一条；每个审查类子 agent 保留最近两条
 *   （最新结论 + 上一次结论，便于对比修复效果；docs 守卫回退上限 1 次，
 *   所以最近的未通过审查必然在这两条之内）。
 * - buildInput：docs 的 facts 字段（artifactPath/docHash/previousIssues/…）就是通用
 *   形态，直接沿用默认实现。
 */
import { defaultContextManager, pickFields, type DistillInput, type MainContextInput, type SelectInput, type SubagentContextManager } from "../../shared/context-manager"
import type { SubagentRunRecord } from "../../shared/lib/subagent-context"
import { buildContextBundle, factArray, factRecord, type ContextCandidate } from "../../shared/context-bundle"
import { readTextFile, sha256 } from "../../shared/lib/util"
import { assertDocumentPath } from "./tools/write"

/** 产出稿件/设计稿的子 agent。 */
const DOC_WRITER_AGENTS = new Set(["req-writer", "data-designer"])
/** 审查类子 agent。 */
const DOC_REVIEWER_AGENTS = new Set(["req-reviewer", "design-reviewer"])

function distillDocsOutput(input: DistillInput): { instruction?: unknown; output?: unknown } | undefined {
  if (input.status !== "completed") return undefined
  const output = input.output
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined
  const record = output as Record<string, unknown>
  switch (input.agentId) {
    case "req-writer":
      return { output: pickFields(record, { artifactPath: undefined, docHash: undefined, domain: undefined, summary: undefined }) }
    case "req-reviewer":
    case "design-reviewer":
      return {
        output: pickFields(record, {
          passed: undefined,
          summary: undefined,
          issues: 8,
          artifactPath: undefined,
          docHash: undefined,
          chapterCount: undefined,
          metricCount: undefined,
          cleaningRuleCount: undefined,
          qaRuleCount: undefined,
        }),
      }
    case "data-designer":
      return {
        output: pickFields(record, {
          artifactPath: undefined,
          docHash: undefined,
          designSummary: undefined,
          tables: 10,
        }),
      }
    default:
      // 未知子 agent：不提炼，走默认原文截断。
      return undefined
  }
}

function selectDocsHistory({ history }: SelectInput): SubagentRunRecord[] {
  const kept: SubagentRunRecord[] = []
  const writerSeen = new Set<string>()
  const reviewerCount = new Map<string, number>()
  // 从最新往回收集，保持时间线正序返回。
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const record = history[index]
    if (DOC_WRITER_AGENTS.has(record.agentId)) {
      // 稿件链：每类稿件只保留最新一条，旧版本已过时。
      if (writerSeen.has(record.agentId)) continue
      writerSeen.add(record.agentId)
    } else if (DOC_REVIEWER_AGENTS.has(record.agentId)) {
      // 审查链：最近两条（最新结论 + 上一次结论对比修复效果）。
      const count = reviewerCount.get(record.agentId) ?? 0
      if (count >= 2) continue
      reviewerCount.set(record.agentId, count + 1)
    }
    kept.push(record)
  }
  return kept.reverse()
}

function asInputRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  if (typeof input === "string" && input.trim()) return { docPath: input.trim() }
  return {}
}

function reviewIssues(facts: Record<string, unknown>): unknown[] {
  const issues = factArray(facts, "lastReviewIssues")
  return issues.slice(-8).map((item) => {
    if (!item || typeof item !== "object") return item
    const issue = item as Record<string, unknown>
    return {
      code: issue.code,
      severity: issue.severity,
      chapter: issue.chapter,
      path: issue.path,
      message: issue.message,
      repair: issue.repair,
      ownerStage: issue.ownerStage,
    }
  })
}

interface DocSnapshot {
  path: string
  exists: boolean
  hash?: string
  hashMatches?: boolean
  bytes?: number
  chapters?: Array<{ no: number; title: string }>
  error?: string
}

/** 只读文档骨架，不把全文塞进主 agent；正文由子 agent 用 docs-read 拉取。 */
function readDocSnapshot(workspace: string | undefined, path: string | undefined, expectedHash: unknown): DocSnapshot | undefined {
  if (!workspace || !path) return undefined
  let normalized: string
  try {
    normalized = assertDocumentPath(path)
  } catch {
    return { path, exists: false, error: "路径不符合需求文档白名单" }
  }
  try {
    const content = readTextFile(workspace, normalized)
    const chapters: Array<{ no: number; title: string }> = []
    for (const match of content.matchAll(/^##\s*(\d+)[.、\s]+([^\n]+)$/gm)) {
      chapters.push({ no: Number(match[1]), title: match[2].trim() })
    }
    const hash = sha256(content)
    return {
      path: normalized,
      exists: true,
      hash,
      ...(typeof expectedHash === "string" && expectedHash ? { hashMatches: expectedHash === hash } : {}),
      bytes: Buffer.byteLength(content),
      chapters,
    }
  } catch {
    return { path: normalized, exists: false }
  }
}

function docsCandidates(input: MainContextInput): ContextCandidate[] {
  const base = asInputRecord(input.input)
  const { state, facts } = input
  const artifactPath =
    (typeof facts.artifactPath === "string" ? facts.artifactPath : undefined) ??
    (typeof base.docPath === "string" ? base.docPath : undefined) ??
    (typeof base.documentPath === "string" ? base.documentPath : undefined)
  const docHash = facts.docHash ?? base.expectedDocHash ?? base.docHash
  const candidates: ContextCandidate[] = [
    {
      key: "docs.scope",
      sourceId: "run-input+facts",
      layer: "baseline",
      required: true,
      value: {
        artifactPath,
        docHash,
        domain: facts.domain ?? base.domain,
        objective: base.instruction ?? base.objective,
      },
    },
  ]

  const snapshot = readDocSnapshot(input.workspace, artifactPath, docHash)
  if (snapshot) {
    candidates.push({
      key: "docs.snapshot",
      sourceId: artifactPath ?? "docs-read",
      layer: "baseline",
      required: true,
      value: snapshot,
    })
  }

  const ruleCounts = {
    chapterCount: facts.chapterCount,
    metricCount: facts.metricCount,
    cleaningRuleCount: facts.cleaningRuleCount,
    qaRuleCount: facts.qaRuleCount,
  }
  if (Object.values(ruleCounts).some((value) => value !== undefined)) {
    candidates.push({
      key: "docs.rule-counts",
      sourceId: "review-facts",
      layer: "baseline",
      value: ruleCounts,
    })
  }

  const review = factRecord(facts, "lastReview")
  if (review || facts.lastReviewPassed !== undefined || factArray(facts, "lastReviewIssues").length > 0) {
    candidates.push({
      key: "docs.last-review",
      sourceId: "docs-dispatch(reviewer)",
      layer: state.includes("review") || state === "writing" || state === "designing" ? "stage" : "history",
      required: state.includes("review") || state === "writing" || state === "designing",
      value: {
        passed: facts.lastReviewPassed,
        summary: facts.lastReviewSummary,
        issues: reviewIssues(facts),
        review,
      },
    })
  }

  const tables = Array.isArray(facts.tables) ? facts.tables.slice(0, 40) : []
  const ddls = Array.isArray(facts.ddls) ? facts.ddls.slice(0, 80) : []
  if (state === "designing" || state === "design-review" || state === "finalize") {
    candidates.push({
      key: "docs.design-assets",
      sourceId: "data-designer",
      layer: "stage",
      itemCount: tables.length + ddls.length,
      value: { tables, ddls },
    })
  }

  if (state === "finalize") {
    const metrics = factArray(facts, "metrics")
    const cleaningRules = factArray(facts, "cleaningRules")
    const qaRules = factArray(facts, "qaRules")
    candidates.push({
      key: "docs.finalize-contract-data",
      sourceId: "req-review-facts",
      layer: "stage",
      required: true,
      itemCount: metrics.length + cleaningRules.length + qaRules.length,
      maxChars: 20_000,
      value: {
        metrics: metrics.slice(0, 200),
        cleaningRules: cleaningRules.slice(0, 200),
        qaRules: qaRules.slice(0, 200),
        omitted: {
          metrics: Math.max(0, metrics.length - 200),
          cleaningRules: Math.max(0, cleaningRules.length - 200),
          qaRules: Math.max(0, qaRules.length - 200),
        },
      },
    })
  }

  if (state === "intake" || state === "writing") {
    candidates.push({
      key: "docs.writing-scope",
      sourceId: "docs-guard",
      layer: "stage",
      required: true,
      value: {
        previousIssues: reviewIssues(facts),
        requirementSummary: facts.requirementSummary,
        note: "写作子 agent 自行读取最新稿与相关业务资源；父 agent 不重复注入全量正文",
      },
    })
  }

  return candidates
}

export const docsContextManager: SubagentContextManager = {
  ...defaultContextManager,
  id: "docs-agent",
  distill: distillDocsOutput,
  select: selectDocsHistory,
  main: {
    omitFactKeys: ["lastReviewIssues", "lastReview", "metrics", "cleaningRules", "qaRules", "tables", "ddls"],
    buildInitialContext: ({ facts, input, workspace }) =>
      buildContextBundle(docsCandidates({ state: "intake", facts, input, workspace }), {
        totalChars: 42_000,
        baselineRatio: 0.3,
        stageRatio: 0.5,
        historyRatio: 0.2,
      }),
    buildStageContext: ({ state, facts, input, workspace }) =>
      buildContextBundle(docsCandidates({ state, facts, input, workspace }), {
        totalChars: 42_000,
        baselineRatio: 0.3,
        stageRatio: 0.5,
        historyRatio: 0.2,
      }),
  },
}
