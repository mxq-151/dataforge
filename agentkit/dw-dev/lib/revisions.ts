/**
 * 变更前快照：契约与 G1/G2 规格在每次写入前留一份版本。
 *
 * 事实源仍是工作区的 `contracts/schema_contract.<runId>.json` 与 run 目录下的
 * `req_spec.yaml`/`metrics.yaml`；revisions/ 只是可追溯的版本切片，
 * 每条记录带 sha256 与时间戳，能定位到具体版本。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import { runDir } from "./constants"

export type RevisionKind = "contract" | "req_spec" | "metrics"

export type RevisionEntry = {
  version: string
  kind: RevisionKind
  file: string
  source: string
  sha256: string
  bytes: number
  capturedAt: string
}

export type RevisionIndex = {
  schemaVersion: 1
  runId: string
  updatedAt: string
  entries: RevisionEntry[]
}

export function revisionsDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "revisions")
}

export function revisionIndexPath(root: string, runId: string): string {
  return path.join(revisionsDir(root, runId), "index.json")
}

function readIndex(root: string, runId: string): RevisionIndex {
  return (
    readJson<RevisionIndex>(revisionIndexPath(root, runId)) ?? {
      schemaVersion: 1,
      runId,
      updatedAt: nowIso(),
      entries: [],
    }
  )
}

/**
 * 写前快照。文件不存在、内容与最新同 kind 快照一致时不重复留档。
 * 返回 null 表示没有产生新版本。
 */
export function snapshotBeforeWrite(
  root: string,
  runId: string,
  kind: RevisionKind,
  source: string,
): RevisionEntry | null {
  if (!fs.existsSync(source)) return null
  const content = fs.readFileSync(source)
  const sha256 = crypto.createHash("sha256").update(content).digest("hex")
  const index = readIndex(root, runId)
  const latest = [...index.entries].reverse().find((entry) => entry.kind === kind)
  if (latest?.sha256 === sha256) return null

  const stamp = nowIso().replace(/[-:]/g, "").replace(/\..+$/, "")
  const version = `${stamp}-${sha256.slice(0, 8)}`
  const dir = path.join(revisionsDir(root, runId), kind)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${version}${path.extname(source) || ".json"}`)
  fs.writeFileSync(file, content)

  const entry: RevisionEntry = {
    version,
    kind,
    file,
    source,
    sha256,
    bytes: content.byteLength,
    capturedAt: nowIso(),
  }
  index.entries.push(entry)
  index.updatedAt = entry.capturedAt
  writeJsonAtomic(revisionIndexPath(root, runId), index)
  return entry
}
