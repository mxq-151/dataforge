/** 工具层公共入口：按 run 记录的数据版本重新装载，避免同一 run 内漂移。 */
import { loadDataset, type LoadDatasetOptions, type OntologyDataset } from "../../shared/lib/dataset"
import { toolFail } from "../../shared/lib/http"
import type { AnalysisRun } from "./state"

export type LoadedDataset = { ok: true; dataset: OntologyDataset } | { ok: false; failure: string }

export async function loadForTool(projectKey: string, options: LoadDatasetOptions = {}): Promise<LoadedDataset> {
  const result = await loadDataset(projectKey, options)
  if (result.status !== "ok") {
    return { ok: false, failure: toolFail(result.code, result.message, { status: result.status }) }
  }
  return { ok: true, dataset: result.data }
}

export function loadFromRun(run: AnalysisRun): Promise<LoadedDataset> {
  return loadForTool(run.projectKey, {
    snapshotId: run.dataset.snapshotId,
    generationId: run.dataset.generationId,
  })
}

export function datasetWarnings(dataset: OntologyDataset): string[] {
  return dataset.issues
    .filter((issue) => issue.severity === "warning")
    .map((issue) => `${issue.code}: ${issue.message}`)
}

export function datasetBlockers(dataset: OntologyDataset): string[] {
  return dataset.issues
    .filter((issue) => issue.severity === "blocking")
    .map((issue) => `${issue.code}: ${issue.message}`)
}

export function unverifiedScope(dataset: OntologyDataset): string[] {
  return dataset.manifest?.unverifiedScope ?? []
}
