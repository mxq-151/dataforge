/**
 * agentkit.db：会话级运行态（A3）。
 *
 * 正常路径使用 `~/.dataforge/code-agents/agentkit.db` 的 agent_states 与
 * subagent_runs；开发阶段不迁移旧 JSON / subagent-context.db。
 * DB 打不开时由 state-guard / subagent-context 自行回退旧文件。
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface AgentStateRow {
  state: string
  facts: Record<string, unknown>
  updatedAt: string
}

export interface SubagentRunRow {
  seq: number
  agentId: string
  instruction?: unknown
  status: "completed" | "blocked" | "failed"
  output?: unknown
  at: string
}

export function agentkitDbFile(): string {
  const home = process.env.DATAFORGE_HOME?.trim() || path.join(requireHome(), ".dataforge")
  return path.join(home, "code-agents", "agentkit.db")
}

function requireHome(): string {
  // 避免在模块顶层读取 HOME，测试可在 setup 后修改 DATAFORGE_HOME。
  return process.env.HOME || process.env.USERPROFILE || "."
}

const DDL = `
CREATE TABLE IF NOT EXISTS agent_states (
  session_id TEXT NOT NULL,
  agent_id   TEXT NOT NULL,
  state      TEXT NOT NULL,
  facts_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, agent_id)
);
CREATE INDEX IF NOT EXISTS ix_agent_states_time ON agent_states(updated_at DESC);

CREATE TABLE IF NOT EXISTS subagent_runs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_session_id TEXT NOT NULL,
  parent_agent_id   TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  instruction       TEXT,
  status            TEXT NOT NULL CHECK (status IN ('completed','blocked','failed')),
  output            TEXT,
  at                TEXT NOT NULL,
  UNIQUE (parent_session_id, parent_agent_id, seq)
);
CREATE INDEX IF NOT EXISTS ix_subagent_runs_session
  ON subagent_runs(parent_session_id, parent_agent_id, seq);
`

type Store = { db: DatabaseSync; file: string }
let cached: Store | null | undefined
let warned = 0

function warnOnce(message: string): void {
  if (warned >= 5) return
  warned += 1
  console.warn(`[agentkit] agentkit.db：${message}`)
}

export function openAgentkitStore(): Store | null {
  const file = agentkitDbFile()
  if (cached !== undefined && cached?.file === file) return cached
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;")
    db.exec(DDL)
    cached = { db, file }
  } catch (error) {
    warnOnce(`打开失败，回退文件运行态：${error instanceof Error ? error.message : String(error)}`)
    cached = null
  }
  return cached
}

function parseStateFacts(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined || raw === "") return {}
  if (typeof raw !== "string") throw new Error("E_STATE_CORRUPT: agent_states.facts_json 不是文本")
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error("E_STATE_CORRUPT: agent_states.facts_json 无法解析")
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("E_STATE_CORRUPT: agent_states.facts_json 不是对象")
  }
  return value as Record<string, unknown>
}

function parseUnknown(raw: unknown): unknown {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

function stringify(value: unknown): string | null {
  if (value === undefined) return null
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

export function loadAgentState(sessionId: string, agentId: string): AgentStateRow | null | undefined {
  const store = openAgentkitStore()
  if (!store) return undefined
  try {
    const row = store.db
      .prepare("SELECT state, facts_json, updated_at FROM agent_states WHERE session_id = ? AND agent_id = ?")
      .get(sessionId, agentId) as Record<string, unknown> | undefined
    if (!row) return null
    const state = String(row.state)
    if (!state) throw new Error("E_STATE_CORRUPT: agent_states.state 为空")
    return { state, facts: parseStateFacts(row.facts_json), updatedAt: String(row.updated_at) }
  } catch (error) {
    // 损坏记录与存储不可用必须区分：前者 fail closed，不能回退文件后重置 initial。
    if (error instanceof Error && error.message.startsWith("E_STATE_CORRUPT")) throw error
    warnOnce(`读取状态失败：${error instanceof Error ? error.message : String(error)}`)
    // undefined 表示“无法确认是否存在记录”，调用方必须回退文件；
    // 只有查询成功且无行才能返回 null，否则 DB 故障会被误当成新会话。
    return undefined
  }
}

export function saveAgentState(sessionId: string, agentId: string, state: string, facts: Record<string, unknown>): boolean {
  const store = openAgentkitStore()
  if (!store) return false
  try {
    store.db
      .prepare(
        `INSERT INTO agent_states(session_id, agent_id, state, facts_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id, agent_id) DO UPDATE SET
           state = excluded.state, facts_json = excluded.facts_json, updated_at = excluded.updated_at`,
      )
      .run(sessionId, agentId, state, JSON.stringify(facts), new Date().toISOString())
    return true
  } catch (error) {
    warnOnce(`写入状态失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export function deleteAgentState(sessionId: string, agentId: string): void {
  const store = openAgentkitStore()
  if (!store) return
  try {
    store.db.prepare("DELETE FROM agent_states WHERE session_id = ? AND agent_id = ?").run(sessionId, agentId)
  } catch {
    // 测试清理与删除会话路径不因此中断。
  }
}

export function deleteAgentSession(sessionId: string): void {
  const store = openAgentkitStore()
  if (!store) return
  try {
    // 子 agent 的 state sessionId 形如 `<parent>:<agent>:<run>:<seq>`；
    // 降级文件名会把冒号替换为下划线，因此用转义后的前缀匹配。
    const nested = `substr(session_id, 1, length(?) + 1) = ? || ':'`
    store.db.prepare(`DELETE FROM agent_states WHERE session_id = ? OR ${nested}`).run(sessionId, sessionId, sessionId)
    store.db
      .prepare(`DELETE FROM subagent_runs WHERE parent_session_id = ? OR ${nested.replaceAll("session_id", "parent_session_id")}`)
      .run(sessionId, sessionId, sessionId)
  } catch (error) {
    warnOnce(`删除会话运行态失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

export function nextSubagentSeq(sessionId: string, parentAgentId: string): number {
  const store = openAgentkitStore()
  if (!store) return 1
  const row = store.db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM subagent_runs WHERE parent_session_id = ? AND parent_agent_id = ?")
    .get(sessionId, parentAgentId) as { next: number }
  return Number(row.next ?? 1)
}

export function insertSubagentRun(
  sessionId: string,
  parentAgentId: string,
  row: Omit<SubagentRunRow, "seq" | "at"> & { seq?: number; at?: string },
): boolean {
  const store = openAgentkitStore()
  if (!store) return false
  try {
    const seq = row.seq ?? nextSubagentSeq(sessionId, parentAgentId)
    store.db
      .prepare(
        `INSERT OR REPLACE INTO subagent_runs
         (parent_session_id, parent_agent_id, agent_id, seq, instruction, status, output, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        parentAgentId,
        row.agentId,
        seq,
        stringify(row.instruction),
        row.status,
        stringify(row.output),
        row.at ?? new Date().toISOString(),
      )
    store.db
      .prepare(
        `DELETE FROM subagent_runs
         WHERE parent_session_id = ? AND parent_agent_id = ?
           AND seq <= (SELECT COALESCE(MAX(seq), 0) - 20 FROM subagent_runs
                       WHERE parent_session_id = ? AND parent_agent_id = ?)`,
      )
      .run(sessionId, parentAgentId, sessionId, parentAgentId)
    return true
  } catch (error) {
    warnOnce(`写入子 agent 台账失败：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

export function listSubagentRuns(sessionId: string, parentAgentId: string): SubagentRunRow[] | null {
  const store = openAgentkitStore()
  if (!store) return null
  try {
    const rows = store.db
      .prepare(
        `SELECT seq, agent_id, instruction, status, output, at
         FROM subagent_runs WHERE parent_session_id = ? AND parent_agent_id = ? ORDER BY seq ASC`,
      )
      .all(sessionId, parentAgentId) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      seq: Number(row.seq),
      agentId: String(row.agent_id),
      instruction: parseUnknown(row.instruction),
      status: row.status as SubagentRunRow["status"],
      output: parseUnknown(row.output),
      at: String(row.at),
    }))
  } catch (error) {
    warnOnce(`读取子 agent 台账失败：${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export function clearSubagentRuns(sessionId: string): void {
  const store = openAgentkitStore()
  if (!store) return
  try {
    store.db.prepare("DELETE FROM subagent_runs WHERE parent_session_id = ?").run(sessionId)
  } catch {
    // 测试清理失败不影响断言；DB 故障已由读取路径告警。
  }
}

/** 测试/运维：关闭并重置连接缓存（删除临时 DATAFORGE_HOME 前调用）。 */
export function resetAgentkitStoreForTest(): void {
  try {
    cached?.db.close()
  } catch {
    // ignore
  }
  cached = undefined
}
