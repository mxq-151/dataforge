/**
 * 子代理回传摘要：只保留每个 agent 的最新一轮，供清理与排障引用。
 * 全文仍在章节/审查/证据文件中，这里不保存长文本。
 */
import { nowIso, workPath, writeJsonAtomic } from "./constants"

export type ChildResultRecord = {
  schemaVersion: 1
  agent: string
  status: "ok" | "partial" | "failed" | "blocked"
  summary: string
  evidenceRefs: string[]
  artifacts: string[]
  gaps: string[]
  budgetSpent?: Record<string, number>
  needs?: string[]
  sessionId?: string
  recordedAt: string
}

function safeAgent(agent: string): string {
  const cleaned = agent.trim().replace(/[^0-9A-Za-z._-]+/g, "-")
  return cleaned || "unknown"
}

export function recordChildResult(
  root: string,
  agent: string,
  input: Omit<ChildResultRecord, "schemaVersion" | "agent" | "recordedAt">,
): void {
  const record: ChildResultRecord = {
    schemaVersion: 1,
    agent,
    ...input,
    recordedAt: nowIso(),
  }
  writeJsonAtomic(workPath(root, "child-results", `${safeAgent(agent)}.json`), record)
}
