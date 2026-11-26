/** 工具层公共入口：装载本体模型、按 run 记录的版本重载、把装载错误转成工具错误。 */
import { loadModel, modelBlockers, modelWarnings, type LoadModelOptions, type OntologyModel } from "./model-load"
import { toolFail } from "../../shared/lib/http"
import type { ReqRunState } from "./run"

export type LoadedModel =
  | { ok: true; model: OntologyModel }
  | { ok: false; failure: string }

export async function loadForTool(options: LoadModelOptions = {}): Promise<LoadedModel> {
  const result = await loadModel(options)
  if (!result.ok) {
    return { ok: false, failure: toolFail(result.code, result.message, { retryable: result.retryable ?? false }) }
  }
  return { ok: true, model: result.model }
}

/** 按 run 记录的 modelVersion 与过滤条件重新装载，保证同一 run 内不漂移。 */
export async function loadFromRun(root: string, state: ReqRunState): Promise<LoadedModel> {
  void root
  const pinned = typeof state.model.modelVersion === "number" ? state.model.modelVersion : undefined
  const filters = (state.model.filters ?? {}) as { keyword?: string; cluster?: string; database?: string }
  return loadForTool({
    modelVersion: pinned,
    keyword: filters.keyword,
    cluster: filters.cluster,
    database: filters.database,
  })
}

export function modelBlockerList(model: OntologyModel): string[] {
  return modelBlockers(model)
}

export function modelWarningList(model: OntologyModel): string[] {
  return modelWarnings(model)
}
