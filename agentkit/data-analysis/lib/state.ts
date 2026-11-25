/** `<procs>/data-analysis/state.json`：分析 run、SQL 草案与报告指针。 */
import path from "node:path"
import { kitRoot, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { nowIso, readJson, updateJson } from "../../shared/lib/io"
import { datasetSummary, type OntologyDataset } from "../../shared/lib/dataset"
import { makeRunId, statePath, type AnalysisType } from "./constants"

export type AnalysisDraft = {
  id: string
  at: string
  metricCodes: string[]
  sql?: string
  assumptions: string[]
  caveats: string[]
  evidencePath: string
}

export type AnalysisDatasetRef = {
  snapshotId: string
  generationId?: string
  instanceVersion: number | null
  releaseVersion?: string
  status: string
  integrity: string
  gating: string
  resolvedBy: string
}

export type AnalysisRun = {
  runId: string
  projectKey: string
  question: string
  analysisType?: AnalysisType
  createdAt: string
  updatedAt: string
  dataset: AnalysisDatasetRef
  domains: string[]
  drafts: AnalysisDraft[]
  reportPath?: string
  finalizedAt?: string
}

export type AnalysisState = {
  version: 1
  kit: "data-analysis"
  activeRunId: string | null
  runs: Record<string, AnalysisRun>
}

export function emptyState(): AnalysisState {
  return { version: 1, kit: "data-analysis", activeRunId: null, runs: {} }
}

export function readState(root: string): AnalysisState {
  const state = readJson<AnalysisState>(statePath(root))
  if (!state || state.version !== 1 || !state.runs) return emptyState()
  return state
}

function mutateState(root: string, mutate: (state: AnalysisState) => void): AnalysisState {
  const result = updateJson<AnalysisState>(statePath(root), (current) => {
    const state = current && current.version === 1 && current.runs ? current : emptyState()
    mutate(state)
    return state
  })
  return result.value ?? emptyState()
}

export function runDir(root: string, runId: string): string {
  return kitRoot(root, runId, "data-analysis")
}

export function evidenceDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "evidence")
}

export function createRun(
  root: string,
  input: { projectKey: string; question: string; analysisType?: AnalysisType; dataset: OntologyDataset },
): AnalysisRun {
  const runId = makeRunId()
  const now = nowIso()
  const run: AnalysisRun = {
    runId,
    projectKey: input.projectKey,
    question: input.question,
    analysisType: input.analysisType,
    createdAt: now,
    updatedAt: now,
    dataset: {
      snapshotId: input.dataset.snapshotId,
      generationId: input.dataset.generationId,
      instanceVersion: input.dataset.instanceVersion,
      releaseVersion: input.dataset.releaseVersion,
      status: input.dataset.status,
      integrity: input.dataset.integrity,
      gating: input.dataset.gating,
      resolvedBy: input.dataset.resolvedBy,
    },
    domains: input.dataset.domains.map((domain) => domain.code),
    drafts: [],
  }
  mutateState(root, (state) => {
    state.runs[runId] = run
    state.activeRunId = runId
  })
  upsertRunMeta(root, runId, "data-analysis", {
    projectKey: input.projectKey,
    question: input.question,
    snapshotId: input.dataset.snapshotId,
    instanceVersion: input.dataset.instanceVersion,
    status: "running",
  })
  upsertIndexRun(root, runId, "data-analysis", undefined, { active: true })
  return run
}

export function getRun(root: string, runId: string): AnalysisRun | null {
  return readState(root).runs[runId] ?? null
}

export function updateRun(root: string, runId: string, mutate: (run: AnalysisRun) => void): AnalysisRun | null {
  let updated: AnalysisRun | null = null
  mutateState(root, (state) => {
    const run = state.runs[runId]
    if (!run) return
    mutate(run)
    run.updatedAt = nowIso()
    updated = run
  })
  return updated
}

export function addDraft(root: string, runId: string, draft: AnalysisDraft): AnalysisRun | null {
  return updateRun(root, runId, (run) => {
    run.drafts = [...run.drafts.filter((item) => item.id !== draft.id), draft]
  })
}

export function datasetSummaryOf(run: AnalysisRun): Record<string, unknown> {
  return {
    projectKey: run.projectKey,
    snapshotId: run.dataset.snapshotId,
    generationId: run.dataset.generationId ?? null,
    instanceVersion: run.dataset.instanceVersion,
    releaseVersion: run.dataset.releaseVersion ?? null,
    status: run.dataset.status,
    integrity: run.dataset.integrity,
    gating: run.dataset.gating,
    resolvedBy: run.dataset.resolvedBy,
  }
}

export function datasetSummaryOfDataset(dataset: OntologyDataset): Record<string, unknown> {
  return datasetSummary(dataset)
}
