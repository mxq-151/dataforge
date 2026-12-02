/** dw-dev run 状态、证据与 guard 可读的 state.json。 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, updateJson, writeJsonAtomic } from "../../shared/lib/io"
import { insertArtifact, upsertRun } from "../../shared/lib/runstore"
import { dwEvidenceDir, dwRunFile, dwStateFile } from "./constants"
import type { DwRunState, DwStage } from "./types"

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/
const EVIDENCE_RE = /^[A-Za-z0-9._-]+\.(?:json|md|sql|txt)$/

export function isSafeRunId(runId: string): boolean {
  return RUN_ID_RE.test(runId) && runId !== "." && runId !== ".."
}

export function newRunId(): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `dw-${stamp}-${crypto.randomBytes(3).toString("hex")}`
}

export function readRun(root: string, runId: string): DwRunState | null {
  if (!isSafeRunId(runId)) return null
  const state = readJson<DwRunState>(dwRunFile(root, runId))
  if (!state || state.version !== 1 || state.runId !== runId) return null
  return state
}

export function writeRun(root: string, state: DwRunState): void {
  writeJsonAtomic(dwRunFile(root, state.runId), state)
  syncStateFile(root, state)
}

export function createRun(root: string, input: {
  handoffId: string
  sourceRunId: string
  requirement: DwRunState["requirement"]
  publishVersion: number
  schemaRelease?: string
  artifactRoot: string
}): DwRunState {
  const now = nowIso()
  const state: DwRunState = {
    version: 1,
    kit: "dw-dev",
    runId: newRunId(),
    createdAt: now,
    updatedAt: now,
    stage: "G0",
    status: "running",
    handoffId: input.handoffId,
    sourceRunId: input.sourceRunId,
    requirement: input.requirement,
    publishVersion: input.publishVersion,
    schemaRelease: input.schemaRelease,
    artifactRoot: input.artifactRoot,
    stages: { G0: { status: "passed", at: now } },
    warnings: [],
    blockers: [],
  }
  writeRun(root, state)
  try {
    upsertRun(root, { runId: state.runId, kit: "dw-dev", businessName: input.requirement.businessName, modelVersion: input.publishVersion, status: "running" })
  } catch (error) {
    console.warn(`[dw-dev] runstore 登记失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return state
}

export function patchRun(
  root: string,
  runId: string,
  mutate: (state: DwRunState) => DwRunState | undefined,
): DwRunState | null {
  if (!isSafeRunId(runId)) return null
  const result = updateJson<DwRunState>(dwRunFile(root, runId), (current) => {
    if (!current) return undefined
    const next = mutate(current)
    return next === undefined ? undefined : { ...next, updatedAt: nowIso() }
  })
  if (result.written && result.value) syncStateFile(root, result.value)
  return result.value
}

export function setStage(
  state: DwRunState,
  stage: DwStage,
  status: "passed" | "failed" | "running",
  detail?: string,
): DwRunState {
  return {
    ...state,
    stage,
    stages: { ...state.stages, [stage]: { status, at: nowIso(), ...(detail ? { detail } : {}) } },
  }
}

export function addIssues(state: DwRunState, warnings: string[], blockers: string[]): DwRunState {
  return {
    ...state,
    warnings: [...new Set([...state.warnings, ...warnings])],
    blockers: [...new Set([...state.blockers, ...blockers])],
  }
}

/** guard 的 G3 冻结判定读取 `<procs>/dw-dev/state.json`。 */
export function syncStateFile(root: string, state: DwRunState): void {
  const file = dwStateFile(root)
  const current = readJson<{
    version: number
    activeRunId: string | null
    runs: Record<string, { stages: Record<string, { status: string }>; reopen?: { pending?: boolean } | null; contractHash?: string }>
  }>(file) ?? { version: 1, activeRunId: null, runs: {} }
  current.version = 1
  current.activeRunId = state.runId
  current.runs[state.runId] = {
    stages: Object.fromEntries(Object.entries(state.stages).map(([key, value]) => [key, { status: value.status }])),
    reopen: state.reopenPending === true ? { pending: true } : null,
    contractHash: state.contractHash,
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  writeJsonAtomic(file, current)
}

/** dw-reopen：解冻 contract 并要求重新走 G3/G4/G5。 */
export function markReopen(root: string, runId: string, reason: string): DwRunState | null {
  const state = readRun(root, runId)
  if (!state) return null
  const now = nowIso()
  const next: DwRunState = {
    ...state,
    contractStatus: "draft",
    reopenPending: true,
    stage: "G3",
    stages: {
      ...state.stages,
      G3: { status: "failed", at: now, detail: `reopen: ${reason}` },
      G4: { status: "failed", at: now, detail: "contract 已解冻，产物标记 stale" },
      G5: { status: "failed", at: now, detail: "contract 已解冻，校验结果 stale" },
    },
    updatedAt: now,
  }
  writeRun(root, next)
  return next
}

export function recordEvidence(root: string, runId: string, name: string, payload: unknown, producer: string): string {
  if (!isSafeRunId(runId)) throw new Error(`非法 runId：${runId}`)
  if (!EVIDENCE_RE.test(name)) throw new Error(`非法证据文件名：${name}`)
  const dir = dwEvidenceDir(root, runId)
  const file = path.join(dir, name)
  fs.mkdirSync(dir, { recursive: true })
  writeJsonAtomic(file, payload)
  try {
    insertArtifact(root, {
      runId,
      producer,
      kind: name.includes("contract") ? "contract" : name.includes("writeback") ? "writeback" : "dw-evidence",
      name,
      content: `${JSON.stringify(payload, null, 2)}\n`,
    })
  } catch (error) {
    console.warn(`[dw-dev] artifact 登记失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return file
}
