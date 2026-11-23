/**
 * 子代理回传摘要：只保留每个 agent 的最新一轮，供清理与排障引用。
 * 全文仍在章节/审查/证据文件中，这里不保存长文本。
 */
import fs from "node:fs"
import path from "node:path"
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

export type EvidenceRefCheck =
  | { ok: true; paths: string[] }
  | { ok: false; code: "E_ARG_EVIDENCE_MISSING" | "E_ARG_EVIDENCE_NOT_FOUND"; message: string; missing: string[] }

/**
 * 子代理提交前强制校验 evidenceRefs：空数组视为未提供证据，不存在的路径视为拿到了过期清单。
 * 相对路径按工作区 root 解析；绝对路径原样使用。
 */
export function validateEvidenceRefs(root: string, refs: string[] | undefined): EvidenceRefCheck {
  const unique = [...new Set((refs ?? []).map((item) => item.trim()).filter(Boolean))]
  if (unique.length === 0) {
    return {
      ok: false,
      code: "E_ARG_EVIDENCE_MISSING",
      message:
        "必须传 evidenceRefs（本次写作实际读取的证据文件路径）。空数组视为未提供证据，提交被拒绝；请从 ContextPacket evidencePaths 中取真实存在的路径。",
      missing: [],
    }
  }
  const resolved = unique.map((item) => (path.isAbsolute(item) ? item : path.resolve(root, item)))
  const missing = resolved.filter((item) => !fs.existsSync(item))
  if (missing.length > 0) {
    return {
      ok: false,
      code: "E_ARG_EVIDENCE_NOT_FOUND",
      message:
        "evidenceRefs 含不存在的文件，提交被拒绝。请只传 ContextPacket evidencePaths 中真实存在的路径；不要使用旧路径清单或自行拼接。",
      missing,
    }
  }
  return { ok: true, paths: resolved }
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
