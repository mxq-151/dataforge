/** req-doc run 状态（procs 目录 + runstore DB 双写）。事实源是本体模型清单 + 渲染产物，这里只存指针。 */
import path from "node:path"
import fs from "node:fs"
import { nowIso, readJson, writeJsonAtomic } from "../../shared/lib/io"
import { kitRoot, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { insertRunEvent, upsertRun, upsertRunState } from "../../shared/lib/runstore"
import { makeRunId, procsReqDocRoot } from "./constants"
import type { JsonObject } from "../../shared/lib/ontology"
import type { ModelIssue, ModelScopeFilters, RetrievalRunSummary } from "./assets-load"

export type DocRunState = {
  name: string
  dir: string
  docPath: string
  deliveryPath: string
  renderedAt: string
  revision: number
  warnings: string[]
}

export type ReqRunState = {
  version: 2
  kit: "req-doc"
  runId: string
  businessName: string
  createdAt: string
  updatedAt: string
  /** 装载钉定：modelVersion + 检索范围/过滤条件，重载时原样回放保证不漂移。 */
  model: {
    modelVersion?: number
    filters: ModelScopeFilters
    summary: JsonObject
    /** S0 的非阻断告警（检索证据/降级/截断）；重载时并回 issues，避免 warning 丢失。 */
    scopeIssues?: ModelIssue[]
    /** S0 的检索摘要（命中/证据/缺口）；重载时挂回模型，供 req-context 复述。 */
    retrieval?: RetrievalRunSummary
  }
  /** 单文档：一次 run 一份 9 章文档（2026-11-26 起，域目录结构已废）。 */
  doc?: DocRunState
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
  input: {
    businessName: string
    model: {
      modelVersion?: number
      filters: ModelScopeFilters
      summary: JsonObject
      scopeIssues?: ModelIssue[]
      retrieval?: RetrievalRunSummary
    }
  },
): ReqRunState {
  const runId = makeRunId()
  const state: ReqRunState = {
    version: 2,
    kit: "req-doc",
    runId,
    businessName: input.businessName,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    model: input.model,
  }
  for (const dir of [evidenceDir(root, runId), outputsDir(root, runId), reviewsDir(root, runId)]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  writeJsonAtomic(runStatePath(root, runId), state)
  upsertRunMeta(root, runId, "req-doc", {
    businessName: input.businessName,
    modelVersion: input.model.modelVersion ?? null,
    status: "running",
  })
  upsertIndexRun(root, runId, "req-doc", undefined, { active: true })
  // runstore v2：run 登记 + kit 活状态 + 里程碑（失败只告警，不阻断建 run）
  try {
    upsertRun(root, { runId, kit: "req-doc", businessName: input.businessName, modelVersion: input.model.modelVersion ?? null, status: "running" })
    upsertRunState(root, { runId, kit: "req-doc", state, businessName: input.businessName })
    insertRunEvent(root, {
      runId,
      kit: "req-doc",
      type: "run.created",
      actor: "req-model",
      detail: { businessName: input.businessName, modelVersion: input.model.modelVersion ?? null },
    })
  } catch (error) {
    console.warn(`[req-doc] runstore 建库写入失败：${error instanceof Error ? error.message : String(error)}`)
  }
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
  // runstore v2：活状态同步（可变当前态 UPSERT；失败只告警）
  try {
    upsertRunState(root, {
      runId,
      kit: "req-doc",
      state,
      businessName: state.businessName,
      docPath: state.doc?.docPath ?? null,
      finalizedAt: state.finalizedAt ?? null,
    })
  } catch (error) {
    console.warn(`[req-doc] runstore 状态同步失败：${error instanceof Error ? error.message : String(error)}`)
  }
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
