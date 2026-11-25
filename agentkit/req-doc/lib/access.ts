/** 工具层公共入口：加载快照、解析域目录、把本体错误转成工具错误。 */
import { loadDataset, type LoadDatasetOptions, type OntologyDataset } from "../../shared/lib/dataset"
import { toolFail } from "../../shared/lib/http"
import { uniqueDomainDirNames } from "./constants"
import type { DomainInfo } from "../../shared/lib/dataset"
import type { ReqRunState } from "./run"

export type LoadedDataset =
  | { ok: true; dataset: OntologyDataset }
  | { ok: false; failure: string }

export async function loadForTool(projectKey: string, options: LoadDatasetOptions = {}): Promise<LoadedDataset> {
  const result = await loadDataset(projectKey, options)
  if (result.status !== "ok") {
    return { ok: false, failure: toolFail(result.code, result.message, { status: result.status }) }
  }
  return { ok: true, dataset: result.data }
}

/** 按 run 记录的数据版本重新装载，保证同一 run 内不漂移。 */
export function loadFromRun(root: string, state: ReqRunState): Promise<LoadedDataset> {
  const snapshotId = typeof state.dataset.snapshotId === "string" ? state.dataset.snapshotId : undefined
  const generationId = typeof state.dataset.generationId === "string" ? state.dataset.generationId : undefined
  return loadForTool(state.projectKey, { snapshotId, generationId })
}

export function domainOf(dataset: OntologyDataset, code: string): DomainInfo | undefined {
  return dataset.domains.find((domain) => domain.code === code)
}

export function domainDirs(dataset: OntologyDataset): Map<string, string> {
  return uniqueDomainDirNames(dataset.domains.map((domain) => ({ code: domain.code, name: domain.name })))
}

export function datasetBlockers(dataset: OntologyDataset): string[] {
  return dataset.issues.filter((issue) => issue.severity === "blocking").map((issue) => `${issue.code}: ${issue.message}`)
}

export function datasetWarnings(dataset: OntologyDataset): string[] {
  return dataset.issues.filter((issue) => issue.severity === "warning").map((issue) => `${issue.code}: ${issue.message}`)
}
