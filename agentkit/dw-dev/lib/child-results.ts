/**
 * dw-dev 子代理最新回传：每个 agent 只保留一份，覆盖写。
 *
 * 事实源是派发当轮的子代理输出（findings / gate_log / 报告）；
 * 这里只存结构化摘要，便于复盘“某个子代理当时回了什么”，不复制报告正文。
 */
import path from "node:path"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { runDir } from "./constants"

export type ChildResultRecord = {
  schemaVersion: 1
  agent: string
  stage: string | null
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

export function childResultsDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "child-results")
}

export function childResultPath(root: string, runId: string, agent: string): string {
  const safe = agent.trim().replace(/[^0-9A-Za-z._-]+/g, "-") || "unknown"
  return path.join(childResultsDir(root, runId), `${safe}.json`)
}

export function recordChildResult(
  root: string,
  runId: string,
  agent: string,
  input: Omit<ChildResultRecord, "schemaVersion" | "agent" | "recordedAt">,
): ChildResultRecord {
  const record: ChildResultRecord = {
    schemaVersion: 1,
    agent,
    ...input,
    recordedAt: nowIso(),
  }
  writeJsonAtomic(childResultPath(root, runId, agent), record)
  return record
}
