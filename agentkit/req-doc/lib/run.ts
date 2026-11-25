/** req-doc run 状态（procs 目录）。事实源是本体快照 + 渲染产物，这里只存指针。 */
import path from "node:path"
import fs from "node:fs"
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import { kitRoot, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { makeRunId, procsReqDocRoot } from "./constants"
import { datasetSummary, type OntologyDataset } from "../../shared/lib/dataset"

export type DomainRunState = {
  name: string
  dir: string
  docPath: string
  deliveryPath: string
  renderedAt: string
  revision: number
  warnings: string[]
}

export type ReqRunState = {
  version: 1
  kit: "req-doc"
  runId: string
  projectKey: string
  businessName: string
  createdAt: string
  updatedAt: string
  dataset: Record<string, unknown>
  domains: Record<string, DomainRunState>
  finalizedAt?: string
  handoffPath?: string
}

export function runStatePath(root: string, runId: string): string {
  return path.join(kitRoot(root, runId, "req-doc"), "run.json")
}

export function evidenceDir(root: string, runId: string): string {
  return path.join(kitRoot(root, runId, "req-doc"), "evidence")
}

export function outputsDir(root: string, runId: string): string {
  return path.join(kitRoot(root, runId, "req-doc"), "outputs")
}

export function reviewsDir(root: string, runId: string): string {
  return path.join(kitRoot(root, runId, "req-doc"), "reviews")
}

export function deliveryMapPath(root: string, runId: string, dirName: string): string {
  return path.join(outputsDir(root, runId), "domains", dirName, "delivery-map.json")
}

export function createRun(
  root: string,
  input: { projectKey: string; businessName: string; dataset: OntologyDataset },
): ReqRunState {
  const runId = makeRunId()
  const state: ReqRunState = {
    version: 1,
    kit: "req-doc",
    runId,
    projectKey: input.projectKey,
    businessName: input.businessName,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    dataset: datasetSummary(input.dataset),
    domains: {},
  }
  for (const dir of [evidenceDir(root, runId), outputsDir(root, runId), reviewsDir(root, runId)]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  writeJsonAtomic(runStatePath(root, runId), state)
  upsertRunMeta(root, runId, "req-doc", {
    projectKey: input.projectKey,
    businessName: input.businessName,
    snapshotId: input.dataset.snapshotId,
    instanceVersion: input.dataset.instanceVersion,
    status: "running",
  })
  upsertIndexRun(root, runId, "req-doc", undefined, { active: true })
  return state
}

export function readRun(root: string, runId: string): ReqRunState | null {
  return readJson<ReqRunState>(runStatePath(root, runId))
}

export function updateRun(root: string, runId: string, mutate: (state: ReqRunState) => void): ReqRunState {
  const state = readRun(root, runId)
  if (!state) throw new Error(`run 不存在：${runId}`)
  mutate(state)
  state.updatedAt = nowIso()
  writeJsonAtomic(runStatePath(root, runId), state)
  return state
}

/** 证据/输出用绝对路径，前端与下游直接读取，不再拼接相对路径。 */
export function absPaths(root: string, runId: string) {
  return {
    runRoot: kitRoot(root, runId, "req-doc"),
    evidence: evidenceDir(root, runId),
    outputs: outputsDir(root, runId),
    reviews: reviewsDir(root, runId),
    procsReqDoc: procsReqDocRoot(root),
  }
}
