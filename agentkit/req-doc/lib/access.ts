/** 工具层公共入口：装载本体模型、按 run 记录的版本/检索范围重载、把装载错误转成工具错误。 */
import { loadModel, modelBlockers, modelWarnings, type LoadModelOptions, type OntologyModel } from "./assets-load"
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

/**
 * 按 run 记录的 modelVersion 与检索范围重新装载，保证同一 run 内不漂移：
 * - S0 检索收敛后 run.json 里钉的是 assetIds，重载只按 id 读详情，不重新检索；
 * - 旧路径（keyword/全量）保持 keyword 重放；
 * - S0 的检索摘要与非阻断告警一并并回，onto-context/审查仍能复述「命中依据与缺口」。
 */
export async function loadFromRun(root: string, state: ReqRunState): Promise<LoadedModel> {
  void root
  const pinned = typeof state.model.modelVersion === "number" ? state.model.modelVersion : undefined
  const filters = (state.model.filters ?? {}) as {
    keyword?: string
    cluster?: string
    database?: string
    query?: string
    keywords?: string[]
    assetIds?: string[]
    scope?: string
  }
  const assetIds = Array.isArray(filters.assetIds) ? filters.assetIds.filter(Boolean) : []
  const retrievalScope = filters.scope === "retrieval" && assetIds.length === 0
  const loaded = await loadForTool({
    modelVersion: pinned,
    assetIds: assetIds.length > 0 ? assetIds : undefined,
    query: retrievalScope ? filters.query : undefined,
    keywords: retrievalScope ? filters.keywords : undefined,
    keyword: filters.keyword,
    cluster: filters.cluster,
    database: filters.database,
  })
  if (!loaded.ok) return loaded

  const model = loaded.model
  if (state.model.retrieval) {
    model.retrieval = state.model.retrieval
  }
  for (const issue of state.model.scopeIssues ?? []) {
    if (!model.issues.some((existing) => existing.code === issue.code && existing.message === issue.message)) {
      model.issues.push(issue)
    }
  }
  return { ok: true, model }
}

export function modelBlockerList(model: OntologyModel): string[] {
  return modelBlockers(model)
}

export function modelWarningList(model: OntologyModel): string[] {
  return modelWarnings(model)
}
