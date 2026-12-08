/**
 * DSH 专用 dispatch 对账与父状态推进。
 *
 * 不启动 DSH child、不依赖 Cordis；插件负责执行，本模块负责：
 * - dispatchId / childSessionId 派生；
 * - attempt 持久化与同 ID 重放；
 * - 父 session 串行 apply；
 * - lastDispatchId 崩溃对账与 expectedState 冲突保护。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { GuardConfig } from "./tools/state-guard"
import { applyDispatch, loadStateRecord } from "./tools/state-guard"
import {
  createDshDispatchAttempt,
  getDshDispatchAttempt,
  listDshDispatchAttempts,
  saveDshRecoveryBlock,
  clearDshRecoveryBlocksForTarget,
  updateDshDispatchAttempt,
  type DshDispatchAttempt,
} from "./lib/dsh-run-store"

const locks = new Map<string, Promise<unknown>>()

/** 串行化同一父会话的结果应用；锁只覆盖进程内关键区，不跨进程互斥。 */
export async function withParentDispatchLock<T>(parentSessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(parentSessionId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  locks.set(parentSessionId, tail)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (locks.get(parentSessionId) === tail) locks.delete(parentSessionId)
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`
}

export function hashDshInput(value: unknown): string {
  return crypto.createHash("sha256").update(stableJson(value ?? null)).digest("hex")
}

export function reviewGenerationOf(facts: Record<string, unknown>, gate?: string): number {
  const budgets = facts.reviewBudgets as Record<string, { reviewGeneration?: number }> | undefined
  if (gate && budgets?.[gate]?.reviewGeneration !== undefined) {
    return Number(budgets[gate].reviewGeneration ?? 0)
  }
  return Math.max(0, ...Object.values(budgets ?? {}).map((budget) => Number(budget.reviewGeneration ?? 0)))
}

export function dispatchScopeHash(facts: Record<string, unknown>): string {
  return [facts.docHash, facts.designModelHash].filter((value) => typeof value === "string" && value).join("|")
}

export function deriveDispatchId(input: {
  parentSessionId: string
  parentState: string
  target: string
  reviewGeneration: number
  scopeHash: string
  instruction: unknown
  /** DSH 工具调用 ID：同一次调用重试稳定，新一轮模型调用不同。 */
  callId?: string
}): string {
  return `dispatch_${hashDshInput({
    parentSessionId: input.parentSessionId,
    parentState: input.parentState,
    target: input.target,
    reviewGeneration: input.reviewGeneration,
    scopeHash: input.scopeHash,
    inputHash: hashDshInput(input.instruction),
    callId: input.callId ?? null,
  }).slice(0, 32)}`
}

export function childSessionIdOf(parentSessionId: string, target: string, dispatchId: string): string {
  return `${parentSessionId}:${target}:${dispatchId}`
}

export type PrepareDispatchResult =
  | { created: true; attempt: DshDispatchAttempt }
  | { created: false; attempt: DshDispatchAttempt; replay: "applied" | "running" | "result_captured" | "terminal" }

/** 新建或取回 attempt。DB 故障直接抛出，调用方不得继续派发。 */
export function prepareDshDispatch(input: {
  parentSessionId: string
  parentAgentId: string
  parentState: string
  target: string
  instruction: unknown
  reviewGeneration: number
  scopeHash: string
  callId?: string
}): PrepareDispatchResult {
  const dispatchId = deriveDispatchId(input)
  const childSessionId = childSessionIdOf(input.parentSessionId, input.target, dispatchId)
  const { attempt, created } = createDshDispatchAttempt({
    dispatchId,
    parentSessionId: input.parentSessionId,
    parentAgentId: input.parentAgentId,
    parentState: input.parentState,
    target: input.target,
    childSessionId,
    attemptNo: 1,
    inputHash: hashDshInput(input.instruction),
    scopeHash: input.scopeHash,
    reviewGeneration: input.reviewGeneration,
    // 只保留 running 一个在途态；崩溃后由 child 会话日志判断是否已 finalize。
    status: "running",
  })
  if (created) return { created: true, attempt }
  const replay =
    attempt.status === "applied"
      ? "applied"
      : attempt.status === "result_captured"
        ? "result_captured"
        : attempt.status === "prepared" || attempt.status === "starting" || attempt.status === "running"
          ? "running"
          : "terminal"
  return { created: false, attempt, replay }
}

export type ApplyDispatchResult =
  | { kind: "applied"; state: string; replayed: boolean }
  | { kind: "already_applied"; state: string }
  | { kind: "state_conflict"; currentState: string; expectedState: string }

/**
 * 将成功的子 Agent finalize 应用到父 guard。
 *
 * 必须在 parent lock 中调用。lastDispatchId 已存在时可跨进程识别“状态已推进
 * 但 attempt 尚未标 applied”的崩溃窗口。
 */
export function applyDshDispatchResult(
  sessionId: string,
  config: GuardConfig,
  attempt: DshDispatchAttempt,
  outcome: Record<string, unknown>,
  workspace: string,
): ApplyDispatchResult {
  const currentRecord = loadStateRecord(sessionId, config)
  if (currentRecord.facts.lastDispatchId === attempt.dispatchId) {
    if (getDshDispatchAttempt(attempt.dispatchId)?.status !== "applied") {
      updateDshDispatchAttempt(attempt.dispatchId, { status: "applied", result: outcome })
    }
    return { kind: "already_applied", state: currentRecord.state }
  }
  if (currentRecord.state !== attempt.parentState) {
    updateDshDispatchAttempt(attempt.dispatchId, { status: "apply_conflict", result: outcome })
    return { kind: "state_conflict", currentState: currentRecord.state, expectedState: attempt.parentState }
  }
  const state = applyDispatch(
    sessionId,
    config,
    { agentId: attempt.target, instruction: undefined, dispatchId: attempt.dispatchId },
    outcome,
    { sessionId, workspace, directory: workspace },
  )
  updateDshDispatchAttempt(attempt.dispatchId, { status: "applied", result: outcome })
  return { kind: "applied", state, replayed: false }
}

/** 进程重启后，找出已捕获但未应用的结果。 */
export function pendingCapturedDispatches(parentSessionId: string): DshDispatchAttempt[] {
  return listDshDispatchAttempts(parentSessionId).filter((attempt) => attempt.status === "result_captured")
}

export function markDispatchInterrupted(dispatchId: string, code: string, message: string): void {
  const attempt = getDshDispatchAttempt(dispatchId)
  if (!attempt || attempt.status === "applied") return
  updateDshDispatchAttempt(dispatchId, { status: "interrupted", error: { code, message } })
}

function normalizeHash(value: string): string {
  return value.startsWith("sha256:") ? value.slice(7) : value
}

/**
 * 已捕获结果的产物证据校验。无法定位文件时只对声明了 artifactPath/hash 的
 * 结果失败；reviewer 未传 hash 的旧格式结论仍可应用，但最终 finalize 会重新
 * 校验父 facts 中的文档 hash。
 */
export function verifyCapturedArtifact(
  attempt: DshDispatchAttempt,
  outcome: Record<string, unknown>,
  workspace: string,
  parentFacts: Record<string, unknown>,
): string | null {
  const hash = typeof outcome.docHash === "string" ? outcome.docHash : undefined
  if (!hash) {
    return ["req-writer", "data-designer"].includes(attempt.target)
      ? "E_RESULT_HASH_MISSING: writer/designer finalize 缺少 docHash"
      : null
  }
  const artifactPath = [outcome.artifactPath, parentFacts.docPath, parentFacts.artifactPath]
    .find((value): value is string => typeof value === "string" && value.length > 0)
  if (!artifactPath) return "E_RESULT_ARTIFACT_PATH_MISSING: 无法定位 docHash 对应文件"
  try {
    const file = path.resolve(workspace, artifactPath)
    const actual = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
    if (normalizeHash(hash) !== actual) {
      return `E_RESULT_ARTIFACT_STALE: ${artifactPath} 当前 hash 与子 agent finalize 不一致`
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `E_RESULT_ARTIFACT_UNREADABLE: ${artifactPath} 不可读：${message}`
  }
  return null
}

export interface DshRecoveryReport {
  applied: Array<{ dispatchId: string; state: string; replayed: boolean }>
  conflicts: Array<{ dispatchId: string; code: string; message: string }>
  interrupted: Array<{ dispatchId: string; target: string; writer: boolean; message: string }>
}

export interface DshReconcileOptions {
  /**
   * 从 DSH child 会话日志读取 finalize（插件注入）。
   * 返回 null 表示没有可用结论；抛错按“无法读取”处理。
   */
  readCaptured?: (attempt: DshDispatchAttempt) => Promise<Record<string, unknown> | null>
  /** 业务 child guard 由宿主组合根注入；通用恢复模块不引用具体 Agent。 */
  childGuardForTarget?: (target: string) => GuardConfig | undefined
  /** 文档等业务的捕获结果证据核验；未注入时只校验通用 artifact hash。 */
  verifyOutcome?: (input: {
    target: string
    outcome: Record<string, unknown>
    childFacts: Record<string, unknown>
    workspace: string
    parentFacts: Record<string, unknown>
  }) => Promise<{
    ok: boolean
    code?: string
    message?: string
    reviewEvidence?: Record<string, unknown>
    reqReviewEvidence?: Record<string, unknown>
    designEvidence?: Record<string, unknown>
  }> | {
    ok: boolean
    code?: string
    message?: string
    reviewEvidence?: Record<string, unknown>
    reqReviewEvidence?: Record<string, unknown>
    designEvidence?: Record<string, unknown>
  }
}

const IN_FLIGHT_STATUSES = new Set(["prepared", "starting", "running", "result_captured"])

/**
 * 同 session 恢复对账：
 * - 优先从 child 会话日志读取 finalize；读到后校验产物并补 apply；
 * - 读不到则中断，不自动重放写 Agent；
 * - applied/failed/cancelled/interrupted/apply_conflict：终态不动。
 *
 * 本函数不启动 child，也不自动重新派发。
 */
export async function reconcileDshDispatches(
  parentSessionId: string,
  config: GuardConfig,
  workspace: string,
  options: DshReconcileOptions = {},
): Promise<DshRecoveryReport> {
  const report: DshRecoveryReport = { applied: [], conflicts: [], interrupted: [] }
  const attempts = listDshDispatchAttempts(parentSessionId)
  for (const attempt of attempts) {
    if (!IN_FLIGHT_STATUSES.has(attempt.status)) continue

    let outcome = attempt.result ?? null
    if (!outcome && options.readCaptured) {
      try {
        outcome = await options.readCaptured(attempt)
      } catch {
        outcome = null
      }
    }

    if (outcome) {
      await withParentDispatchLock(parentSessionId, async () => {
        const latest = getDshDispatchAttempt(attempt.dispatchId)
        if (!latest || !IN_FLIGHT_STATUSES.has(latest.status)) return
        const facts = loadStateRecord(parentSessionId, config).facts
        const artifactError = verifyCapturedArtifact(latest, outcome!, workspace, facts)
        if (!artifactError && options.verifyOutcome && options.childGuardForTarget) {
          const childConfig = options.childGuardForTarget(latest.target)
          if (childConfig) {
            const childFacts = loadStateRecord(latest.childSessionId, childConfig).facts
            const evidence = await options.verifyOutcome({
              target: latest.target,
              outcome: outcome!,
              childFacts,
              workspace,
              parentFacts: facts,
            })
            if (!evidence.ok) {
              const code = evidence.code ?? "E_CAPTURED_EVIDENCE_INVALID"
              const message = evidence.message ?? "子 agent 证据无效"
              updateDshDispatchAttempt(latest.dispatchId, { status: "apply_conflict", error: { code, message } })
              saveDshRecoveryBlock({
                dataforgeSessionId: parentSessionId,
                dispatchId: latest.dispatchId,
                target: latest.target,
                childSessionId: latest.childSessionId,
                reason: `${code}: ${message}`,
                updatedAt: new Date().toISOString(),
              })
              report.conflicts.push({ dispatchId: latest.dispatchId, code, message })
              return
            }
            if (evidence.reviewEvidence) outcome!.reviewEvidence = evidence.reviewEvidence
            if (evidence.reqReviewEvidence) outcome!.reqReviewEvidence = evidence.reqReviewEvidence
            if (evidence.designEvidence) outcome!.designEvidence = evidence.designEvidence
          }
        }
        if (artifactError) {
          const [code, ...rest] = artifactError.split(":")
          const message = rest.join(":").trim() || artifactError
          updateDshDispatchAttempt(latest.dispatchId, { status: "apply_conflict", error: { code, message } })
          saveDshRecoveryBlock({
            dataforgeSessionId: parentSessionId,
            dispatchId: latest.dispatchId,
            target: latest.target,
            childSessionId: latest.childSessionId,
            reason: artifactError,
            updatedAt: new Date().toISOString(),
          })
          report.conflicts.push({ dispatchId: latest.dispatchId, code, message })
          return
        }
        const applied = applyDshDispatchResult(parentSessionId, config, latest, outcome!, workspace)
        if (applied.kind === "state_conflict") {
          const message = `父状态已从 ${applied.expectedState} 变为 ${applied.currentState}，未覆盖`
          saveDshRecoveryBlock({
            dataforgeSessionId: parentSessionId,
            dispatchId: latest.dispatchId,
            target: latest.target,
            childSessionId: latest.childSessionId,
            reason: message,
            updatedAt: new Date().toISOString(),
          })
          report.conflicts.push({ dispatchId: latest.dispatchId, code: "E_STATE_CHANGED", message })
          return
        }
        report.applied.push({
          dispatchId: latest.dispatchId,
          state: applied.state,
          replayed: applied.kind === "already_applied",
        })
      })
      continue
    }

    const message = "DSH 进程重启时派发未从 child 会话读到 finalize；结果未知，禁止自动重放写操作"
    markDispatchInterrupted(attempt.dispatchId, "E_DISPATCH_INTERRUPTED", message)
    saveDshRecoveryBlock({
      dataforgeSessionId: parentSessionId,
      dispatchId: attempt.dispatchId,
      target: attempt.target,
      childSessionId: attempt.childSessionId,
      reason: message,
      updatedAt: new Date().toISOString(),
    })
    report.interrupted.push({
      dispatchId: attempt.dispatchId,
      target: attempt.target,
      writer: ["req-writer", "data-designer"].includes(attempt.target),
      message,
    })
  }
  return report
}

/** 新一轮显式授权重试后，清除该 target 的未知写入阻断；历史 attempt 保留审计。 */
export function acknowledgeDshRecoveryTarget(parentSessionId: string, target: string): number {
  return clearDshRecoveryBlocksForTarget(parentSessionId, target)
}
