/** req-doc run 状态（runstore DB 单写，2026-11-29 起）。事实源是本体模型清单 + 渲染产物，这里只存指针。 */
import path from "node:path"
import fs from "node:fs"
import { nowIso } from "../../shared/lib/io"
import { kitRoot, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { getRunState, insertRunEvent, upsertRun, upsertRunState } from "../../shared/lib/runstore"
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
  /** 渲染后的文档指纹（spec 派生或旧路径均计算），供 req-validate 做漂移检测。 */
  docHash?: string
  /** 本次渲染使用的 specHash（旧路径为空）。 */
  specHash?: string
}

export type SpecRunState = {
  path: string
  specId: string
  specVersion: number
  specHash: string
  updatedAt: string
}

export type HandoffRunState = {
  path: string
  handoffId: string
  createdAt: string
  specHash: string
  docHash: string
  readiness: "ready" | "partial" | "blocked"
}

export type ReqRunState = {
  version: 2
  kit: "req-doc"
  runId: string
  businessName: string
  createdAt: string
  updatedAt: string
  /**
   * 装载钉定：publishVersion + 检索范围/过滤条件，重载时原样回放保证不漂移。
   * publishVersion 只存在于 run 状态（DB），不得进入工具返回或产物文件。
   */
  model: {
    publishVersion?: number
    filters: ModelScopeFilters
    summary: JsonObject
    /** S0 的非阻断告警（检索证据/降级/截断）；重载时并回 issues，避免 warning 丢失。 */
    scopeIssues?: ModelIssue[]
    /** S0 的检索摘要（命中/证据/缺口）；重载时挂回模型，供 onto-context 复述。 */
    retrieval?: RetrievalRunSummary
  }
  /** 单文档：一次 run 一份 9 章文档（2026-11-26 起，域目录结构已废）。 */
  doc?: DocRunState
  /** 机器可读需求规格指针（唯一事实源）。 */
  spec?: SpecRunState
  /** 最近一次 handoff v3 指针。 */
  handoff?: HandoffRunState
  finalizedAt?: string
  handoffPath?: string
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
      publishVersion?: number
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
  // run 状态：DB 是唯一事实源（2026-11-29 单写化）。runs 是 run_states 的外键父行，
  // 必须先登记；状态写不进去 run 就无法续跑，因此不放降级 try——写失败让工具当场失败，
  // 而不是留下一个读不回来的孤儿 run。
  // runstore 的 model_version 列是内部账本（DB），用于续跑时钉定版本，不会回流到 LLM。
  upsertRun(root, { runId, kit: "req-doc", businessName: input.businessName, modelVersion: input.model.publishVersion ?? null, status: "running" })
  upsertRunState(root, { runId, kit: "req-doc", state, businessName: input.businessName })
  upsertRunMeta(root, runId, "req-doc", {
    businessName: input.businessName,
    modelVersion: input.model.publishVersion ?? null,
    status: "running",
  })
  upsertIndexRun(root, runId, "req-doc", undefined, { active: true })
  // 里程碑事件（记录类，失败只告警，不阻断建 run）
  try {
    insertRunEvent(root, {
      runId,
      kit: "req-doc",
      type: "run.created",
      actor: "onto-retrieve",
      detail: { businessName: input.businessName },
    })
  } catch (error) {
    console.warn(`[req-doc] runstore 建库写入失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return state
}

export function readRun(root: string, runId: string): ReqRunState | null {
  const row = getRunState(root, runId, "req-doc")
  if (!row) return null
  const state = row.state as Partial<ReqRunState> | undefined
  if (!state || state.version !== 2 || state.runId !== runId) return null
  return state as ReqRunState
}

export function updateRun(root: string, runId: string, mutate: (state: ReqRunState) => void): ReqRunState {
  const state = readRun(root, runId)
  if (!state) throw new Error(`run 不存在：${runId}`)
  mutate(state)
  state.updatedAt = nowIso()
  // 活状态同步（可变当前态 UPSERT；与 readRun 同源，写失败同样当场抛出）
  upsertRunState(root, {
    runId,
    kit: "req-doc",
    state,
    businessName: state.businessName,
    docPath: state.doc?.docPath ?? null,
    finalizedAt: state.finalizedAt ?? null,
  })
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
