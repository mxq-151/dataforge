/**
 * Theia 宿主控制面：ACP/DSH 会话绑定、run lock、session activity 与 turn outcome。
 *
 * 与工作流事务库 dsh-run-store 共用 SQLite 文件和连接，但表、类型和读写职责分离。
 * 插件只通过窄接口更新 binding counters/activity/outcome；Theia 通过 agents-core
 * 使用同一组控制面 API，不把这些表当作 Agent 业务状态机。
 */
import type { Store } from "./dsh-run-store"

export type DshAgentRole = "root" | "child"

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

export interface DshSessionMark {
  dataforgeSessionId: string
  writeOccurred: boolean
  childCount: number
  lastTurnId?: string
  updatedAt: string
}

function parseJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    return JSON.parse(raw) as T
  } catch {
    return undefined
  }
}

export function mapBinding(row: Record<string, unknown>): DshSessionBinding {
  return {
    dataforgeSessionId: String(row.dataforge_session_id),
    acpSessionId: String(row.acp_session_id),
    dshAgentSessionId: String(row.dsh_agent_session_id),
    role: row.role as DshAgentRole,
    agentId: String(row.agent_id),
    workspace: String(row.workspace),
    parentDataforgeSessionId: row.parent_session_id ? String(row.parent_session_id) : undefined,
    dispatchId: row.dispatch_id ? String(row.dispatch_id) : undefined,
    turnId: String(row.turn_id),
    publishVersion: row.publish_version === null || row.publish_version === undefined ? undefined : Number(row.publish_version),
    stepCount: Number(row.step_count ?? 0),
    steerCount: Number(row.steer_count ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export class DshControlStore {
  constructor(private readonly store: Store) {}

  private get db(): Store["db"] {
    return this.store.db
  }

  saveBinding(binding: DshSessionBinding): void {
    this.db.prepare(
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

  getBinding(dshAgentSessionId: string): DshSessionBinding | null {
    const row = this.db.prepare("SELECT * FROM dsh_session_bindings WHERE dsh_agent_session_id = ?")
      .get(dshAgentSessionId) as Record<string, unknown> | undefined
    return row ? mapBinding(row) : null
  }

  findBindingByAcp(acpSessionId: string, role: DshAgentRole = "root"): DshSessionBinding | null {
    const row = this.db.prepare("SELECT * FROM dsh_session_bindings WHERE acp_session_id = ? AND role = ? ORDER BY updated_at DESC LIMIT 1")
      .get(acpSessionId, role) as Record<string, unknown> | undefined
    return row ? mapBinding(row) : null
  }

  getRootBinding(dataforgeSessionId: string): DshSessionBinding | null {
    const row = this.db.prepare("SELECT * FROM dsh_session_bindings WHERE dataforge_session_id = ? AND role = 'root' ORDER BY updated_at DESC LIMIT 1")
      .get(dataforgeSessionId) as Record<string, unknown> | undefined
    return row ? mapBinding(row) : null
  }

  rebindRootSession(dataforgeSessionId: string, dshAgentSessionId: string, acpSessionId: string, turnId?: string): DshSessionBinding {
    const current = this.getRootBinding(dataforgeSessionId)
    const now = new Date().toISOString()
    const binding: DshSessionBinding = {
      dataforgeSessionId,
      acpSessionId,
      dshAgentSessionId,
      role: "root",
      agentId: current?.agentId ?? "docs-agent",
      workspace: current?.workspace ?? "",
      ...(turnId ? { turnId } : { turnId: current?.turnId ?? "" }),
      ...(current?.publishVersion !== undefined ? { publishVersion: current.publishVersion } : {}),
      stepCount: 0,
      steerCount: 0,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    }
    this.saveBinding(binding)
    return binding
  }

  updateBindingCounters(
    dshAgentSessionId: string,
    patch: { stepCount?: number; steerCount?: number; publishVersion?: number },
  ): void {
    const current = this.getBinding(dshAgentSessionId)
    if (!current) return
    this.saveBinding({
      ...current,
      ...(patch.stepCount !== undefined ? { stepCount: patch.stepCount } : {}),
      ...(patch.steerCount !== undefined ? { steerCount: patch.steerCount } : {}),
      ...(patch.publishVersion !== undefined ? { publishVersion: patch.publishVersion } : {}),
      updatedAt: new Date().toISOString(),
    })
  }

  saveOutcome(outcome: DshRunOutcome): void {
    this.db.prepare(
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
      JSON.stringify({ ...outcome }),
      outcome.updatedAt,
    )
  }

  getOutcome(dataforgeSessionId: string, turnId: string): DshRunOutcome | null {
    const row = this.db.prepare("SELECT outcome_json FROM dsh_run_outcomes WHERE dataforge_session_id = ? AND turn_id = ?")
      .get(dataforgeSessionId, turnId) as { outcome_json?: string } | undefined
    return row?.outcome_json ? parseJson<DshRunOutcome>(row.outcome_json) ?? null : null
  }

  private mapRunLock(row: Record<string, unknown>): DshRunLock {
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

  acquireRunLock(lock: DshRunLock, leaseMs = 60_000): { acquired: boolean; current: DshRunLock | null } {
    const now = Date.parse(lock.heartbeatAt)
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const row = this.db.prepare("SELECT * FROM dsh_run_locks WHERE dataforge_session_id = ?")
        .get(lock.dataforgeSessionId) as Record<string, unknown> | undefined
      if (row) {
        const current = this.mapRunLock(row)
        const age = now - Date.parse(current.heartbeatAt)
        const sameOwner = current.ownerId === lock.ownerId && current.turnId === lock.turnId
        if (!sameOwner && Number.isFinite(age) && age >= 0 && age < leaseMs) {
          this.db.exec("COMMIT")
          return { acquired: false, current }
        }
      }
      this.db.prepare(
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
      this.db.exec("COMMIT")
      return { acquired: true, current: null }
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* ignore */ }
      throw error
    }
  }

  getRunLock(dataforgeSessionId: string): DshRunLock | null {
    const row = this.db.prepare("SELECT * FROM dsh_run_locks WHERE dataforge_session_id = ?")
      .get(dataforgeSessionId) as Record<string, unknown> | undefined
    return row ? this.mapRunLock(row) : null
  }

  renewRunLock(dataforgeSessionId: string, turnId: string, ownerId: string): boolean {
    const result = this.db.prepare("UPDATE dsh_run_locks SET heartbeat_at = ? WHERE dataforge_session_id = ? AND turn_id = ? AND owner_id = ?")
      .run(new Date().toISOString(), dataforgeSessionId, turnId, ownerId)
    return Number(result.changes) > 0
  }

  getSessionMark(dataforgeSessionId: string): DshSessionMark | null {
    const row = this.db.prepare("SELECT * FROM dsh_session_marks WHERE dataforge_session_id = ?")
      .get(dataforgeSessionId) as Record<string, unknown> | undefined
    return row ? {
      dataforgeSessionId: String(row.dataforge_session_id),
      writeOccurred: Number(row.write_occurred ?? 0) !== 0,
      childCount: Number(row.child_count ?? 0),
      ...(row.last_turn_id ? { lastTurnId: String(row.last_turn_id) } : {}),
      updatedAt: String(row.updated_at),
    } : null
  }

  markSessionWrite(dataforgeSessionId: string, turnId: string): void {
    this.markSessionActivity(dataforgeSessionId, turnId, { writeOccurred: true })
  }

  private markSessionActivity(
    dataforgeSessionId: string,
    turnId: string,
    patch: { writeOccurred?: boolean; childStarted?: boolean },
  ): void {
    const current = this.getSessionMark(dataforgeSessionId)
    const now = new Date().toISOString()
    this.db.prepare(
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

  updateRunLockActivity(
    dataforgeSessionId: string,
    turnId: string,
    ownerId: string,
    patch: { writeOccurred?: boolean; childStarted?: boolean },
  ): DshRunLock | null {
    const current = this.getRunLock(dataforgeSessionId)
    if (!current || current.turnId !== turnId || current.ownerId !== ownerId) return null
    const next: DshRunLock = {
      ...current,
      heartbeatAt: new Date().toISOString(),
      writeOccurred: current.writeOccurred || patch.writeOccurred === true,
      childCount: current.childCount + (patch.childStarted ? 1 : 0),
    }
    this.db.prepare(
      `UPDATE dsh_run_locks SET heartbeat_at=?, write_occurred=?, child_count=?
       WHERE dataforge_session_id=? AND turn_id=? AND owner_id=?`,
    ).run(
      next.heartbeatAt, next.writeOccurred ? 1 : 0, next.childCount,
      dataforgeSessionId, turnId, ownerId,
    )
    this.markSessionActivity(dataforgeSessionId, turnId, patch)
    return next
  }

  releaseRunLock(dataforgeSessionId: string, turnId: string, ownerId: string): void {
    this.db.prepare("DELETE FROM dsh_run_locks WHERE dataforge_session_id = ? AND turn_id = ? AND owner_id = ?")
      .run(dataforgeSessionId, turnId, ownerId)
  }
}
