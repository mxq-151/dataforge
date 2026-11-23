/**
 * 权威状态机（设计文档 4.5）。
 *
 * 文档要求 state/store 是确定性代码、agent 不直接写库。这里用
 * 机器级 procs 的 `dw-dev/state.json` + shared/lib/io 的写锁与原子替换实现同样的语义：
 * - 单一写者：只有本模块写 state.json；
 * - 幂等：gate.idempotency_key 命中直接返回历史结果；
 * - 跨 session：attempt 落盘，续跑不重置；
 * - 单一 active run：init 时拒绝第二个非终态 run。
 *
 * 与文档偏差：不使用 bun:sqlite（平台构建只外置 node:*，单测跑 Node）。
 * 表结构（run/stage/gate/artifact/expected/attempt/event/token_usage）保留为 JSON 文档内的集合。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { BudgetStore } from "../../shared/lib/budget"
import { procsLayout, upsertIndexRun, upsertRunMeta } from "../../shared/lib/procs"
import { nowIso, readJson, updateJson } from "../../shared/lib/io"
import {
  ACTIVE_RUN_STATUS,
  CODES,
  GATE_MAX_ATTEMPT,
  GATES,
  statePath,
  type GateId,
} from "./constants"
import { registerTask } from "./registry"
import { resolveDeliveryPath, resolveHandoffDelivery } from "./delivery"
import { evaluateDesignGate, readChapterIndex, readReviewFile } from "./docs-review"

export type RunStatus = "running" | "blocked" | "budget_paused" | "pending_review" | "passed" | "aborted"
export type StageStatus = "pending" | "running" | "passed" | "failed" | "skipped"
export type ArtifactStatus = "draft" | "validated" | "rejected"
export type Verdict = "pass" | "fail" | "blocked"

export interface StageRecord {
  status: StageStatus
  attempt: number
  startedAt?: string
  finishedAt?: string
}

export interface GateRecord {
  stageId: GateId
  attempt: number
  verdict: Verdict
  reasons: string[]
  decidedBy: string
  idempotencyKey: string
  /** R20 收敛检测：失败原因归一化指纹。 */
  fingerprint?: string
  /** G3.5 人工 waiver：谁放行了设计评审、理由是什么；必须留痕。 */
  waiver?: { by: string; reason: string }
  /** G3.5 放行方式：auto=自动审查通过；manual=人工确认；waiver=人工放行。 */
  designReview?: {
    mode: "auto" | "manual" | "waiver"
    approved: number
    autoApproved: number
    manualApproved: number
    escalated: number
    checks: number
  }
  createdAt: string
}

export interface ArtifactRecord {
  path: string
  kind: string
  sha256: string
  producedBy: string
  attempt: number
  status: ArtifactStatus
  updatedAt: string
}

export interface AttemptRecord {
  stageId: string
  path: string
  count: number
  lastError?: string
  updatedAt: string
}

export interface EventRecord {
  agent: string
  stageId?: string
  action: string
  target?: string
  detail?: unknown
  /** 结构化引用：被该事件引用的产物/报告路径，供保留清理判断。 */
  refs?: string[]
  ts: string
}

export interface UsageRecord {
  stageId?: string
  agent: string
  attempt?: number
  model: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  costUsd: number
  artifactPath?: string
  ts: string
}

export interface ReopenRecord {
  approver: string
  reason: string
  at: string
  pending: boolean
}

export interface RunRecord {
  runId: string
  reqPath: string
  /** req-doc 交付映射路径；缺省由 reqPath 同名推导，缺失时不阻断旧流程。 */
  deliveryPath?: string
  status: RunStatus
  currentStage: GateId | "DONE"
  budgetEstUsd: number
  budgetMaxUsd: number
  createdAt: string
  updatedAt: string
  operator: string
  stages: Record<GateId, StageRecord>
  gates: GateRecord[]
  artifacts: Record<string, ArtifactRecord>
  expected: Record<string, Record<string, string>>
  attempts: Record<string, AttemptRecord>
  events: EventRecord[]
  usage: UsageRecord[]
  reopen: ReopenRecord | null
  review: { status: "pending" | "approved" | "rejected"; reason?: string; at?: string } | null
  force: { by: string; reason: string; at: string } | null
}

export interface DwState {
  version: 1
  activeRunId: string | null
  runs: Record<string, RunRecord>
}

export class StateError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "StateError"
    this.code = code
  }
}

function emptyStages(): Record<GateId, StageRecord> {
  return Object.fromEntries(GATES.map((gate) => [gate, { status: "pending", attempt: 0 }])) as Record<GateId, StageRecord>
}

export function emptyState(): DwState {
  return { version: 1, activeRunId: null, runs: {} }
}

function ensureStages(run: RunRecord): void {
  for (const gate of GATES) {
    if (!run.stages[gate]) run.stages[gate] = { status: "pending", attempt: 0 }
  }
}

export function loadState(root: string): DwState {
  const state = readJson<DwState>(statePath(root))
  if (!state || state.version !== 1 || typeof state.runs !== "object") return emptyState()
  // 旧状态没有 G3.5；读入时补齐，避免新增 Gate 后旧 run 在 start/finish 时读到 undefined。
  for (const run of Object.values(state.runs)) ensureStages(run)
  return state
}

export function getRun(root: string, runId: string): RunRecord | null {
  return loadState(root).runs[runId] ?? null
}

function mutate<T>(root: string, fn: (state: DwState) => { value: T; write?: boolean }): T {
  let out: T | undefined
  updateJson<DwState>(statePath(root), (current) => {
    const state = current && current.version === 1 ? current : emptyState()
    const result = fn(state)
    out = result.value
    if (result.write === false) return undefined
    return state
  })
  return out as T
}

function requireRun(state: DwState, runId: string): RunRecord {
  const run = state.runs[runId]
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  ensureStages(run)
  return run
}

function touch(run: RunRecord): void {
  run.updatedAt = nowIso()
}

function activeRuns(state: DwState, exclude?: string): RunRecord[] {
  return Object.values(state.runs).filter(
    (run) => run.runId !== exclude && (ACTIVE_RUN_STATUS as readonly string[]).includes(run.status),
  )
}

function nextGate(run: RunRecord): GateId | "DONE" {
  const found = GATES.find((gate) => run.stages[gate].status !== "passed")
  return found ?? "DONE"
}

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex")
}

export function fileSha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

export type InitOptions = {
  runId: string
  reqPath: string
  deliveryPath?: string
  operator?: string
  budgetEstUsd?: number
  budgetMaxUsd?: number
}

export function initRun(root: string, options: InitOptions): RunRecord {
  if (!/^[A-Za-z0-9._-]+$/.test(options.runId)) {
    throw new StateError(CODES.STATE_INVALID, `runId 只允许字母、数字、点、下划线、连字符：${options.runId}`)
  }
  const existing = getRun(root, options.runId)
  if (existing && existing.status !== "aborted") {
    throw new StateError(CODES.ACTIVE_RUN_EXISTS, `run 已存在：${options.runId}（status=${existing.status}）`)
  }
  return mutate(root, (state) => {
    const others = activeRuns(state, options.runId)
    if (others.length > 0) {
      throw new StateError(
        CODES.ACTIVE_RUN_EXISTS,
        `已存在非终态 run：${others.map((run) => `${run.runId}(${run.status})`).join(", ")}；` +
          "同一工作区只允许一个 active run，请续跑或中止后再 init",
      )
    }
    const now = nowIso()
    const est = options.budgetEstUsd ?? 0
    const run: RunRecord = {
      runId: options.runId,
      reqPath: options.reqPath,
      deliveryPath:
        options.deliveryPath?.trim() ||
        // 新布局的交付映射在 procs 内，由 handoff 按域指向；旧版同目录映射才走 resolveDeliveryPath。
        resolveHandoffDelivery(root, options.reqPath) ||
        resolveDeliveryPath(options.reqPath) ||
        "",
      status: "running",
      currentStage: "G1",
      budgetEstUsd: est,
      budgetMaxUsd: options.budgetMaxUsd ?? Number((est * 1.5).toFixed(4)),
      createdAt: now,
      updatedAt: now,
      operator: options.operator ?? "human",
      stages: emptyStages(),
      gates: [],
      artifacts: {},
      expected: {},
      attempts: {},
      events: [],
      usage: [],
      reopen: null,
      review: null,
      force: null,
    }
    state.runs[options.runId] = run
    state.activeRunId = options.runId
    upsertRunMeta(root, run.runId, "dw-dev", {
      reqPath: run.reqPath,
      deliveryPath: run.deliveryPath ?? "",
      status: run.status,
      currentStage: run.currentStage,
    })
    upsertIndexRun(root, run.runId, "dw-dev")
    return { value: run }
  })
}

export function startStage(root: string, runId: string, stageId: GateId): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (run.status === "passed" || run.status === "aborted") {
      throw new StateError(CODES.STATE_INVALID, `run 已结束：${run.status}`)
    }
    const stage = run.stages[stageId]
    if (stage.status === "passed") {
      throw new StateError(CODES.STATE_INVALID, `${stageId} 已通过，不能重复 start`)
    }
    if (run.status === "blocked" || run.status === "budget_paused") {
      throw new StateError(
        CODES.BLOCKED_NEEDS_FORCE,
        `run 处于 ${run.status}，必须先 resume（人工 --force）后才能继续`,
      )
    }
    stage.status = "running"
    stage.startedAt = nowIso()
    run.currentStage = stageId
    touch(run)
    return { value: run }
  })
}

export type FinishOptions = {
  runId: string
  stageId: GateId
  verdict: Verdict
  reasons?: string[]
  decidedBy?: string
  idempotencyKey?: string
  autoShip?: boolean
  /** 仅 G3.5：人工 waiver 跳过设计评审；必须同时给出 decidedBy 与 reason 并写入 gate_log。 */
  waiver?: boolean
}

function artifactSetHash(run: RunRecord): string {
  const list = Object.values(run.artifacts)
    .map((artifact) => `${artifact.path}:${artifact.sha256}`)
    .sort()
    .join("\n")
  return sha256Text(list)
}

export type FinishResult = {
  run: RunRecord
  duplicate: boolean
  blocked: boolean
  attempt: number
  currentStage: GateId | "DONE"
}

export function finishStage(root: string, options: FinishOptions): FinishResult {
  return mutate(root, (state) => {
    const run = requireRun(state, options.runId)
    if (run.status === "blocked" || run.status === "budget_paused") {
      throw new StateError(CODES.BLOCKED_NEEDS_FORCE, `run 处于 ${run.status}，不能直接 finish；先 resume --force`)
    }
    if (options.verdict === "pass") {
      const index = GATES.indexOf(options.stageId)
      const pending = GATES.slice(0, index).filter((gate) => run.stages[gate].status !== "passed")
      if (pending.length > 0) {
        throw new StateError(
          CODES.STAGE_INVALID,
          `不能跳过前置 Gate：${options.stageId} 之前仍有 ${pending.join(",")} 未通过`,
        )
      }
    }
    const stage = run.stages[options.stageId]
    const attempt = stage.attempt + 1
    const key =
      options.idempotencyKey ??
      sha256Text(`${run.runId}|${options.stageId}|${attempt}|${artifactSetHash(run)}`)
    const previous = run.gates.find((gate) => gate.idempotencyKey === key)
    if (previous) {
      return {
        value: {
          run,
          duplicate: true,
          blocked: run.status === "blocked",
          attempt: previous.attempt,
          currentStage: run.currentStage,
        },
        write: false,
      }
    }

    // G3.5 必须由确定性工具判定：没有 open 的 blocker/major、参与评审的章全部 approved、无 stale。
    // 人工 waiver 可以放行，但必须带放行人 + 理由，并写入 gate 记录供 gate_log 留痕。
    let waiver: GateRecord["waiver"]
    let designReview: GateRecord["designReview"]
    if (options.stageId === "G3.5" && options.verdict === "pass") {
      const gate = evaluateDesignGate(root, options.runId)
      if (!gate.passed) {
        if (!options.waiver) {
          throw new StateError(
            CODES.STAGE_INVALID,
            `G3.5 设计评审未通过：${gate.findings.map((finding) => finding.msg).join("；")}`,
          )
        }
        const by = options.decidedBy ?? "human"
        const reason = (options.reasons ?? []).join("；").trim()
        if (by === "tool" || reason === "") {
          throw new StateError(CODES.STATE_INVALID, "G3.5 waiver 必须由人放行并说明理由（decidedBy + reasons）")
        }
        waiver = { by, reason }
      }
    } else if (options.waiver) {
      throw new StateError(CODES.STATE_INVALID, "只有 G3.5 设计评审支持 waiver")
    }
    if (options.stageId === "G3.5" && options.verdict === "pass") {
      const index = readChapterIndex(root, options.runId)
      const approvedChapters = index?.chapters.filter((chapter) => chapter.status === "approved") ?? []
      const autoApproved = approvedChapters.filter((chapter) => chapter.approvalSource === "auto").length
      const manualApproved = approvedChapters.filter((chapter) => chapter.approvalSource === "manual").length
      designReview = {
        mode: waiver ? "waiver" : manualApproved > 0 ? "manual" : "auto",
        approved: approvedChapters.length,
        autoApproved,
        manualApproved,
        escalated: index?.chapters.filter((chapter) => chapter.autoReview?.escalatedAt).length ?? 0,
        checks: approvedChapters.reduce((sum, chapter) => sum + (chapter.approvalChecks?.length ?? 0), 0),
      }
    }

    const reasons = options.reasons ?? []
    const fingerprint =
      options.verdict !== "pass" && reasons.length > 0
        ? sha256Text(
            reasons
              .map((reason) => reason.replace(/\d+/g, "#").replace(/\/[^\s,，;；]+/g, "<path>").trim())
              .sort()
              .join("|"),
          ).slice(0, 16)
        : undefined
    const previousFail = [...run.gates]
      .reverse()
      .find((gate) => gate.stageId === options.stageId && gate.verdict !== "pass" && gate.fingerprint)

    run.gates.push({
      stageId: options.stageId,
      attempt,
      verdict: options.verdict,
      reasons,
      decidedBy: options.decidedBy ?? "tool",
      idempotencyKey: key,
      fingerprint,
      waiver,
      designReview,
      createdAt: nowIso(),
    })

    if (options.verdict === "pass") {
      stage.status = "passed"
      stage.attempt = attempt
      stage.finishedAt = nowIso()
      if (options.stageId === "G3" && run.reopen) run.reopen.pending = false
      run.currentStage = nextGate(run)
      if (options.stageId === "G7") {
        if (options.autoShip) {
          run.status = "passed"
          run.review = { status: "approved", reason: "auto-ship", at: nowIso() }
        } else {
          run.status = "pending_review"
          run.review = { status: "pending" }
        }
      }
    } else if (options.verdict === "blocked") {
      stage.status = "failed"
      stage.attempt = attempt
      stage.finishedAt = nowIso()
      run.status = "blocked"
    } else {
      stage.status = "failed"
      stage.attempt = attempt
      stage.finishedAt = nowIso()
      const max = GATE_MAX_ATTEMPT[options.stageId]
      const notConverging =
        (options.stageId === "G5" || options.stageId === "G6") &&
        attempt >= 2 &&
        Boolean(fingerprint) &&
        previousFail?.fingerprint === fingerprint
      if (attempt >= max || notConverging) {
        run.status = "blocked"
      }
      run.currentStage = options.stageId
    }
    touch(run)
    return {
      value: {
        run,
        duplicate: false,
        blocked: run.status === "blocked",
        attempt,
        currentStage: run.currentStage,
      },
    }
  })
}

export function bumpAttempt(root: string, runId: string, stageId: string, target: string, error?: string): number {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    const key = `${stageId}::${target}`
    const current = run.attempts[key] ?? { stageId, path: target, count: 0, updatedAt: nowIso() }
    current.count += 1
    current.lastError = error ?? current.lastError
    current.updatedAt = nowIso()
    run.attempts[key] = current
    if (current.count >= 3) {
      run.status = "blocked"
    }
    touch(run)
    return { value: current.count }
  })
}

export type RegisterOptions = {
  runId: string
  path: string
  kind: string
  producedBy: string
  outputFqn?: string
  project?: string
  attempt?: number
}

export function registerArtifact(root: string, options: RegisterOptions): ArtifactRecord {
  const relative = options.path.replace(/\\/g, "/")
  const absolute = path.isAbsolute(relative) ? relative : path.join(root, relative)
  if (!fs.existsSync(absolute)) {
    throw new StateError(CODES.ARTIFACT_MISSING, `产物不存在，不能登记：${options.path}`)
  }
  const sha = fileSha256(absolute)
  const record = mutate(root, (state) => {
    const run = requireRun(state, options.runId)
    const previous = run.artifacts[relative]
    if (previous && previous.producedBy !== options.producedBy) {
      throw new StateError(
        CODES.ARTIFACT_CONFLICT,
        `${relative} 已由 ${previous.producedBy} 登记，${options.producedBy} 不能再写`,
      )
    }
    const artifact: ArtifactRecord = {
      path: relative,
      kind: options.kind,
      sha256: sha,
      producedBy: options.producedBy,
      attempt: options.attempt ?? run.stages[run.currentStage === "DONE" ? "G7" : run.currentStage].attempt,
      status: previous && previous.sha256 === sha && previous.status === "validated" ? "validated" : "draft",
      updatedAt: nowIso(),
    }
    run.artifacts[relative] = artifact
    touch(run)
    return { value: artifact }
  })

  if (options.kind === "code" || options.kind === "dqc") {
    const taskName = path.basename(relative).replace(/\.[^.]+$/, "")
    registerTask(root, {
      taskName,
      project: options.project ?? "dw_project",
      kind: options.kind === "dqc" ? "dqc" : "task",
      outputFqn: options.outputFqn,
      path: relative,
      runId: options.runId,
    })
  }
  return record
}

export function validateArtifact(root: string, runId: string, target: string): ArtifactRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    const artifact = run.artifacts[target]
    if (!artifact) throw new StateError(CODES.ARTIFACT_MISSING, `产物未登记：${target}`)
    artifact.status = "validated"
    artifact.updatedAt = nowIso()
    touch(run)
    return { value: artifact }
  })
}

export function rejectArtifact(root: string, runId: string, target: string, reason: string): ArtifactRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    const artifact = run.artifacts[target]
    if (!artifact) throw new StateError(CODES.ARTIFACT_MISSING, `产物未登记：${target}`)
    artifact.status = "rejected"
    artifact.updatedAt = nowIso()
    run.events.push({ agent: "tool", action: "reject", target, detail: { reason }, ts: nowIso() })
    touch(run)
    return { value: artifact }
  })
}

export function setExpected(
  root: string,
  runId: string,
  stageId: GateId,
  items: Array<{ path: string; kind: string }>,
): Record<string, string> {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    const map: Record<string, string> = {}
    for (const item of items) map[item.path] = item.kind
    run.expected[stageId] = map
    touch(run)
    return { value: map }
  })
}

export type ExpectedCheck = { missing: Array<{ path: string; kind: string }>; ok: boolean; expectedCount: number }

export function checkExpected(root: string, runId: string, stageId: GateId): ExpectedCheck {
  const run = getRun(root, runId)
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  const expected = run.expected[stageId] ?? {}
  const missing = Object.entries(expected)
    .filter(([target]) => !run.artifacts[target])
    .map(([target, kind]) => ({ path: target, kind }))
  return { missing, ok: missing.length === 0, expectedCount: Object.keys(expected).length }
}

export function reopenContract(root: string, runId: string, approver: string, reason: string): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (!approver.trim() || !reason.trim()) {
      throw new StateError(CODES.STATE_INVALID, "reopen 必须给出 approver 与 reason")
    }
    const g3 = run.stages.G3
    if (g3.status !== "passed") {
      throw new StateError(CODES.STATE_INVALID, "G3 尚未通过，契约未冻结，无需 reopen")
    }
    g3.status = "pending"
    g3.attempt += 1
    g3.finishedAt = undefined
    for (const gate of ["G3.5", "G4", "G5", "G6", "G7"] as GateId[]) {
      run.stages[gate] = { status: "pending", attempt: run.stages[gate].attempt }
    }
    for (const artifact of Object.values(run.artifacts)) {
      if (artifact.kind !== "contract") artifact.status = "rejected"
    }
    run.reopen = { approver, reason, at: nowIso(), pending: true }
    run.status = "running"
    run.currentStage = "G3"
    run.events.push({ agent: "human", action: "reopen", detail: { approver, reason }, ts: nowIso() })
    touch(run)
    return { value: run }
  })
}

export function reviewRun(root: string, runId: string, approve: boolean, reason?: string): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (run.status !== "pending_review") {
      throw new StateError(CODES.STATE_INVALID, `run 不在 pending_review：${run.status}`)
    }
    run.review = { status: approve ? "approved" : "rejected", reason, at: nowIso() }
    run.status = approve ? "passed" : "blocked"
    run.events.push({ agent: "human", action: approve ? "review-approve" : "review-reject", detail: { reason }, ts: nowIso() })
    touch(run)
    return { value: run }
  })
}

export type ResumeResult = { run: RunRecord; stage: GateId | "DONE"; forced: boolean }

export function resumeRun(root: string, runId: string, force = false): ResumeResult {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (run.status === "passed") return { value: { run, stage: "DONE", forced: false }, write: false }
    if (run.status === "aborted") throw new StateError(CODES.STATE_INVALID, "run 已中止，不能续跑")
    if ((run.status === "blocked" || run.status === "budget_paused") && !force) {
      throw new StateError(CODES.BLOCKED_NEEDS_FORCE, `run 处于 ${run.status}，续跑需要 --force`)
    }
    const forced = run.status === "blocked" || run.status === "budget_paused"
    if (forced) {
      run.force = { by: "human", reason: "resume --force", at: nowIso() }
      run.events.push({ agent: "human", action: "force", detail: { from: run.status }, ts: nowIso() })
      run.status = "running"
    }
    const stage = nextGate(run)
    run.currentStage = stage
    touch(run)
    return { value: { run, stage, forced } }
  })
}

export function logEvent(
  root: string,
  runId: string,
  event: { agent: string; action: string; stageId?: string; target?: string; detail?: unknown; refs?: string[] },
): void {
  mutate(root, (state) => {
    const run = requireRun(state, runId)
    run.events.push({ ...event, ts: nowIso() })
    touch(run)
    return { value: null }
  })
}

export function recordUsage(
  root: string,
  runId: string,
  usage: Omit<UsageRecord, "cachedTokens" | "ts"> & { cachedTokens?: number },
): UsageRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    const record: UsageRecord = { ...usage, cachedTokens: usage.cachedTokens ?? 0, ts: nowIso() }
    run.usage.push(record)
    if (run.status === "running" && run.budgetMaxUsd > 0) {
      const spent = run.usage.reduce((sum, item) => sum + item.costUsd, 0)
      if (spent >= run.budgetMaxUsd) {
        run.status = "budget_paused"
        run.events.push({
          agent: "system",
          action: "budget-exhausted",
          detail: { spentUsd: Number(spent.toFixed(6)), maxUsd: run.budgetMaxUsd },
          ts: nowIso(),
        })
      }
    }
    touch(run)
    return { value: record }
  })
}

export function setBudget(root: string, runId: string, maxUsd: number): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (!Number.isFinite(maxUsd) || maxUsd < 0) throw new StateError(CODES.STATE_INVALID, "预算必须是非负数")
    run.budgetMaxUsd = maxUsd
    touch(run)
    return { value: run }
  })
}

export function approveAddBudget(root: string, runId: string, usd: number): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    if (!Number.isFinite(usd) || usd <= 0) throw new StateError(CODES.STATE_INVALID, "追加预算必须大于 0")
    run.budgetMaxUsd += usd
    run.events.push({ agent: "human", action: "budget-approve-add", detail: { usd }, ts: nowIso() })
    if (run.status === "budget_paused") run.status = "running"
    touch(run)
    return { value: run }
  })
}

export type BudgetStatus = {
  spentUsd: number
  maxUsd: number
  remainingUsd: number
  level: "normal" | "soft" | "exhausted"
  softLimitUsd: number
  retryCap: number
}

export function budgetStatus(root: string, runId: string): BudgetStatus {
  const run = getRun(root, runId)
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  const spentUsd = run.usage.reduce((sum, item) => sum + (item.costUsd || 0), 0)
  const maxUsd = run.budgetMaxUsd
  // 只借用共享账本的 remaining/summary；软限阈值与暂停策略仍属于 dw-dev。
  const ledger = new BudgetStore({
    limits: { usd: maxUsd },
    usage: { usd: spentUsd },
    updatedAt: run.updatedAt,
    trail: [],
  })
  const remainingUsd = ledger.summary().dimensions.find((item) => item.dimension === "usd")?.remaining ?? 0
  const softLimitUsd = maxUsd * 0.8
  // maxUsd=0 表示未启用预算（不再默认视为耗尽）。
  const level: BudgetStatus["level"] =
    maxUsd <= 0 ? "normal" : remainingUsd <= 0 ? "exhausted" : remainingUsd <= softLimitUsd ? "soft" : "normal"
  return {
    spentUsd,
    maxUsd,
    remainingUsd,
    level,
    softLimitUsd,
    retryCap: level === "soft" ? 1 : 3,
  }
}

export function pauseForBudget(root: string, runId: string): RunRecord {
  return mutate(root, (state) => {
    const run = requireRun(state, runId)
    run.status = "budget_paused"
    run.events.push({ agent: "tool", action: "budget-paused", ts: nowIso() })
    touch(run)
    return { value: run }
  })
}

export type UsageSummary = {
  total: { input: number; output: number; cached: number; costUsd: number }
  byAgent: Record<string, { input: number; output: number; costUsd: number }>
  byStage: Record<string, { input: number; output: number; costUsd: number }>
}

export function usageSummary(root: string, runId: string): UsageSummary {
  const run = getRun(root, runId)
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  const summary: UsageSummary = {
    total: { input: 0, output: 0, cached: 0, costUsd: 0 },
    byAgent: {},
    byStage: {},
  }
  for (const item of run.usage) {
    summary.total.input += item.inputTokens
    summary.total.output += item.outputTokens
    summary.total.cached += item.cachedTokens
    summary.total.costUsd += item.costUsd
    const agent = (summary.byAgent[item.agent] ??= { input: 0, output: 0, costUsd: 0 })
    agent.input += item.inputTokens
    agent.output += item.outputTokens
    agent.costUsd += item.costUsd
    const stageKey = item.stageId ?? "unknown"
    const stage = (summary.byStage[stageKey] ??= { input: 0, output: 0, costUsd: 0 })
    stage.input += item.inputTokens
    stage.output += item.outputTokens
    stage.costUsd += item.costUsd
  }
  return summary
}

/** contracts/ 冻结判定（供 plugin 与工具共用）。状态损坏时按“未冻结”处理，由工具层再次判定。 */
export function isContractFrozen(root: string, runId?: string): boolean {
  const state = loadState(root)
  const id = runId ?? state.activeRunId
  if (!id) return false
  const run = state.runs[id]
  if (!run) return false
  return run.stages.G3.status === "passed" && !(run.reopen?.pending ?? false)
}

export function activeRunId(root: string): string | null {
  return loadState(root).activeRunId
}

/** 续跑时校验上游快照：G3 通过后契约文件 sha256 必须与 gate 记录时一致。 */
export function assertContractUnchanged(root: string, runId: string): string | null {
  const run = getRun(root, runId)
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  const target = Object.keys(run.artifacts).find((key) => run.artifacts[key].kind === "contract")
  if (!target) return null
  const absolute = path.join(root, target)
  if (!fs.existsSync(absolute)) return `契约文件缺失：${target}`
  const current = fileSha256(absolute)
  if (current !== run.artifacts[target].sha256) return `契约文件已变化：${target}`
  return null
}

/** 供工具输出：把状态压成短摘要，避免把整库塞进上下文。 */
export function statusSummary(root: string, runId: string) {
  const run = getRun(root, runId)
  if (!run) throw new StateError(CODES.RUN_NOT_FOUND, `run 不存在：${runId}`)
  const artifacts = Object.values(run.artifacts)
  const deliveryPath =
    run.deliveryPath || resolveDeliveryPath(run.reqPath) || resolveHandoffDelivery(root, run.reqPath) || null
  const deliveryPresent = Boolean(
    deliveryPath && fs.existsSync(path.isAbsolute(deliveryPath) ? deliveryPath : path.join(root, deliveryPath)),
  )
  const layout = procsLayout(root)
  const chapters = readChapterIndex(root, runId)
  const review = readReviewFile(root, runId)
  return {
    runId: run.runId,
    projectRoot: path.resolve(root),
    host: layout.host,
    procsRoot: layout.procsRoot,
    runRoot: path.join(layout.procsRoot, "runs", runId),
    status: run.status,
    currentStage: run.currentStage,
    reqPath: run.reqPath,
    deliveryPath,
    deliveryPresent,
    stages: run.stages,
    artifacts: {
      total: artifacts.length,
      draft: artifacts.filter((item) => item.status === "draft").length,
      validated: artifacts.filter((item) => item.status === "validated").length,
      rejected: artifacts.filter((item) => item.status === "rejected").length,
    },
    attempts: run.attempts,
    gates: run.gates.slice(-10),
    reopen: run.reopen,
    review: run.review,
    designReview: chapters
      ? {
          chapters: chapters.chapters.map((chapter) => ({
            key: chapter.key,
            status: chapter.status,
            approvalSource: chapter.approvalSource,
            approvedAt: chapter.approvedAt,
            stale: chapter.stale?.summary ?? [],
            autoAttempts: chapter.autoReview?.attempts ?? 0,
            escalated: Boolean(chapter.autoReview?.escalatedAt),
          })),
          openFindings: review.findings.filter((finding) => finding.status === "open").length,
        }
      : null,
    budget: budgetStatus(root, runId),
    statePath: path.join(procsLayout(root).procsRoot, "dw-dev", "state.json"),
  }
}
