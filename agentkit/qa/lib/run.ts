/**
 * 问数 run 状态与证据落盘。
 *
 * 目录（受 guard 保护，禁止模型直接写）：
 *   <workspace>/.qaagent/runs/<runId>/run.json
 *   <workspace>/.qaagent/runs/<runId>/evidence/*.json
 *
 * 版本一次钉定：run 创建时写入 publishVersion/schemaVersion，后续工具只读，
 * 不再接受外部版本号，避免同一 run 内漂移到别的发布版。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, updateJson, writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { insertArtifact, upsertRun } from "../../shared/lib/runstore"
import { createBudget, spendBudget, type QaBudget, type QaBudgetCost, type QaBudgetSpendResult } from "./budget"
import type { QaRunState } from "./types"

export const QA_STATE_DIR = ".qaagent"
export const QA_RUNS_DIR = path.join(QA_STATE_DIR, "runs")

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/
const EVIDENCE_NAME_RE = /^[A-Za-z0-9._-]+\.(?:json|md|sql|txt)$/

export function newRunId(): string {
  return `qa-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`
}

export function isSafeRunId(runId: string): boolean {
  return RUN_ID_RE.test(runId) && runId !== "." && runId !== ".."
}

export function runsRoot(root: string): string {
  return path.join(root, QA_RUNS_DIR)
}

export function runDir(root: string, runId: string): string {
  return path.join(runsRoot(root), runId)
}

export function runFile(root: string, runId: string): string {
  return path.join(runDir(root, runId), "run.json")
}

export function evidenceDir(root: string, runId: string): string {
  return path.join(runDir(root, runId), "evidence")
}

export function readRun(root: string, runId: string): QaRunState | null {
  if (!isSafeRunId(runId)) return null
  return readJson<QaRunState>(runFile(root, runId))
}

export function writeRun(root: string, state: QaRunState): void {
  writeJsonAtomic(runFile(root, state.runId), state)
}

export type CreateRunInput = {
  question: string
  publishVersion: number
  schemaVersion: string | null
  capabilities: QaRunState["capabilities"]
  cardinality: QaRunState["cardinality"]
  budget?: Partial<QaBudget["limits"]>
}

/** 建 run；qa-scope 自身算第 1 次工具调用。 */
export function createRun(root: string, input: CreateRunInput): QaRunState {
  const now = nowIso()
  const budget = createBudget(input.budget)
  const spent = spendBudget(budget, { calls: 1 }, "qa-scope")
  const state: QaRunState = {
    version: 1,
    runId: newRunId(),
    question: input.question,
    createdAt: now,
    updatedAt: now,
    stage: "S0",
    publishVersion: input.publishVersion,
    schemaVersion: input.schemaVersion,
    capabilities: input.capabilities,
    cardinality: input.cardinality,
    budget: spent.ok ? spent.budget : budget,
    metricAssetId: null,
    metricContracts: {},
    facts: [],
    plan: null,
    sql: null,
    validation: null,
    result: null,
    queryId: null,
    warnings: [],
    counters: {},
  }
  writeRun(root, state)
  // 在 runstore 登记 run，保证 tool_calls/artifacts 的 run_id 外键成立。
  try {
    upsertRun(root, {
      runId: state.runId,
      kit: "qa",
      businessName: input.question,
      modelVersion: input.publishVersion,
      status: "running",
    })
  } catch (error) {
    console.warn(`[qa] runstore 登记失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return state
}

/** 原子读改写；mutate 返回 undefined 表示本次不写。 */
export function patchRun(
  root: string,
  runId: string,
  mutate: (state: QaRunState) => QaRunState | undefined,
): QaRunState | null {
  if (!isSafeRunId(runId)) return null
  const result = updateJson<QaRunState>(runFile(root, runId), (current) => {
    if (!current) return undefined
    const next = mutate(current)
    return next === undefined ? undefined : { ...next, updatedAt: nowIso() }
  })
  return result.value
}

export function addWarnings(state: QaRunState, warnings: string[]): QaRunState {
  if (warnings.length === 0) return state
  const merged = [...state.warnings]
  for (const warning of warnings) {
    if (warning && !merged.includes(warning)) merged.push(warning)
  }
  return { ...state, warnings: merged }
}

export type SpendRunResult = QaBudgetSpendResult & { run: QaRunState | null }

/** 预算记账并持久化；超限时整次不扣减（由调用方决定硬失败/软告警）。 */
export function spendRunBudget(
  root: string,
  runId: string,
  cost: QaBudgetCost,
  label: string,
): SpendRunResult {
  let spent: QaBudgetSpendResult | null = null
  const run = patchRun(root, runId, (state) => {
    spent = spendBudget(state.budget, cost, label)
    if (!spent.ok) return undefined
    return { ...state, budget: spent.budget, stage: state.stage }
  })
  if (!spent) {
    // run 不存在或 runId 非法：按最保守结果返回。
    return {
      ok: false,
      exceeded: [],
      budget: createBudget(),
      remaining: {},
      run: null,
    }
  }
  return { ...spent, run }
}

/**
 * 证据落盘 + runstore artifact 登记。文件写失败直接抛（调用方决定是否降级），
 * artifact 登记失败只告警（S9 交付纪律：落盘失败只告警，不影响答案）。
 */
export function recordEvidence(
  root: string,
  runId: string,
  name: string,
  payload: unknown,
  producer: string,
): string {
  if (!isSafeRunId(runId)) throw new Error(`非法 runId：${runId}`)
  if (!EVIDENCE_NAME_RE.test(name)) throw new Error(`非法证据文件名：${name}`)
  const dir = evidenceDir(root, runId)
  const file = path.join(dir, name)
  if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep)) {
    throw new Error(`证据路径越界：${name}`)
  }
  const content = typeof payload === "string" ? payload : `${JSON.stringify(payload, null, 2)}\n`
  fs.mkdirSync(dir, { recursive: true })
  if (typeof payload === "string") writeTextAtomic(file, payload)
  else writeJsonAtomic(file, payload)
  try {
    insertArtifact(root, {
      runId,
      producer,
      kind: name.endsWith(".sql") ? "sql" : "qa-evidence",
      name,
      content,
    })
  } catch (error) {
    console.warn(`[qa] artifact 登记失败：${error instanceof Error ? error.message : String(error)}`)
  }
  return file
}

export function listEvidence(root: string, runId: string): string[] {
  const dir = evidenceDir(root, runId)
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => fs.statSync(path.join(dir, name)).isFile())
      .sort()
  } catch {
    return []
  }
}
