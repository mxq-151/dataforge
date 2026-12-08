/**
 * DSH 工作流运行库：dispatch attempt、崩溃恢复块与共享 SQLite 生命周期。
 *
 * 幂等记录无法写入时必须 fail closed，不能在“不知道是否执行过”的情况下继续派发。
 * 会话绑定、run lock、session mark、turn outcome 的实现属于 Theia 控制面，
 * 见 dsh-control-store.ts；这里保留兼容函数名并委托给同一数据库连接。
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { sanitizeForLlm } from "./backend"
import {
  DshControlStore,
  type DshSessionBinding,
  type DshRunOutcome,
  type DshRunLock,
} from "./dsh-control-store"

export type {
  DshAgentRole,
  DshSessionBinding,
  DshRunOutcome,
  DshRunLock,
  DshSessionMark,
} from "./dsh-control-store"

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

export type Store = { db: DatabaseSync; file: string }
let cached: Store | undefined
let cachedControl: { store: Store; control: DshControlStore } | undefined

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

export function dshControlStore(): DshControlStore {
  const store = openDshRunStore()
  if (!cachedControl || cachedControl.store !== store) {
    cachedControl = { store, control: new DshControlStore(store) }
  }
  return cachedControl.control
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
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

// ─── Theia 控制面兼容委托 ───────────────────────────────────────────────

export const saveDshBinding = (binding: DshSessionBinding): void => dshControlStore().saveBinding(binding)
export const getDshBinding = (id: string): DshSessionBinding | null => dshControlStore().getBinding(id)
export const findDshBindingByAcp = (id: string, role: "root" | "child" = "root") => dshControlStore().findBindingByAcp(id, role)
export const getDshRootBinding = (sessionId: string) => dshControlStore().getRootBinding(sessionId)
export const rebindDshRootSession = (sessionId: string, dshId: string, acpId: string, turnId?: string) =>
  dshControlStore().rebindRootSession(sessionId, dshId, acpId, turnId)
export const updateDshBindingCounters = (id: string, patch: { stepCount?: number; steerCount?: number; publishVersion?: number }) =>
  dshControlStore().updateBindingCounters(id, patch)
export const saveDshRunOutcome = (outcome: DshRunOutcome): void =>
  dshControlStore().saveOutcome(sanitizeForLlm(outcome) as DshRunOutcome)
export const getDshRunOutcome = (sessionId: string, turnId: string) => dshControlStore().getOutcome(sessionId, turnId)
export const acquireDshRunLock = (lock: DshRunLock, leaseMs = 60_000) => dshControlStore().acquireRunLock(lock, leaseMs)
export const getDshRunLock = (sessionId: string) => dshControlStore().getRunLock(sessionId)
export const renewDshRunLock = (sessionId: string, turnId: string, ownerId: string) => dshControlStore().renewRunLock(sessionId, turnId, ownerId)
export const markDshSessionWrite = (sessionId: string, turnId: string) => dshControlStore().markSessionWrite(sessionId, turnId)
export const getDshSessionMark = (sessionId: string) => dshControlStore().getSessionMark(sessionId)
export const updateDshRunLockActivity = (
  sessionId: string, turnId: string, ownerId: string,
  patch: { writeOccurred?: boolean; childStarted?: boolean },
) => dshControlStore().updateRunLockActivity(sessionId, turnId, ownerId, patch)
export const releaseDshRunLock = (sessionId: string, turnId: string, ownerId: string) =>
  dshControlStore().releaseRunLock(sessionId, turnId, ownerId)

// ─── Dispatch attempt 事务 ─────────────────────────────────────────────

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
  return [...listDshDispatchAttempts(parentSessionId)].reverse().find(attempt =>
    attempt.target === target && ["prepared", "starting", "running", "result_captured"].includes(attempt.status),
  ) ?? null
}

export function listDshDispatchAttempts(parentSessionId: string): DshDispatchAttempt[] {
  const rows = openDshRunStore().db
    .prepare("SELECT * FROM dsh_dispatch_attempts WHERE parent_session_id = ? ORDER BY created_at ASC")
    .all(parentSessionId) as Record<string, unknown>[]
  return rows.map(mapAttempt)
}

// ─── 崩溃恢复块 ────────────────────────────────────────────────────────

export function saveDshRecoveryBlock(block: DshRecoveryBlock): void {
  openDshRunStore().db.prepare(
    `INSERT INTO dsh_recovery_blocks(
       dataforge_session_id, dispatch_id, target, child_session_id, reason, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(dataforge_session_id, dispatch_id) DO UPDATE SET
       reason=excluded.reason, updated_at=excluded.updated_at`,
  ).run(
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
  cachedControl = undefined
}
