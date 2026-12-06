/**
 * DSH 专用运行态：会话绑定、dispatch attempt 与 turn outcome。
 *
 * 独立 SQLite 文件，避免改变旧 runner 的 agent_states/subagent_runs 结构。
 * 与旧状态库不同：dispatch 幂等记录无法写入时必须让调用方 fail closed，
 * 不能在“不知道是否执行过”的情况下继续派发写 Agent。
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export type DshAgentRole = "root" | "child"
export type DshDispatchStatus =
  | "prepared"
  | "starting"
  | "running"
  | "result_captured"
  | "applied"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "apply_conflict"

export interface DshSessionBinding {
  dataforgeSessionId: string
  acpSessionId: string
  dshAgentSessionId: string
  role: DshAgentRole
  agentId: string
  workspace: string
  parentDataforgeSessionId?: string
  dispatchId?: string
  turnId: string
  /** 仅内部持久化，禁止注入提示词、事件或对外产物。 */
  publishVersion?: number
  stepCount: number
  steerCount: number
  createdAt: string
  updatedAt: string
}

export interface DshDispatchAttempt {
  dispatchId: string
  parentSessionId: string
  parentAgentId: string
  parentState: string
  target: string
  childSessionId: string
  attemptNo: number
  inputHash: string
  scopeHash: string
  reviewGeneration: number
  status: DshDispatchStatus
  result?: Record<string, unknown>
  error?: { code: string; message: string }
  createdAt: string
  updatedAt: string
}

export interface DshRunOutcome {
  dataforgeSessionId: string
  turnId: string
  status: "completed" | "blocked" | "needs_input" | "answered" | "failed" | "cancelled"
  state: string
  output?: unknown
  question?: string
  errorCode?: string
  message?: string
  unresolvedIssues?: unknown[]
  /** 跨进程恢复/运行锁诊断信息，不含 token 或发布版本。 */
  recovery?: Record<string, unknown>
  updatedAt: string
}

export interface DshRunLock {
  dataforgeSessionId: string
  turnId: string
  engine: "dsh" | "opencode"
  ownerId: string
  startedAt: string
  heartbeatAt: string
  writeOccurred: boolean
  childCount: number
}

export interface DshRecoveryBlock {
  dataforgeSessionId: string
  dispatchId: string
  target: string
  childSessionId: string
  reason: string
  updatedAt: string
}

const DDL = `
CREATE TABLE IF NOT EXISTS dsh_session_bindings (
  dsh_agent_session_id TEXT PRIMARY KEY,
  dataforge_session_id  TEXT NOT NULL,
  acp_session_id        TEXT NOT NULL,
  role                  TEXT NOT NULL,
  agent_id              TEXT NOT NULL,
  workspace             TEXT NOT NULL,
  parent_session_id     TEXT,
  dispatch_id           TEXT,
  turn_id               TEXT NOT NULL,
  publish_version       INTEGER,
  step_count            INTEGER NOT NULL DEFAULT 0,
  steer_count           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_dsh_binding_df_session
  ON dsh_session_bindings(dataforge_session_id, role);
CREATE INDEX IF NOT EXISTS ix_dsh_binding_acp
  ON dsh_session_bindings(acp_session_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_dsh_binding_dispatch
  ON dsh_session_bindings(dispatch_id) WHERE dispatch_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS dsh_dispatch_attempts (
  dispatch_id        TEXT PRIMARY KEY,
  parent_session_id  TEXT NOT NULL,
  parent_agent_id    TEXT NOT NULL,
  parent_state       TEXT NOT NULL,
  target             TEXT NOT NULL,
  child_session_id   TEXT NOT NULL UNIQUE,
  attempt_no         INTEGER NOT NULL DEFAULT 1,
  input_hash         TEXT NOT NULL,
  scope_hash         TEXT NOT NULL,
  review_generation  INTEGER NOT NULL DEFAULT 0,
  status             TEXT NOT NULL,
  result_json        TEXT,
  error_json         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_dsh_dispatch_parent
  ON dsh_dispatch_attempts(parent_session_id, parent_agent_id, created_at);
CREATE INDEX IF NOT EXISTS ix_dsh_dispatch_status
  ON dsh_dispatch_attempts(status, updated_at);

CREATE TABLE IF NOT EXISTS dsh_run_outcomes (
  dataforge_session_id TEXT NOT NULL,
  turn_id              TEXT NOT NULL,
  status               TEXT NOT NULL,
  state                TEXT NOT NULL,
  outcome_json         TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (dataforge_session_id, turn_id)
);

CREATE TABLE IF NOT EXISTS dsh_run_locks (
  dataforge_session_id TEXT PRIMARY KEY,
  turn_id              TEXT NOT NULL,
  engine               TEXT NOT NULL,
  owner_id             TEXT NOT NULL,
  started_at           TEXT NOT NULL,
  heartbeat_at         TEXT NOT NULL,
  write_occurred       INTEGER NOT NULL DEFAULT 0,
  child_count          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS dsh_recovery_blocks (
  dataforge_session_id TEXT NOT NULL,
  dispatch_id          TEXT NOT NULL,
  target               TEXT NOT NULL,
  child_session_id     TEXT NOT NULL,
  reason               TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (dataforge_session_id, dispatch_id)
);

CREATE TABLE IF NOT EXISTS dsh_session_marks (
  dataforge_session_id TEXT PRIMARY KEY,
  write_occurred       INTEGER NOT NULL DEFAULT 0,
  child_count          INTEGER NOT NULL DEFAULT 0,
  last_turn_id         TEXT,
  updated_at           TEXT NOT NULL
);
`

type Store = { db: DatabaseSync; file: string }
let cached: Store | undefined

function home(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(process.env.HOME || process.env.USERPROFILE || ".", ".dataforge")
}

export function dshRunStoreFile(): string {
  return path.join(home(), "code-agents", "dsh-runtime.db")
}

/** 打开失败直接抛错；派发层据此停止，而不是绕过幂等。 */
export function openDshRunStore(): Store {
  const file = dshRunStoreFile()
  if (cached?.file === file) return cached
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;")
  db.exec(DDL)
  cached = { db, file }
  return cached
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

function mapBinding(row: Record<string, unknown>): DshSessionBinding {
  return {
    dataforgeSessionId: String(row.dataforge_session_id),
    acpSessionId: String(row.acp_session_id),
    dshAgentSessionId: String(row.dsh_agent_session_id),
    role: row.role as DshAgentRole,
    agentId: String(row.agent_id),
    workspace: String(row.workspace),
    ...(row.parent_session_id ? { parentDataforgeSessionId: String(row.parent_session_id) } : {}),
    ...(row.dispatch_id ? { dispatchId: String(row.dispatch_id) } : {}),
    turnId: String(row.turn_id),
    ...(row.publish_version !== null && row.publish_version !== undefined
      ? { publishVersion: Number(row.publish_version) }
      : {}),
    stepCount: Number(row.step_count ?? 0),
    steerCount: Number(row.steer_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function mapAttempt(row: Record<string, unknown>): DshDispatchAttempt {
  return {
    dispatchId: String(row.dispatch_id),
    parentSessionId: String(row.parent_session_id),
    parentAgentId: String(row.parent_agent_id),
    parentState: String(row.parent_state),
    target: String(row.target),
    childSessionId: String(row.child_session_id),
    attemptNo: Number(row.attempt_no ?? 1),
    inputHash: String(row.input_hash),
    scopeHash: String(row.scope_hash),
    reviewGeneration: Number(row.review_generation ?? 0),
    status: row.status as DshDispatchStatus,
    ...(row.result_json ? { result: parseJson<Record<string, unknown>>(row.result_json) } : {}),
    ...(row.error_json ? { error: parseJson<{ code: string; message: string }>(row.error_json) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function saveDshBinding(binding: DshSessionBinding): void {
  const { db } = openDshRunStore()
  db.prepare(
    `INSERT INTO dsh_session_bindings(
       dsh_agent_session_id, dataforge_session_id, acp_session_id, role, agent_id,
       workspace, parent_session_id, dispatch_id, turn_id, publish_version,
       step_count, steer_count, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dsh_agent_session_id) DO UPDATE SET
       dataforge_session_id=excluded.dataforge_session_id,
       acp_session_id=excluded.acp_session_id,
       role=excluded.role,
       agent_id=excluded.agent_id,
       workspace=excluded.workspace,
       parent_session_id=excluded.parent_session_id,
       dispatch_id=excluded.dispatch_id,
       turn_id=excluded.turn_id,
       publish_version=excluded.publish_version,
       step_count=excluded.step_count,
       steer_count=excluded.steer_count,
       updated_at=excluded.updated_at`,
  ).run(
    binding.dshAgentSessionId,
    binding.dataforgeSessionId,
    binding.acpSessionId,
    binding.role,
    binding.agentId,
    binding.workspace,
    binding.parentDataforgeSessionId ?? null,
    binding.dispatchId ?? null,
    binding.turnId,
    binding.publishVersion ?? null,
    binding.stepCount,
    binding.steerCount,
    binding.createdAt,
    binding.updatedAt,
  )
}

export function getDshBinding(dshAgentSessionId: string): DshSessionBinding | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_session_bindings WHERE dsh_agent_session_id = ?")
    .get(dshAgentSessionId) as Record<string, unknown> | undefined
  return row ? mapBinding(row) : null
}

export function findDshBindingByAcp(acpSessionId: string, role: DshAgentRole = "root"): DshSessionBinding | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_session_bindings WHERE acp_session_id = ? AND role = ? ORDER BY updated_at DESC LIMIT 1")
    .get(acpSessionId, role) as Record<string, unknown> | undefined
  return row ? mapBinding(row) : null
}

export function getDshRootBinding(dataforgeSessionId: string): DshSessionBinding | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_session_bindings WHERE dataforge_session_id = ? AND role = 'root' ORDER BY updated_at DESC LIMIT 1")
    .get(dataforgeSessionId) as Record<string, unknown> | undefined
  return row ? mapBinding(row) : null
}

/** ACP resume 后若 agent session header 变化，只更新映射，不覆盖业务 session。 */
export function rebindDshRootSession(dataforgeSessionId: string, dshAgentSessionId: string, acpSessionId: string, turnId?: string): DshSessionBinding {
  const current = getDshRootBinding(dataforgeSessionId)
  const now = new Date().toISOString()
  const binding: DshSessionBinding = {
    dataforgeSessionId,
    acpSessionId,
    dshAgentSessionId,
    role: "root",
    agentId: "docs-agent",
    workspace: current?.workspace ?? "",
    ...(turnId ? { turnId } : { turnId: current?.turnId ?? "" }),
    ...(current?.publishVersion !== undefined ? { publishVersion: current.publishVersion } : {}),
    stepCount: 0,
    steerCount: 0,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  }
  saveDshBinding(binding)
  return binding
}

export function updateDshBindingCounters(
  dshAgentSessionId: string,
  patch: { stepCount?: number; steerCount?: number; publishVersion?: number },
): void {
  const current = getDshBinding(dshAgentSessionId)
  if (!current) return
  saveDshBinding({
    ...current,
    ...(patch.stepCount !== undefined ? { stepCount: patch.stepCount } : {}),
    ...(patch.steerCount !== undefined ? { steerCount: patch.steerCount } : {}),
    ...(patch.publishVersion !== undefined ? { publishVersion: patch.publishVersion } : {}),
    updatedAt: new Date().toISOString(),
  })
}

/** 插入 attempt；相同 dispatchId 返回已有记录，不覆盖。 */
export function createDshDispatchAttempt(
  attempt: Omit<DshDispatchAttempt, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string },
): { attempt: DshDispatchAttempt; created: boolean } {
  const { db } = openDshRunStore()
  const now = new Date().toISOString()
  const createdAt = attempt.createdAt ?? now
  const updatedAt = attempt.updatedAt ?? now
  const result = db.prepare(
    `INSERT OR IGNORE INTO dsh_dispatch_attempts(
       dispatch_id, parent_session_id, parent_agent_id, parent_state, target,
       child_session_id, attempt_no, input_hash, scope_hash, review_generation,
       status, result_json, error_json, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    attempt.dispatchId,
    attempt.parentSessionId,
    attempt.parentAgentId,
    attempt.parentState,
    attempt.target,
    attempt.childSessionId,
    attempt.attemptNo,
    attempt.inputHash,
    attempt.scopeHash,
    attempt.reviewGeneration,
    attempt.status,
    attempt.result ? JSON.stringify(attempt.result) : null,
    attempt.error ? JSON.stringify(attempt.error) : null,
    createdAt,
    updatedAt,
  )
  const existing = getDshDispatchAttempt(attempt.dispatchId)
  if (!existing) throw new Error("E_DISPATCH_STORE_CORRUPT: attempt insert did not produce a row")
  return { attempt: existing, created: Number(result.changes) > 0 }
}

export function getDshDispatchAttempt(dispatchId: string): DshDispatchAttempt | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_dispatch_attempts WHERE dispatch_id = ?")
    .get(dispatchId) as Record<string, unknown> | undefined
  return row ? mapAttempt(row) : null
}

export function getDshDispatchAttemptByChild(childSessionId: string): DshDispatchAttempt | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_dispatch_attempts WHERE child_session_id = ?")
    .get(childSessionId) as Record<string, unknown> | undefined
  return row ? mapAttempt(row) : null
}

export function updateDshDispatchAttempt(
  dispatchId: string,
  patch: {
    status?: DshDispatchStatus
    result?: Record<string, unknown>
    error?: { code: string; message: string }
  },
): DshDispatchAttempt {
  const current = getDshDispatchAttempt(dispatchId)
  if (!current) throw new Error(`E_DISPATCH_NOT_FOUND: ${dispatchId}`)
  const next: DshDispatchAttempt = {
    ...current,
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.result !== undefined ? { result: patch.result, error: undefined } : {}),
    ...(patch.error !== undefined ? { error: patch.error } : {}),
    updatedAt: new Date().toISOString(),
  }
  openDshRunStore().db
    .prepare(
      `UPDATE dsh_dispatch_attempts SET
         status=?, result_json=?, error_json=?, updated_at=?
       WHERE dispatch_id=?`,
    )
    .run(
      next.status,
      next.result ? JSON.stringify(next.result) : null,
      next.error ? JSON.stringify(next.error) : null,
      next.updatedAt,
      dispatchId,
    )
  return next
}

export function findActiveDshAttemptByTarget(parentSessionId: string, target: string): DshDispatchAttempt | null {
  const rows = listDshDispatchAttempts(parentSessionId)
  return [...rows].reverse().find(attempt =>
    attempt.target === target && ["prepared", "starting", "running", "result_captured"].includes(attempt.status),
  ) ?? null
}

export function listDshDispatchAttempts(parentSessionId: string): DshDispatchAttempt[] {
  const rows = openDshRunStore().db
    .prepare("SELECT * FROM dsh_dispatch_attempts WHERE parent_session_id = ? ORDER BY created_at ASC")
    .all(parentSessionId) as Record<string, unknown>[]
  return rows.map(mapAttempt)
}

export function saveDshRunOutcome(outcome: DshRunOutcome): void {
  const { db } = openDshRunStore()
  const value = { ...outcome }
  db.prepare(
    `INSERT INTO dsh_run_outcomes(dataforge_session_id, turn_id, status, state, outcome_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(dataforge_session_id, turn_id) DO UPDATE SET
       status=excluded.status, state=excluded.state,
       outcome_json=excluded.outcome_json, updated_at=excluded.updated_at`,
  ).run(
    outcome.dataforgeSessionId,
    outcome.turnId,
    outcome.status,
    outcome.state,
    JSON.stringify(value),
    outcome.updatedAt,
  )
}

export function getDshRunOutcome(dataforgeSessionId: string, turnId: string): DshRunOutcome | null {
  const row = openDshRunStore().db
    .prepare("SELECT outcome_json FROM dsh_run_outcomes WHERE dataforge_session_id = ? AND turn_id = ?")
    .get(dataforgeSessionId, turnId) as { outcome_json?: string } | undefined
  return row?.outcome_json ? parseJson<DshRunOutcome>(row.outcome_json) ?? null : null
}

function mapRunLock(row: Record<string, unknown>): DshRunLock {
  return {
    dataforgeSessionId: String(row.dataforge_session_id),
    turnId: String(row.turn_id),
    engine: row.engine as DshRunLock["engine"],
    ownerId: String(row.owner_id),
    startedAt: String(row.started_at),
    heartbeatAt: String(row.heartbeat_at),
    writeOccurred: Number(row.write_occurred ?? 0) !== 0,
    childCount: Number(row.child_count ?? 0),
  }
}

/**
 * 跨进程运行锁。只有心跳超过 lease 才可抢占；存活进程的锁不会因宿主重启
 * 或第二个 adapter 实例而被绕开。调用方必须把 false 当作硬拒绝。
 */
export function acquireDshRunLock(
  lock: DshRunLock,
  leaseMs = 60_000,
): { acquired: boolean; current: DshRunLock | null } {
  const { db } = openDshRunStore()
  const now = Date.parse(lock.heartbeatAt)
  db.exec("BEGIN IMMEDIATE")
  try {
    const row = db.prepare("SELECT * FROM dsh_run_locks WHERE dataforge_session_id = ?")
      .get(lock.dataforgeSessionId) as Record<string, unknown> | undefined
    if (row) {
      const current = mapRunLock(row)
      const age = now - Date.parse(current.heartbeatAt)
      const sameOwner = current.ownerId === lock.ownerId && current.turnId === lock.turnId
      if (!sameOwner && Number.isFinite(age) && age >= 0 && age < leaseMs) {
        db.exec("COMMIT")
        return { acquired: false, current }
      }
    }
    db.prepare(
      `INSERT INTO dsh_run_locks(
         dataforge_session_id, turn_id, engine, owner_id, started_at,
         heartbeat_at, write_occurred, child_count
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dataforge_session_id) DO UPDATE SET
         turn_id=excluded.turn_id, engine=excluded.engine, owner_id=excluded.owner_id,
         started_at=excluded.started_at, heartbeat_at=excluded.heartbeat_at,
         write_occurred=excluded.write_occurred, child_count=excluded.child_count`,
    ).run(
      lock.dataforgeSessionId, lock.turnId, lock.engine, lock.ownerId, lock.startedAt,
      lock.heartbeatAt, lock.writeOccurred ? 1 : 0, lock.childCount,
    )
    db.exec("COMMIT")
    return { acquired: true, current: null }
  } catch (error) {
    try { db.exec("ROLLBACK") } catch { /* ignore */ }
    throw error
  }
}

export function getDshRunLock(dataforgeSessionId: string): DshRunLock | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_run_locks WHERE dataforge_session_id = ?")
    .get(dataforgeSessionId) as Record<string, unknown> | undefined
  return row ? mapRunLock(row) : null
}

export function renewDshRunLock(dataforgeSessionId: string, turnId: string, ownerId: string): boolean {
  const result = openDshRunStore().db
    .prepare("UPDATE dsh_run_locks SET heartbeat_at = ? WHERE dataforge_session_id = ? AND turn_id = ? AND owner_id = ?")
    .run(new Date().toISOString(), dataforgeSessionId, turnId, ownerId)
  return Number(result.changes) > 0
}

export interface DshSessionMark {
  dataforgeSessionId: string
  writeOccurred: boolean
  childCount: number
  lastTurnId?: string
  updatedAt: string
}

/** 旧 opencode 回退完成后也记录写标记，防止之后再被 DSH/opencode 自动切换重放。 */
export function markDshSessionWrite(dataforgeSessionId: string, turnId: string): void {
  markDshSessionActivity(dataforgeSessionId, turnId, { writeOccurred: true })
}

export function getDshSessionMark(dataforgeSessionId: string): DshSessionMark | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_session_marks WHERE dataforge_session_id = ?")
    .get(dataforgeSessionId) as Record<string, unknown> | undefined
  return row ? {
    dataforgeSessionId: String(row.dataforge_session_id),
    writeOccurred: Number(row.write_occurred ?? 0) !== 0,
    childCount: Number(row.child_count ?? 0),
    ...(row.last_turn_id ? { lastTurnId: String(row.last_turn_id) } : {}),
    updatedAt: String(row.updated_at),
  } : null
}

function markDshSessionActivity(dataforgeSessionId: string, turnId: string, patch: { writeOccurred?: boolean; childStarted?: boolean }): void {
  const { db } = openDshRunStore()
  const current = getDshSessionMark(dataforgeSessionId)
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO dsh_session_marks(dataforge_session_id, write_occurred, child_count, last_turn_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(dataforge_session_id) DO UPDATE SET
       write_occurred = MAX(write_occurred, excluded.write_occurred),
       child_count = child_count + excluded.child_count,
       last_turn_id = excluded.last_turn_id,
       updated_at = excluded.updated_at`,
  ).run(
    dataforgeSessionId,
    current?.writeOccurred || patch.writeOccurred ? 1 : 0,
    patch.childStarted ? 1 : 0,
    turnId,
    now,
  )
}

export function updateDshRunLockActivity(
  dataforgeSessionId: string,
  turnId: string,
  ownerId: string,
  patch: { writeOccurred?: boolean; childStarted?: boolean },
): DshRunLock | null {
  const current = getDshRunLock(dataforgeSessionId)
  if (!current || current.turnId !== turnId || current.ownerId !== ownerId) return null
  const next: DshRunLock = {
    ...current,
    heartbeatAt: new Date().toISOString(),
    writeOccurred: current.writeOccurred || patch.writeOccurred === true,
    childCount: current.childCount + (patch.childStarted ? 1 : 0),
  }
  openDshRunStore().db
    .prepare(
      `UPDATE dsh_run_locks SET heartbeat_at=?, write_occurred=?, child_count=?
       WHERE dataforge_session_id=? AND turn_id=? AND owner_id=?`,
    )
    .run(
      next.heartbeatAt, next.writeOccurred ? 1 : 0, next.childCount,
      dataforgeSessionId, turnId, ownerId,
    )
  markDshSessionActivity(dataforgeSessionId, turnId, patch)
  return next
}

export function releaseDshRunLock(dataforgeSessionId: string, turnId: string, ownerId: string): void {
  openDshRunStore().db
    .prepare("DELETE FROM dsh_run_locks WHERE dataforge_session_id = ? AND turn_id = ? AND owner_id = ?")
    .run(dataforgeSessionId, turnId, ownerId)
}

export function saveDshRecoveryBlock(block: DshRecoveryBlock): void {
  openDshRunStore().db
    .prepare(
      `INSERT INTO dsh_recovery_blocks(
         dataforge_session_id, dispatch_id, target, child_session_id, reason, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(dataforge_session_id, dispatch_id) DO UPDATE SET
         reason=excluded.reason, updated_at=excluded.updated_at`,
    )
    .run(
      block.dataforgeSessionId, block.dispatchId, block.target,
      block.childSessionId, block.reason, block.updatedAt,
    )
}

export function getDshRecoveryBlock(dataforgeSessionId: string, dispatchId: string): DshRecoveryBlock | null {
  const row = openDshRunStore().db
    .prepare("SELECT * FROM dsh_recovery_blocks WHERE dataforge_session_id = ? AND dispatch_id = ?")
    .get(dataforgeSessionId, dispatchId) as Record<string, unknown> | undefined
  return row ? {
    dataforgeSessionId: String(row.dataforge_session_id),
    dispatchId: String(row.dispatch_id),
    target: String(row.target),
    childSessionId: String(row.child_session_id),
    reason: String(row.reason),
    updatedAt: String(row.updated_at),
  } : null
}

export function listDshRecoveryBlocks(dataforgeSessionId: string): DshRecoveryBlock[] {
  const rows = openDshRunStore().db
    .prepare("SELECT * FROM dsh_recovery_blocks WHERE dataforge_session_id = ? ORDER BY updated_at ASC")
    .all(dataforgeSessionId) as Record<string, unknown>[]
  return rows.map(row => ({
    dataforgeSessionId: String(row.dataforge_session_id),
    dispatchId: String(row.dispatch_id),
    target: String(row.target),
    childSessionId: String(row.child_session_id),
    reason: String(row.reason),
    updatedAt: String(row.updated_at),
  }))
}

export function clearDshRecoveryBlocksForTarget(dataforgeSessionId: string, target: string): number {
  const result = openDshRunStore().db
    .prepare("DELETE FROM dsh_recovery_blocks WHERE dataforge_session_id = ? AND target = ?")
    .run(dataforgeSessionId, target)
  return Number(result.changes)
}

export function deleteDshSessionData(dataforgeSessionId: string): void {
  const { db } = openDshRunStore()
  const prefix = `${dataforgeSessionId}:%`
  db.prepare("DELETE FROM dsh_session_bindings WHERE dataforge_session_id = ? OR parent_session_id = ? OR dataforge_session_id LIKE ?")
    .run(dataforgeSessionId, dataforgeSessionId, prefix)
  db.prepare("DELETE FROM dsh_dispatch_attempts WHERE parent_session_id = ? OR child_session_id LIKE ?")
    .run(dataforgeSessionId, prefix)
  db.prepare("DELETE FROM dsh_run_outcomes WHERE dataforge_session_id = ?").run(dataforgeSessionId)
  db.prepare("DELETE FROM dsh_run_locks WHERE dataforge_session_id = ?").run(dataforgeSessionId)
  db.prepare("DELETE FROM dsh_recovery_blocks WHERE dataforge_session_id = ?").run(dataforgeSessionId)
  db.prepare("DELETE FROM dsh_session_marks WHERE dataforge_session_id = ?").run(dataforgeSessionId)
}

export function resetDshRunStoreForTest(): void {
  try {
    cached?.db.close()
  } catch {
    // ignore
  }
  cached = undefined
}
