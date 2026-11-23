/**
 * 子会话索引（只读证据；仅刷新派生的 state.json）。
 *
 * opencode 的 task 工具支持 `task_id`：传上次的 id 会在**同一子会话**里续跑，
 * 不再新建、不再重付系统提示与重读章节。这个工具把「哪章是谁写的、reviewer 是谁」
 * 压成一份映射，编排器修订/复审时按它取 id，不必翻 sec 文件或凭记忆。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { REQ_BUDGET_DEFAULTS } from "../lib/budget"
import { contextPacket } from "../../shared/lib/protocol"
import { refreshRunState } from "../lib/run-state"
import {
  CHAPTERS,
  CHAPTER_IDS,
  readJson,
  readRunState,
  secPath,
  workPath,
  type SectionState,
} from "../lib/constants"

type Entry = {
  chapter: number
  title: string
  agent: "chapter-writer" | "metrics-writer"
  taskId: string | null
  revision: number
  updatedAt: string
  /** 续跑策略：有 taskId 就复用原会话，否则只能新建。 */
  resume: "resume" | "new"
}

type ReviewFile = { reviewerSessionId?: string; updatedAt?: string }

export default tool({
  description:
    "返回每章 writer 子会话 id 与 reviewer 子会话 id。修订/复审时把它们作为 task 工具的 task_id 传入，复用同一子会话（不新建、不重读）。",
  args: {},
  async execute(_args, context) {
    const root = context.directory
    const entries: Entry[] = []
    for (const id of CHAPTER_IDS) {
      const state = readJson<SectionState>(secPath(root, id))
      if (!state) continue
      entries.push({
        chapter: id,
        title: CHAPTERS.find((chapter) => chapter.id === id)?.title ?? "",
        agent: id === 3 ? "metrics-writer" : "chapter-writer",
        taskId: state.writerSessionId ?? null,
        revision: state.revision,
        updatedAt: state.submittedAt,
        resume: state.writerSessionId ? "resume" : "new",
      })
    }
    const review = readJson<ReviewFile>(workPath(root, "review.json"))
    const missing = entries.filter((entry) => !entry.taskId).map((entry) => entry.chapter)

    const contextFile = readJson<any>(workPath(root, "context.json"))
    const state = refreshRunState(root)
    const inventory = readJson<any>(workPath(root, "data-inventory.json"))
    const goal = readJson<any>(workPath(root, "goal-selection.json"))
    const budget = readJson<{ limits?: Record<string, number>; usage?: Record<string, number> }>(
      workPath(root, "budget.json"),
    )
    const businessName = contextFile?.businessName ?? null
    const runState = readRunState(root)
    const runId =
      runState?.runId ??
      (typeof contextFile?.runId === "string" ? contextFile.runId : null) ??
      businessName
    // 派发前只给真实存在的证据：goal-selection 会被 S0 清理，旧路径清单不得再传给子代理。
    const evidenceCandidates = [
      workPath(root, "context.json"),
      workPath(root, "data-inventory.json"),
      workPath(root, "goal-selection.json"),
      workPath(root, "budget.json"),
    ]
    const evidencePaths = evidenceCandidates.filter((file) => fs.existsSync(file))
    const missingEvidence = evidenceCandidates.filter((file) => !fs.existsSync(file))
    const goalSelectionPath = fs.existsSync(workPath(root, "goal-selection.json"))
      ? workPath(root, "goal-selection.json")
      : null
    const packet = contextPacket({
      ...(runId ? { runId } : {}),
      ...(typeof goal?.goal === "string" ? { objective: goal.goal } : {}),
      target: businessName
        ? { businessName, targetFile: contextFile?.targetFile ?? null }
        : null,
      evidencePaths,
      constraints: [
        "只读证据文件，不改 procs 下的输入",
        "正文不得出现表名/字段名（R15）",
        "不得读工具实现或 node_modules",
      ],
      budget: budget?.limits ?? { ...REQ_BUDGET_DEFAULTS },
      returnContract: {
        format: "child-result-json",
        summaryMaxLines: 12,
        requiredFields: ["status", "summary", "evidenceRefs", "artifacts", "gaps", "budgetSpent", "needs"],
      },
      extras: {
        businessName,
        goalSelectionPath,
        missingEvidence,
        dataInventoryPath: workPath(root, "data-inventory.json"),
        dataInventoryStatus: inventory?.status ?? null,
        statePath: workPath(root, "state.json"),
        stage: state?.stage.current ?? null,
        existingMetricCount: Array.isArray(contextFile?.existingMetricNames)
          ? contextFile.existingMetricNames.length
          : 0,
        budgetUsage: budget?.usage ?? null,
        parentSessionId: runState?.parentSessionId ?? contextFile?.parentSessionId ?? null,
      },
    })

    return JSON.stringify({
      ok: true,
      runId: runId ?? null,
      businessName,
      contextPacket: packet,
      state: state
        ? {
            stage: state.stage.current,
            updatedAt: state.updatedAt,
            path: workPath(root, "state.json"),
          }
        : null,
      chapters: entries,
      reviewer: review?.reviewerSessionId
        ? { taskId: review.reviewerSessionId, resume: "resume", updatedAt: review.updatedAt ?? null }
        : null,
      missingSessionChapters: missing,
      protocol: {
        resume: "task_id",
        summary: "latest-delta",
        artifacts: "latest-revision",
        gaps: "carry-open",
        note: "续跑同一 task_id 时，summary 只写本次变更；artifacts 以最新 revision 为准；未声明 fixed 的旧 gaps 继续传递。",
      },
      note:
        missing.length > 0
          ? `第 ${missing.join("、")} 章没有记录 writerSessionId（旧版本提交），这些章节只能新建会话修订。`
          : "所有已提交章节都可按 taskId 复用原 writer 会话。",
    })
  },
})
