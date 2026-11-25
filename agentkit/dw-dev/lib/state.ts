/**
 * dw-dev run 状态：`<procs>/dw-dev/state.json`。
 *
 * 该文件同时是 guard 的契约冻结依据：`activeRunId` 指向的 run 若
 * `stages.G3.status === "passed"` 且 `reopen.pending !== true`，模型侧写
 * `contracts/**.json` 一律被拒。因此任何写状态的地方都必须走本模块，不能各写一份。
 */
import fs from "node:fs"
import path from "node:path"
import { kitRoot, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { nowIso, readJson, updateJson } from "../../shared/lib/io"
import { datasetSummary, type OntologyDataset } from "../../shared/lib/dataset"
import { makeRunId, statePath, type StageId } from "./constants"

export type StageStatus = "pending" | "running" | "passed" | "failed" | "blocked"

export type StageState = {
  status: StageStatus
  at: string | null
  detail?: string
  findings?: string[]
}

export type ReopenState = {
  pending: boolean
  approver?: string
  reason?: string
  at?: string
} | null

export type DwSource = {
  snapshotId: string
  generationId?: string
  instanceVersion: number | null
  releaseVersion?: string
  datasetStatus: string
  integrity: string
  gating: string
  resolvedBy: string
  /** `--req requirement-docs/{domain}` 的原始输入（可选）。 */
  reqDir?: string
  handoffPath?: string
  docPath?: string
  deliveryPath?: string
  businessName?: string
}

export type DwArtifacts = {
  contractPath?: string
  ddlPaths?: string[]
  etlPath?: string
  designDocPath?: string
  reviewPath?: string
}

export type DwRun = {
  runId: string
  projectKey: string
  domainCode: string
  domainName: string
  dirName: string
  createdAt: string
  updatedAt: string
  source: DwSource
  stages: Record<StageId, StageState>
  reopen: ReopenState
  artifacts: DwArtifacts
  finalizedAt?: string
}

export type DwState = {
  version: 1
  kit: "dw-dev"
  activeRunId: string | null
  runs: Record<string, DwRun>
}

function emptyStage(): StageState {
  return { status: "pending", at: null }
}

export function emptyState(): DwState {
  return { version: 1, kit: "dw-dev", activeRunId: null, runs: {} }
}

export function readState(root: string): DwState {
  const state = readJson<DwState>(statePath(root))
  if (!state || state.version !== 1 || !state.runs) return emptyState()
  return state
}

function mutateState(root: string, mutate: (state: DwState) => void): DwState {
  const result = updateJson<DwState>(statePath(root), (current) => {
    const state = current && current.version === 1 && current.runs ? current : emptyState()
    mutate(state)
    return state
  })
  return result.value ?? emptyState()
}

export function runDir(root: string, runId: string): string {
  return kitRoot(root, runId, "dw-dev")
}

export function evidenceDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "evidence")
}

export function outputsDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "outputs")
}

export function reviewsDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "reviews")
}

export function createRun(
  root: string,
  input: {
    projectKey: string
    domainCode: string
    domainName: string
    dirName: string
    dataset: OntologyDataset
    source?: Partial<DwSource>
  },
): DwRun {
  const runId = makeRunId()
  const now = nowIso()
  const run: DwRun = {
    runId,
    projectKey: input.projectKey,
    domainCode: input.domainCode,
    domainName: input.domainName,
    dirName: input.dirName,
    createdAt: now,
    updatedAt: now,
    source: {
      snapshotId: input.dataset.snapshotId,
      generationId: input.dataset.generationId,
      instanceVersion: input.dataset.instanceVersion,
      releaseVersion: input.dataset.releaseVersion,
      datasetStatus: input.dataset.status,
      integrity: input.dataset.integrity,
      gating: input.dataset.gating,
      resolvedBy: input.dataset.resolvedBy,
      ...input.source,
    },
    stages: { G1: emptyStage(), G2: emptyStage(), G3: emptyStage() },
    reopen: null,
    artifacts: {},
  }
  for (const dir of [evidenceDir(root, runId), outputsDir(root, runId), reviewsDir(root, runId)]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  mutateState(root, (state) => {
    state.runs[runId] = run
    state.activeRunId = runId
  })
  upsertRunMeta(root, runId, "dw-dev", {
    projectKey: input.projectKey,
    domainCode: input.domainCode,
    dirName: input.dirName,
    snapshotId: input.dataset.snapshotId,
    instanceVersion: input.dataset.instanceVersion,
    status: "running",
  })
  upsertIndexRun(root, runId, "dw-dev", undefined, { active: true })
  return run
}

export function getRun(root: string, runId: string): DwRun | null {
  return readState(root).runs[runId] ?? null
}

export function updateRun(
  root: string,
  runId: string,
  mutate: (run: DwRun) => void,
): DwRun | null {
  let updated: DwRun | null = null
  mutateState(root, (state) => {
    const run = state.runs[runId]
    if (!run) return
    mutate(run)
    run.updatedAt = nowIso()
    updated = run
  })
  return updated
}

export function setStage(
  root: string,
  runId: string,
  stage: StageId,
  status: StageStatus,
  detail?: string,
  findings?: string[],
): DwRun | null {
  return updateRun(root, runId, (run) => {
    run.stages[stage] = { status, at: nowIso(), detail, findings }
  })
}

export function reopenRun(root: string, runId: string, approver: string, reason: string): DwRun | null {
  return updateRun(root, runId, (run) => {
    run.reopen = { pending: true, approver, reason, at: nowIso() }
    run.stages.G3 = { status: "pending", at: nowIso(), detail: `已申请重开：${reason}` }
  })
}

/** 契约冻结：G3 passed 且没有待处理的重开申请（与 guard.isDwdContractFrozen 完全一致）。 */
export function isFrozen(run: DwRun | null): boolean {
  return Boolean(run && run.stages.G3.status === "passed" && !run.reopen?.pending)
}

export function datasetSummaryOf(run: DwRun): Record<string, unknown> {
  return {
    projectKey: run.projectKey,
    snapshotId: run.source.snapshotId,
    generationId: run.source.generationId ?? null,
    instanceVersion: run.source.instanceVersion,
    releaseVersion: run.source.releaseVersion ?? null,
    status: run.source.datasetStatus,
    integrity: run.source.integrity,
    gating: run.source.gating,
    resolvedBy: run.source.resolvedBy,
  }
}

export function sourceOfDataset(dataset: OntologyDataset, extra: Partial<DwSource> = {}): DwSource {
  return {
    snapshotId: dataset.snapshotId,
    generationId: dataset.generationId,
    instanceVersion: dataset.instanceVersion,
    releaseVersion: dataset.releaseVersion,
    datasetStatus: dataset.status,
    integrity: dataset.integrity,
    gating: dataset.gating,
    resolvedBy: dataset.resolvedBy,
    ...extra,
  }
}

export function artifactsSnapshot(run: DwRun): Record<string, unknown> {
  return {
    ...run.artifacts,
    frozen: isFrozen(run),
    stages: run.stages,
    reopen: run.reopen,
  }
}

export function assertionSummary(dataset: OntologyDataset): Record<string, unknown> {
  return datasetSummary(dataset)
}
