/**
 * runstore：中间产物 SQLite 存储 v2（docs/sqlite-run-store-v2-design.md）。
 *
 * 每项目一库 `<procs>/<project>/procs.db`（WAL），node:sqlite 驱动——
 * vitest（Node 22）与 opencode 运行时（Bun 1.4+）都已验证可用，esbuild 的
 * `external:['node:*']` 直接覆盖。
 *
 * 失败隔离（与 lookup-catalog 同精神）：任何 DB 故障只降级不阻断——
 * 打不开库时全部写入函数静默跳过（进程内告警一次），工具主流程照常走文件产物。
 *
 * req-doc 先行（ENABLED_KITS）；其余 kit 继续走文件产物，零影响。
 * 双写策略：JSON 文件继续落一份兼容快照（前端/旧 run 依赖），DB 为主。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { nowIso } from "./io"
import { procsRoot } from "./procs"

export const RUNSTORE_SCHEMA_VERSION = 2

const DEFAULT_KITS = "req-doc,qa"

/** kit 级开关：DATAFORGE_RUNSTORE_KITS 覆盖（逗号分隔；off 关闭）。默认 req-doc 先行。 */
export function runstoreEnabled(kit: string): boolean {
  const raw = process.env.DATAFORGE_RUNSTORE_KITS?.trim()
  if (!raw) return DEFAULT_KITS.split(",").includes(kit)
  if (raw.toLowerCase() === "off") return false
  return raw.split(",").map((item) => item.trim()).includes(kit)
}

function sha1(content: string): string {
  return crypto.createHash("sha1").update(content, "utf8").digest("hex")
}

type Store = { db: DatabaseSync; procsDir: string; blobDir: string }

const stores = new Map<string, Store | null>()
let warnCount = 0

function warnOnce(message: string): void {
  if (warnCount >= 5) return
  warnCount += 1
  console.warn(`[agentkit] runstore：${message}`)
}

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id          TEXT PRIMARY KEY,
  kit             TEXT NOT NULL,
  host            TEXT NOT NULL,
  project_code    TEXT NOT NULL,
  project_root    TEXT NOT NULL,
  business_name   TEXT,
  model_version   INTEGER,
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running','completed','failed','stopped')),
  status_reason   TEXT,
  root_session_id TEXT,
  started_at      TEXT NOT NULL,
  ended_at        TEXT,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_runs_kit_time ON runs(kit, started_at DESC);

CREATE TABLE IF NOT EXISTS invocations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL REFERENCES runs(run_id),
  seq         INTEGER NOT NULL,
  agent       TEXT NOT NULL,
  role        TEXT,
  mode        TEXT,
  round       INTEGER,
  parent_id   INTEGER REFERENCES invocations(id),
  session_id  TEXT,
  model_id    TEXT,
  provider_id TEXT,
  status      TEXT NOT NULL DEFAULT 'running'
              CHECK (status IN ('running','completed','failed','blocked','cancelled')),
  error       TEXT,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  UNIQUE (run_id, seq)
);
CREATE INDEX IF NOT EXISTS ix_invocations_run ON invocations(run_id, seq);
CREATE INDEX IF NOT EXISTS ix_invocations_session ON invocations(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_invocations_parent ON invocations(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS tool_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT,
  invocation_id INTEGER REFERENCES invocations(id),
  kit           TEXT NOT NULL,
  tool          TEXT NOT NULL,
  agent         TEXT,
  session_id    TEXT,
  message_id    TEXT,
  attempt       INTEGER NOT NULL DEFAULT 1,
  args_hash     TEXT NOT NULL,
  arg_bytes     INTEGER NOT NULL,
  args          TEXT,
  result_code   TEXT NOT NULL,
  ok            INTEGER NOT NULL,
  result_bytes  INTEGER NOT NULL,
  error         TEXT,
  started_at    TEXT NOT NULL,
  ended_at      TEXT NOT NULL,
  duration_ms   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_tool_calls_run_tool ON tool_calls(run_id, tool);
CREATE INDEX IF NOT EXISTS ix_tool_calls_inv ON tool_calls(invocation_id) WHERE invocation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tool_calls_hash ON tool_calls(args_hash);
CREATE INDEX IF NOT EXISTS ix_tool_calls_time ON tool_calls(kit, started_at);

CREATE TABLE IF NOT EXISTS run_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT,
  invocation_id INTEGER REFERENCES invocations(id),
  kit           TEXT,
  type          TEXT NOT NULL,
  actor         TEXT,
  level         TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info','warn','error')),
  detail        TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_run_events_run ON run_events(run_id, at);
CREATE INDEX IF NOT EXISTS ix_run_events_type ON run_events(type);

CREATE TABLE IF NOT EXISTS exchanges (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL REFERENCES runs(run_id),
  invocation_id  INTEGER REFERENCES invocations(id),
  kind           TEXT NOT NULL CHECK (kind IN ('dispatch','result','handoff')),
  from_agent     TEXT NOT NULL,
  to_agent       TEXT NOT NULL,
  status         TEXT CHECK (status IN ('ok','partial','failed','blocked')),
  summary        TEXT,
  payload        TEXT,
  payload_bytes  INTEGER NOT NULL DEFAULT 0,
  blob_path      TEXT,
  refs           TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_exchanges_run ON exchanges(run_id, created_at);
CREATE INDEX IF NOT EXISTS ix_exchanges_pair ON exchanges(run_id, kind, from_agent, to_agent);
CREATE INDEX IF NOT EXISTS ix_exchanges_inv ON exchanges(invocation_id) WHERE invocation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS run_states (
  run_id        TEXT NOT NULL REFERENCES runs(run_id),
  kit           TEXT NOT NULL,
  state         TEXT NOT NULL,
  business_name TEXT,
  doc_path      TEXT,
  finalized_at  TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, kit)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id        TEXT REFERENCES runs(run_id),
  invocation_id INTEGER REFERENCES invocations(id),
  producer      TEXT,
  kind          TEXT NOT NULL,
  name          TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  parent_id     INTEGER REFERENCES artifacts(id),
  storage       TEXT NOT NULL DEFAULT 'inline' CHECK (storage IN ('inline','blob','fs')),
  content       TEXT,
  blob_path     TEXT,
  fs_path       TEXT,
  content_hash  TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_artifacts_run ON artifacts(run_id, kind);
CREATE INDEX IF NOT EXISTS ix_artifacts_hash ON artifacts(content_hash);
CREATE INDEX IF NOT EXISTS ix_artifacts_lineage ON artifacts(parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS usage_messages (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id             TEXT REFERENCES runs(run_id),
  invocation_id      INTEGER REFERENCES invocations(id),
  kit                TEXT,
  session_id         TEXT NOT NULL,
  message_id         TEXT NOT NULL,
  agent              TEXT,
  model_id           TEXT,
  provider_id        TEXT,
  in_run_window      INTEGER NOT NULL DEFAULT 1,
  input_tokens       INTEGER NOT NULL DEFAULT 0,
  output_tokens      INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens   INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens       INTEGER NOT NULL DEFAULT 0,
  cost               REAL NOT NULL DEFAULT 0,
  finish             TEXT,
  created_at         TEXT,
  completed_at       TEXT,
  collected_at       TEXT NOT NULL,
  UNIQUE (session_id, message_id)
);
CREATE INDEX IF NOT EXISTS ix_usage_run ON usage_messages(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_usage_run_agent ON usage_messages(run_id, agent);
CREATE INDEX IF NOT EXISTS ix_usage_model ON usage_messages(model_id);
CREATE INDEX IF NOT EXISTS ix_usage_session ON usage_messages(session_id);

CREATE TABLE IF NOT EXISTS deliverables (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id                  TEXT NOT NULL REFERENCES runs(run_id),
  kit                     TEXT NOT NULL,
  fs_path                 TEXT NOT NULL,
  kind                    TEXT NOT NULL,
  title                   TEXT,
  dir_name                TEXT,
  content_hash            TEXT NOT NULL,
  bytes                   INTEGER NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'final'
                          CHECK (status IN ('final','superseded','withdrawn')),
  finalized_by_invocation INTEGER REFERENCES invocations(id),
  invocations_count       INTEGER,
  tool_calls_count        INTEGER,
  usage_tokens            INTEGER,
  usage_cost              REAL,
  review_verdict          TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  UNIQUE (run_id, fs_path)
);
CREATE INDEX IF NOT EXISTS ix_deliverables_path ON deliverables(fs_path, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_deliverables_kit ON deliverables(kit, created_at DESC);

CREATE VIEW IF NOT EXISTS v_usage_by_agent AS
SELECT run_id, agent, COUNT(*) AS messages,
       SUM(input_tokens) AS input, SUM(output_tokens) AS output,
       SUM(reasoning_tokens) AS reasoning,
       SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write,
       SUM(total_tokens) AS total, ROUND(SUM(cost), 6) AS cost
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, agent;

CREATE VIEW IF NOT EXISTS v_usage_by_model AS
SELECT run_id, model_id, provider_id, COUNT(*) AS messages,
       SUM(total_tokens) AS total, ROUND(SUM(cost), 6) AS cost
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, model_id, provider_id;

CREATE VIEW IF NOT EXISTS v_cache_efficiency AS
SELECT run_id, agent, model_id,
       SUM(cache_read_tokens) AS cache_read, SUM(input_tokens) AS cold_input,
       CASE WHEN SUM(cache_read_tokens) + SUM(input_tokens) > 0
            THEN ROUND(1.0 * SUM(cache_read_tokens) / (SUM(cache_read_tokens) + SUM(input_tokens)), 4)
            ELSE NULL END AS hit_rate
FROM usage_messages WHERE in_run_window = 1
GROUP BY run_id, agent, model_id;

CREATE VIEW IF NOT EXISTS v_invocation_tree AS
WITH RECURSIVE t AS (
  SELECT id, run_id, seq, agent, role, mode, round, parent_id, status,
         started_at, ended_at, 0 AS depth, printf('%02d', seq) AS path
  FROM invocations WHERE parent_id IS NULL
  UNION ALL
  SELECT i.id, i.run_id, i.seq, i.agent, i.role, i.mode, i.round, i.parent_id, i.status,
         i.started_at, i.ended_at, t.depth + 1, t.path || '.' || printf('%02d', i.seq)
  FROM invocations i JOIN t ON i.parent_id = t.id
)
SELECT * FROM t;

CREATE VIEW IF NOT EXISTS v_run_timeline AS
SELECT run_id, started_at AS at, 'invocation.start' AS type, agent AS actor,
       mode || '#' || seq AS detail
  FROM invocations
UNION ALL
SELECT run_id, ended_at, 'invocation.end', agent, status
  FROM invocations WHERE ended_at IS NOT NULL
UNION ALL
SELECT run_id, created_at, 'exchange.' || kind, from_agent || ' -> ' || to_agent,
       SUBSTR(COALESCE(summary, ''), 1, 120)
  FROM exchanges
UNION ALL
SELECT run_id, at, type, actor, SUBSTR(COALESCE(detail, ''), 1, 160)
  FROM run_events;

CREATE VIEW IF NOT EXISTS v_retry_hotspots AS
SELECT run_id, tool, args_hash, COUNT(*) AS attempts,
       SUM(duration_ms) AS spent_ms,
       SUM(CASE WHEN ok = 0 THEN duration_ms ELSE 0 END) AS wasted_ms
FROM tool_calls
GROUP BY run_id, tool, args_hash
HAVING COUNT(*) > 1;

CREATE VIEW IF NOT EXISTS v_exchange_matrix AS
SELECT run_id, from_agent, to_agent, kind, COUNT(*) AS msgs, SUM(payload_bytes) AS bytes
FROM exchanges
GROUP BY run_id, from_agent, to_agent, kind;

CREATE VIEW IF NOT EXISTS v_pending_dispatches AS
SELECT d.id AS dispatch_id, d.run_id, d.from_agent, d.to_agent, d.created_at
FROM exchanges d
LEFT JOIN exchanges r
       ON r.kind = 'result' AND r.run_id = d.run_id AND r.invocation_id = d.invocation_id
WHERE d.kind = 'dispatch' AND r.id IS NULL;

CREATE VIEW IF NOT EXISTS v_deliverable_overview AS
SELECT d.fs_path, d.kind, d.title, d.status AS delivery_status, d.content_hash,
       d.run_id, r.kit, r.business_name, r.model_version, r.status AS run_status,
       d.invocations_count, d.tool_calls_count, d.usage_tokens, d.usage_cost,
       d.review_verdict, d.created_at AS delivered_at
FROM deliverables d JOIN runs r ON r.run_id = d.run_id;
`

/** 打开（或复用）项目库。失败返回 null（调用方静默降级）。 */
function openStore(root: string): Store | null {
  const procsDir = (() => {
    try {
      return procsRoot(root)
    } catch {
      return null
    }
  })()
  if (!procsDir) return null
  const cached = stores.get(procsDir)
  if (cached !== undefined) return cached
  let store: Store | null = null
  try {
    fs.mkdirSync(procsDir, { recursive: true })
    const db = new DatabaseSync(path.join(procsDir, "procs.db"))
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;")
    db.exec(DDL)
    db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      "schema_version",
      String(RUNSTORE_SCHEMA_VERSION),
    )
    store = { db, procsDir, blobDir: path.join(procsDir, "blobs") }
  } catch (error) {
    warnOnce(`打开失败，降级为文件产物模式：${error instanceof Error ? error.message : String(error)}`)
    store = null
  }
  stores.set(procsDir, store)
  return store
}

// ── runs ─────────────────────────────────────────────────────────────────

export type RunUpsertInput = {
  runId: string
  kit: string
  businessName?: string | null
  modelVersion?: number | null
  status?: "running" | "completed" | "failed" | "stopped"
  statusReason?: string | null
  rootSessionId?: string | null
}

/** run 登记/更新（req-doc 的 createRun / finalize 都走这里）。 */
export function upsertRun(root: string, input: RunUpsertInput): void {
  const store = openStore(root)
  if (!store) return
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO runs (run_id, kit, host, project_code, project_root, business_name, model_version,
                         status, status_reason, root_session_id, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         business_name = COALESCE(excluded.business_name, business_name),
         model_version = COALESCE(excluded.model_version, model_version),
         status = excluded.status,
         status_reason = COALESCE(excluded.status_reason, status_reason),
         root_session_id = COALESCE(excluded.root_session_id, root_session_id),
         ended_at = CASE WHEN excluded.status = 'running' THEN ended_at ELSE excluded.updated_at END,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.runId,
      input.kit,
      process.env.DATAFORGE_API_HOST?.trim() || "localhost:8082",
      path.basename(path.resolve(root)),
      path.resolve(root),
      input.businessName ?? null,
      input.modelVersion ?? null,
      input.status ?? "running",
      input.statusReason ?? null,
      input.rootSessionId ?? null,
      now,
      input.status === "running" ? null : now,
      now,
    )
}

// ── run_states ───────────────────────────────────────────────────────────

export type RunStateInput = {
  runId: string
  kit: string
  state: unknown
  businessName?: string | null
  docPath?: string | null
  finalizedAt?: string | null
}

/** kit 活状态（可变当前态，UPSERT）。 */
export function upsertRunState(root: string, input: RunStateInput): void {
  const store = openStore(root)
  if (!store) return
  store.db
    .prepare(
      `INSERT INTO run_states (run_id, kit, state, business_name, doc_path, finalized_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, kit) DO UPDATE SET
         state = excluded.state,
         business_name = excluded.business_name,
         doc_path = excluded.doc_path,
         finalized_at = excluded.finalized_at,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.runId,
      input.kit,
      JSON.stringify(input.state, null, 2),
      input.businessName ?? null,
      input.docPath ?? null,
      input.finalizedAt ?? null,
      nowIso(),
    )
}

export type RunStateRow = {
  runId: string
  kit: string
  state: Record<string, unknown>
  businessName: string | null
  docPath: string | null
  finalizedAt: string | null
  updatedAt: string
}

/** 读 kit 活状态（run 状态的 DB 面）。 */
export function getRunState(root: string, runId: string, kit: string): RunStateRow | null {
  const store = openStore(root)
  if (!store) return null
  const row = store.db
    .prepare("SELECT run_id, kit, state, business_name, doc_path, finalized_at, updated_at FROM run_states WHERE run_id = ? AND kit = ?")
    .get(runId, kit)
  if (!row) return null
  const record = row as Record<string, unknown>
  let state: Record<string, unknown> = {}
  try {
    state = JSON.parse(String(record.state ?? "{}")) as Record<string, unknown>
  } catch {
    /* 状态损坏时返回空对象，调用方按 run 不存在处理（单写化后无文件回退） */
  }
  return {
    runId: String(record.run_id),
    kit: String(record.kit),
    state,
    businessName: record.business_name === null ? null : String(record.business_name),
    docPath: record.doc_path === null ? null : String(record.doc_path),
    finalizedAt: record.finalized_at === null ? null : String(record.finalized_at),
    updatedAt: String(record.updated_at),
  }
}

// ── run_events ───────────────────────────────────────────────────────────

export type RunEventInput = {
  runId?: string | null
  invocationId?: number | null
  kit?: string | null
  type: string
  actor?: string | null
  level?: "info" | "warn" | "error"
  detail?: unknown
}

export function insertRunEvent(root: string, input: RunEventInput): void {
  const store = openStore(root)
  if (!store) return
  store.db
    .prepare(
      "INSERT INTO run_events (run_id, invocation_id, kit, type, actor, level, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.runId ?? null,
      input.invocationId ?? null,
      input.kit ?? null,
      input.type,
      input.actor ?? null,
      input.level ?? "info",
      input.detail === undefined ? null : JSON.stringify(input.detail),
      nowIso(),
    )
}

// ── tool_calls ───────────────────────────────────────────────────────────

export type ToolCallRecord = {
  runId: string | null
  kit: string
  tool: string
  agent: string | null
  sessionId: string | null
  messageId: string | null
  attempt: number
  argsHash: string
  argBytes: number
  args: unknown
  resultCode: string
  ok: boolean
  resultBytes: number
  error?: string | null
  startedAt: string
  endedAt: string
  durationMs: number
}

/** 工具调用账（events.ts 的 DB 面；run_id 可空=孤儿调用）。 */
export function recordToolCall(root: string, event: ToolCallRecord): void {
  const store = openStore(root)
  if (!store) return
  store.db
    .prepare(
      `INSERT INTO tool_calls (run_id, kit, tool, agent, session_id, message_id, attempt, args_hash,
                               arg_bytes, args, result_code, ok, result_bytes, error, started_at, ended_at, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      event.runId,
      event.kit,
      event.tool,
      event.agent,
      event.sessionId,
      event.messageId,
      event.attempt,
      event.argsHash,
      event.argBytes,
      event.args === undefined ? null : JSON.stringify(event.args),
      event.resultCode,
      event.ok ? 1 : 0,
      event.resultBytes,
      event.error ?? null,
      event.startedAt,
      event.endedAt,
      event.durationMs,
    )
}

// ── 读面（替代已下线的 events.jsonl / usage.json / run.json）──────────────

/** 同 run + tool + argsHash 的既有调用数：attempt 的 DB 权威来源（写入前查）。 */
export function countToolCallAttempts(
  root: string,
  input: { runId: string | null; tool: string; argsHash: string },
): number {
  const store = openStore(root)
  if (!store) return 0
  try {
    const row = store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tool_calls
          WHERE tool = ? AND args_hash = ? AND run_id IS ?`,
      )
      .get(input.tool, input.argsHash, input.runId) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}

/** run 内出现过的 session/message 引用（原 events.jsonl 的用途：限定 usage 采集窗口）。 */
export function listEventRefs(root: string, runId: string): { sessions: string[]; messages: string[] } {
  const store = openStore(root)
  if (!store) return { sessions: [], messages: [] }
  try {
    const sessions = (
      store.db
        .prepare(`SELECT DISTINCT session_id AS v FROM tool_calls WHERE run_id = ? AND session_id IS NOT NULL`)
        .all(runId) as Array<{ v: string }>
    ).map((row) => row.v)
    const messages = (
      store.db
        .prepare(`SELECT DISTINCT message_id AS v FROM tool_calls WHERE run_id = ? AND message_id IS NOT NULL`)
        .all(runId) as Array<{ v: string }>
    ).map((row) => row.v)
    return { sessions, messages }
  } catch {
    return { sessions: [], messages: [] }
  }
}

export type RunRow = {
  runId: string
  kit: string
  host: string
  projectCode: string
  projectRoot: string
  businessName: string | null
  modelVersion: number | null
  status: string
  statusReason: string | null
  rootSessionId: string | null
  startedAt: string
  endedAt: string | null
  updatedAt: string
}

/** 读 run 登记行（原 run.json 的替代）。 */
export function getRunRow(root: string, runId: string): RunRow | null {
  const store = openStore(root)
  if (!store) return null
  try {
    const row = store.db
      .prepare(
        `SELECT run_id, kit, host, project_code, project_root, business_name, model_version,
                status, status_reason, root_session_id, started_at, ended_at, updated_at
           FROM runs WHERE run_id = ?`,
      )
      .get(runId) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      runId: String(row.run_id),
      kit: String(row.kit),
      host: String(row.host),
      projectCode: String(row.project_code),
      projectRoot: String(row.project_root),
      businessName: row.business_name === null ? null : String(row.business_name),
      modelVersion: row.model_version === null ? null : Number(row.model_version),
      status: String(row.status),
      statusReason: row.status_reason === null ? null : String(row.status_reason),
      rootSessionId: row.root_session_id === null ? null : String(row.root_session_id),
      startedAt: String(row.started_at),
      endedAt: row.ended_at === null ? null : String(row.ended_at),
      updatedAt: String(row.updated_at),
    }
  } catch {
    return null
  }
}

export type ToolCallRow = {
  runId: string | null
  kit: string
  tool: string
  agent: string | null
  sessionId: string | null
  messageId: string | null
  attempt: number
  argsHash: string
  argBytes: number
  args: unknown
  resultCode: string
  ok: boolean
  resultBytes: number
  error: string | null
  startedAt: string
  endedAt: string
  durationMs: number
}

/** 按运行读取工具调用记录（runId=null 读项目级孤儿记录）。 */
export function listToolCalls(root: string, runId: string | null): ToolCallRow[] {
  const store = openStore(root)
  if (!store) return []
  const rows = store.db
    .prepare(`SELECT * FROM tool_calls WHERE run_id IS ? ORDER BY id ASC`)
    .all(runId) as Array<Record<string, unknown>>
  return rows.map((row) => {
    let args: unknown = null
    if (typeof row.args === "string" && row.args !== "") {
      try {
        args = JSON.parse(row.args)
      } catch {
        args = row.args
      }
    }
    return {
      runId: row.run_id === null ? null : String(row.run_id),
      kit: String(row.kit),
      tool: String(row.tool),
      agent: row.agent === null ? null : String(row.agent),
      sessionId: row.session_id === null ? null : String(row.session_id),
      messageId: row.message_id === null ? null : String(row.message_id),
      attempt: Number(row.attempt),
      argsHash: String(row.args_hash),
      argBytes: Number(row.arg_bytes),
      args,
      resultCode: String(row.result_code),
      ok: Number(row.ok) === 1,
      resultBytes: Number(row.result_bytes),
      error: row.error === null ? null : String(row.error),
      startedAt: String(row.started_at),
      endedAt: String(row.ended_at),
      durationMs: Number(row.duration_ms),
    }
  })
}

// ── exchanges ────────────────────────────────────────────────────────────

export type ExchangeInput = {
  runId: string
  kind: "dispatch" | "result" | "handoff"
  fromAgent: string
  toAgent: string
  status?: "ok" | "partial" | "failed" | "blocked" | null
  summary?: string | null
  payload?: unknown
  refs?: string[] | null
  invocationId?: number | null
}

export function insertExchange(root: string, input: ExchangeInput): { id: number; payloadBytes: number } | null {
  const store = openStore(root)
  if (!store) return null
  const payloadText = input.payload === undefined ? null : JSON.stringify(input.payload, null, 2)
  const payloadBytes = payloadText === null ? 0 : Buffer.byteLength(payloadText, "utf8")
  // 单写 SQLite：exchange payload 一律内联，不再落 blobs/<hash> 外置文件。
  const content: string | null = payloadText
  const blobPath: string | null = null
  const result = store.db
    .prepare(
      `INSERT INTO exchanges (run_id, invocation_id, kind, from_agent, to_agent, status, summary,
                              payload, payload_bytes, blob_path, refs, schema_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      input.runId,
      input.invocationId ?? null,
      input.kind,
      input.fromAgent,
      input.toAgent,
      input.status ?? null,
      input.summary ?? null,
      content,
      payloadBytes,
      blobPath,
      input.refs && input.refs.length > 0 ? JSON.stringify(input.refs) : null,
      nowIso(),
    )
  return { id: Number(result.lastInsertRowid), payloadBytes }
}

export type ExchangeRow = {
  id: number
  kind: string
  fromAgent: string
  toAgent: string
  status: string | null
  summary: string | null
  payload: Record<string, unknown> | null
  payloadBytes: number
  blobPath: string | null
  createdAt: string
}

/** 读最新一条交换（handoff 的 DB 面）。 */
export function getLatestExchange(root: string, runId: string, kind: ExchangeInput["kind"]): ExchangeRow | null {
  const store = openStore(root)
  if (!store) return null
  const row = store.db
    .prepare(
      "SELECT id, kind, from_agent, to_agent, status, summary, payload, payload_bytes, blob_path, created_at FROM exchanges WHERE run_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(runId, kind)
  if (!row) return null
  const record = row as Record<string, unknown>
  let payload: Record<string, unknown> | null = null
  if (typeof record.payload === "string") {
    try {
      payload = JSON.parse(record.payload) as Record<string, unknown>
    } catch {
      payload = null
    }
  }
  return {
    id: Number(record.id),
    kind: String(record.kind),
    fromAgent: String(record.from_agent),
    toAgent: String(record.to_agent),
    status: record.status === null ? null : String(record.status),
    summary: record.summary === null ? null : String(record.summary),
    payload,
    payloadBytes: Number(record.payload_bytes ?? 0),
    blobPath: record.blob_path === null ? null : String(record.blob_path),
    createdAt: String(record.created_at),
  }
}

// ── artifacts ────────────────────────────────────────────────────────────

export type ArtifactInput = {
  runId?: string | null
  producer?: string | null
  kind: string
  name?: string | null
  /** 正文（inline/blob）；fs 产物只给 fsPath。 */
  content?: string | null
  fsPath?: string | null
  invocationId?: number | null
}

export type ArtifactRecord = {
  id: number
  kind: string
  name: string | null
  version: number
  parentId: number | null
  storage: "inline" | "blob" | "fs"
  contentHash: string
  bytes: number
  blobPath?: string | null
  createdAt: string
}

/**
 * 产物登记：版本自动递增、parent 接上一版（血缘链）。
 * - doc-version 按 (kind, name) 全局计版本（跨 run 的文档历史）；
 * - 其余按 (run_id, kind, name) 计版本。
 */
export function insertArtifact(root: string, input: ArtifactInput): ArtifactRecord | null {
  const store = openStore(root)
  if (!store) return null
  const now = nowIso()
  const globalVersion = input.kind === "doc-version"
  const prevRow = store.db
    .prepare(
      globalVersion
        ? "SELECT id, version FROM artifacts WHERE kind = ? AND name IS ? ORDER BY version DESC, id DESC LIMIT 1"
        : "SELECT id, version FROM artifacts WHERE run_id IS ? AND kind = ? AND name IS ? ORDER BY version DESC, id DESC LIMIT 1",
    )
    .get(...(globalVersion ? [input.kind, input.name ?? null] : [input.runId ?? null, input.kind, input.name ?? null]))
  const prev = prevRow as { id: number; version: number } | undefined
  const version = (prev?.version ?? 0) + 1

  // 单写 SQLite：产物内容一律内联在 artifacts.content，不再落 blobs/<hash> 外置文件。
  // 大 JSON（context-view/delivery-map/spec）直接以 TEXT 存储，避免「DB 主存 + 文件快照」
  // 的读放大与第二份事实源。
  let storage: "inline" | "blob" | "fs" = "inline"
  let content: string | null = null
  let blobPath: string | null = null
  let bytes = 0
  let hash = ""
  if (input.fsPath) {
    storage = "fs"
    hash = sha1(input.content ?? input.fsPath)
    bytes = 0
    try {
      bytes = fs.statSync(input.fsPath).size
    } catch {
      /* 文件尚不存在时按 0 登记而不阻断 */
    }
    if (input.content !== undefined && input.content !== null) hash = sha1(input.content)
  } else if (input.content !== undefined && input.content !== null) {
    bytes = Buffer.byteLength(input.content, "utf8")
    hash = sha1(input.content)
    content = input.content
  } else {
    hash = sha1("")
  }

  const result = store.db
    .prepare(
      `INSERT INTO artifacts (run_id, invocation_id, producer, kind, name, version, parent_id,
                              storage, content, blob_path, fs_path, content_hash, bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.runId ?? null,
      input.invocationId ?? null,
      input.producer ?? null,
      input.kind,
      input.name ?? null,
      version,
      prev?.id ?? null,
      storage,
      content,
      blobPath,
      input.fsPath ?? null,
      hash,
      bytes,
      now,
    )
  return {
    id: Number(result.lastInsertRowid),
    kind: input.kind,
    name: input.name ?? null,
    version,
    parentId: prev?.id ?? null,
    storage,
    contentHash: hash,
    bytes,
    blobPath,
    createdAt: now,
  }
}

export type ArtifactRow = ArtifactRecord & {
  runId: string | null
  producer: string | null
  content: string | null
  blobPath: string | null
  fsPath: string | null
}

function rowToArtifact(row: Record<string, unknown>): ArtifactRow {
  return {
    id: Number(row.id),
    runId: row.run_id === null ? null : String(row.run_id),
    producer: row.producer === null ? null : String(row.producer),
    kind: String(row.kind),
    name: row.name === null ? null : String(row.name),
    version: Number(row.version),
    parentId: row.parent_id === null ? null : Number(row.parent_id),
    storage: String(row.storage) as "inline" | "blob" | "fs",
    content: row.content === null ? null : String(row.content),
    blobPath: row.blob_path === null ? null : String(row.blob_path),
    fsPath: row.fs_path === null ? null : String(row.fs_path),
    contentHash: String(row.content_hash),
    bytes: Number(row.bytes),
    createdAt: String(row.created_at),
  }
}

/** 读某类产物（最新版）。name 传 undefined 表示不限名；传 null 精确匹配无名产物。 */
export function getLatestArtifact(
  root: string,
  runId: string,
  kind: string,
  name?: string | null,
): ArtifactRow | null {
  const store = openStore(root)
  if (!store) return null
  const nameFilter = name === undefined ? "" : " AND name IS ? "
  const params = name === undefined ? [runId, kind] : [runId, kind, name]
  const row = store.db
    .prepare(
      `SELECT * FROM artifacts WHERE run_id = ? AND kind = ? ${nameFilter} ORDER BY version DESC, id DESC LIMIT 1`,
    )
    .get(...params) as Record<string, unknown> | undefined
  return row ? rowToArtifact(row) : null
}

/** 读某类产物的全部版本（review 按轮回放用）。name 语义同 getLatestArtifact。 */
export function listArtifactVersions(root: string, runId: string, kind: string, name?: string | null): ArtifactRow[] {
  const store = openStore(root)
  if (!store) return []
  const nameFilter = name === undefined ? "" : " AND name IS ? "
  const params = name === undefined ? [runId, kind] : [runId, kind, name]
  const rows = store.db
    .prepare(`SELECT * FROM artifacts WHERE run_id = ? AND kind = ? ${nameFilter} ORDER BY version ASC, id ASC`)
    .all(...params) as Array<Record<string, unknown>>
  return rows.map(rowToArtifact)
}

/** blob / inline 内容统一取回。 */
export function readArtifactContent(root: string, artifact: ArtifactRow): string | null {
  if (artifact.storage === "inline") return artifact.content
  if (artifact.storage === "blob" && artifact.blobPath) {
    try {
      return fs.readFileSync(artifact.blobPath, "utf8")
    } catch {
      return null
    }
  }
  if (artifact.storage === "fs" && artifact.fsPath) {
    try {
      return fs.readFileSync(artifact.fsPath, "utf8")
    } catch {
      return null
    }
  }
  return null
}

/** 按主键读产物（req-artifact 深链用）。 */
export function getArtifactById(root: string, id: number): ArtifactRow | null {
  const store = openStore(root)
  if (!store) return null
  const row = store.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Record<string, unknown> | undefined
  return row ? rowToArtifact(row) : null
}

/**
 * 跨 run 找某类产物的最新版（handoff 发现用：不依赖文件路径）。
 * name 传 undefined 表示不限名；传 null 精确匹配无名产物。
 */
export function findLatestArtifact(root: string, kind: string, name?: string | null, kit?: string): ArtifactRow | null {
  const store = openStore(root)
  if (!store) return null
  const nameFilter = name === undefined ? "" : " AND a.name IS ? "
  const params: Array<string | null> = name === undefined ? [kind] : [kind, name]
  let sql = `SELECT a.* FROM artifacts a`
  if (kit) {
    sql += ` JOIN runs r ON r.run_id = a.run_id AND r.kit = ?`
    params.unshift(kit)
  }
  sql += ` WHERE a.kind = ? ${nameFilter} ORDER BY a.created_at DESC, a.id DESC LIMIT 1`
  const row = store.db.prepare(sql).get(...params) as Record<string, unknown> | undefined
  return row ? rowToArtifact(row) : null
}

/** 读最新版产物文本；不存在返回 null。 */
export function readLatestArtifactText(
  root: string,
  runId: string,
  kind: string,
  name?: string | null,
): { artifact: ArtifactRow; text: string } | null {
  const artifact = getLatestArtifact(root, runId, kind, name)
  if (!artifact) return null
  const text = readArtifactContent(root, artifact)
  return text === null ? null : { artifact, text }
}

// ── usage_messages ───────────────────────────────────────────────────────

export type UsageMessageRecord = {
  runId: string
  sessionId: string
  messageId: string
  agent?: string | null
  modelId?: string | null
  providerId?: string | null
  inRunWindow?: boolean
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number }; total: number }
  cost: number
  finish?: string | null
  createdAt?: string | null
  completedAt?: string | null
}

/** assistant 消息级 token 账本（UPSERT 幂等：同一消息只占一行，重采集刷新）。 */
export function upsertUsageMessages(root: string, kit: string, messages: UsageMessageRecord[]): number {
  if (messages.length === 0) return 0
  const store = openStore(root)
  if (!store) return 0
  const collectedAt = nowIso()
  const stmt = store.db.prepare(
    `INSERT INTO usage_messages (run_id, kit, session_id, message_id, agent, model_id, provider_id,
                                 in_run_window, input_tokens, output_tokens, reasoning_tokens,
                                 cache_read_tokens, cache_write_tokens, total_tokens, cost,
                                 finish, created_at, completed_at, collected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, message_id) DO UPDATE SET
       run_id = COALESCE(excluded.run_id, run_id),
       agent = COALESCE(excluded.agent, agent),
       model_id = COALESCE(excluded.model_id, model_id),
       provider_id = COALESCE(excluded.provider_id, provider_id),
       in_run_window = excluded.in_run_window,
       input_tokens = excluded.input_tokens,
       output_tokens = excluded.output_tokens,
       reasoning_tokens = excluded.reasoning_tokens,
       cache_read_tokens = excluded.cache_read_tokens,
       cache_write_tokens = excluded.cache_write_tokens,
       total_tokens = excluded.total_tokens,
       cost = excluded.cost,
       finish = COALESCE(excluded.finish, finish),
       created_at = COALESCE(excluded.created_at, created_at),
       completed_at = COALESCE(excluded.completed_at, completed_at),
       collected_at = excluded.collected_at`,
  )
  let written = 0
  for (const message of messages) {
    const result = stmt.run(
      message.runId,
      kit,
      message.sessionId,
      message.messageId,
      message.agent ?? null,
      message.modelId ?? null,
      message.providerId ?? null,
      message.inRunWindow === false ? 0 : 1,
      message.tokens.input,
      message.tokens.output,
      message.tokens.reasoning,
      message.tokens.cache.read,
      message.tokens.cache.write,
      message.tokens.total,
      message.cost,
      message.finish ?? null,
      message.createdAt ?? null,
      message.completedAt ?? null,
      collectedAt,
    )
    written += Number(result.changes)
  }
  return written
}

export type UsageAgentRow = {
  agent: string | null
  messages: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  cost: number
}

/** run × agent 的 token/成本汇总（分析视图直查）。 */
export function usageByAgent(root: string, runId: string): UsageAgentRow[] {
  const store = openStore(root)
  if (!store) return []
  const rows = store.db
    .prepare(
      "SELECT agent, messages, input, output, reasoning, cache_read, cache_write, total, cost FROM v_usage_by_agent WHERE run_id = ? ORDER BY cost DESC",
    )
    .all(runId)
  return (rows as Record<string, unknown>[]).map((row) => ({
    agent: row.agent === null ? null : String(row.agent),
    messages: Number(row.messages),
    input: Number(row.input),
    output: Number(row.output),
    reasoning: Number(row.reasoning),
    cacheRead: Number(row.cache_read),
    cacheWrite: Number(row.cache_write),
    total: Number(row.total),
    cost: Number(row.cost),
  }))
}

// ── deliverables ─────────────────────────────────────────────────────────

export type DeliverableInput = {
  runId: string
  kit: string
  fsPath: string
  kind: string
  title?: string | null
  dirName?: string | null
  finalizedByInvocation?: number | null
}

export type DeliverableRecord = {
  id: number
  runId: string
  fsPath: string
  contentHash: string
  bytes: number
  status: "final" | "superseded" | "withdrawn"
  usageTokens: number | null
  usageCost: number | null
  reviewVerdict: string | null
  createdAt: string
}

/** 交付登记：读文件打 hash + 冻结过程汇总快照；同路径被新 run 交付时旧行置 superseded。 */
export function registerDeliverable(root: string, input: DeliverableInput): DeliverableRecord | null {
  const store = openStore(root)
  if (!store) return null
  let hash = ""
  let bytes = 0
  try {
    const content = fs.readFileSync(input.fsPath)
    hash = crypto.createHash("sha1").update(content).digest("hex")
    bytes = content.byteLength
  } catch (error) {
    throw new Error(`交付文件不可读，无法登记：${input.fsPath}（${error instanceof Error ? error.message : String(error)}）`)
  }

  // 同路径旧 final 行（其他 run 交付的）置 superseded
  store.db.prepare("UPDATE deliverables SET status = 'superseded', updated_at = ? WHERE fs_path = ? AND status = 'final' AND run_id <> ?").run(nowIso(), input.fsPath, input.runId)

  const usage = store.db
    .prepare(
      "SELECT SUM(total_tokens) AS tokens, SUM(cost) AS cost FROM usage_messages WHERE run_id = ? AND in_run_window = 1",
    )
    .get(input.runId) as { tokens: number | null; cost: number | null } | undefined
  const toolCount = store.db.prepare("SELECT COUNT(*) AS c FROM tool_calls WHERE run_id = ?").get(input.runId) as { c: number } | undefined
  const reviewRow = getLatestArtifact(root, input.runId, "review", "review.json")
  let reviewVerdict: string | null = null
  if (reviewRow) {
    const content = readArtifactContent(root, reviewRow)
    if (content) {
      try {
        const parsed = JSON.parse(content) as { pass?: boolean }
        reviewVerdict = parsed.pass === undefined ? null : parsed.pass ? "pass" : "fail"
      } catch {
        reviewVerdict = null
      }
    }
  }

  const now = nowIso()
  const result = store.db
    .prepare(
      `INSERT INTO deliverables (run_id, kit, fs_path, kind, title, dir_name, content_hash, bytes, status,
                                 finalized_by_invocation, tool_calls_count, usage_tokens, usage_cost,
                                 review_verdict, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'final', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, fs_path) DO UPDATE SET
         kind = excluded.kind,
         title = excluded.title,
         dir_name = excluded.dir_name,
         content_hash = excluded.content_hash,
         bytes = excluded.bytes,
         status = 'final',
         finalized_by_invocation = excluded.finalized_by_invocation,
         tool_calls_count = excluded.tool_calls_count,
         usage_tokens = excluded.usage_tokens,
         usage_cost = excluded.usage_cost,
         review_verdict = excluded.review_verdict,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.runId,
      input.kit,
      input.fsPath,
      input.kind,
      input.title ?? null,
      input.dirName ?? null,
      hash,
      bytes,
      input.finalizedByInvocation ?? null,
      toolCount?.c ?? null,
      usage?.tokens ?? null,
      usage?.cost ?? null,
      reviewVerdict,
      now,
      now,
    )
  insertRunEvent(root, {
    runId: input.runId,
    kit: input.kit,
    type: "deliverable.registered",
    actor: input.kit,
    detail: { fsPath: input.fsPath, kind: input.kind, contentHash: hash },
  })
  return {
    id: Number(result.lastInsertRowid),
    runId: input.runId,
    fsPath: input.fsPath,
    contentHash: hash,
    bytes,
    status: "final",
    usageTokens: usage?.tokens ?? null,
    usageCost: usage?.cost ?? null,
    reviewVerdict,
    createdAt: now,
  }
}

export function getDeliverable(root: string, fsPath: string): DeliverableRecord | null {
  const store = openStore(root)
  if (!store) return null
  const row = store.db
    .prepare("SELECT * FROM deliverables WHERE fs_path = ? AND status = 'final' ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(fsPath)
  if (!row) return null
  const record = row as Record<string, unknown>
  return {
    id: Number(record.id),
    runId: String(record.run_id),
    fsPath: String(record.fs_path),
    contentHash: String(record.content_hash),
    bytes: Number(record.bytes),
    status: String(record.status) as "final" | "superseded" | "withdrawn",
    usageTokens: record.usage_tokens === null ? null : Number(record.usage_tokens),
    usageCost: record.usage_cost === null ? null : Number(record.usage_cost),
    reviewVerdict: record.review_verdict === null ? null : String(record.review_verdict),
    createdAt: String(record.created_at),
  }
}

/** 交付新鲜度：当前文件与交付登记是否一致。 */
export function verifyDeliverable(root: string, fsPath: string): "matched" | "mutated" | "missing" | "unregistered" {
  const registered = getDeliverable(root, fsPath)
  if (!registered) return "unregistered"
  let current: Buffer
  try {
    current = fs.readFileSync(fsPath)
  } catch {
    return "missing"
  }
  const hash = crypto.createHash("sha1").update(current).digest("hex")
  return hash === registered.contentHash ? "matched" : "mutated"
}

/** 重命名/移动同步（宿主 FileRenameService 钩子）。 */
export function renameDeliverable(root: string, oldPath: string, newPath: string): boolean {
  const store = openStore(root)
  if (!store) return false
  const now = nowIso()
  let changed = 0
  const deliverable = store.db.prepare("UPDATE deliverables SET fs_path = ?, updated_at = ? WHERE fs_path = ?").run(newPath, now, oldPath)
  changed += Number(deliverable.changes)
  store.db.prepare("UPDATE run_states SET doc_path = ?, updated_at = ? WHERE doc_path = ?").run(newPath, now, oldPath)
  store.db.prepare("UPDATE artifacts SET fs_path = ? WHERE fs_path = ?").run(newPath, oldPath)
  store.db.prepare("UPDATE artifacts SET name = ? WHERE name = ? AND kind IN ('delivery-map','doc-version','doc')").run(newPath, oldPath)
  insertRunEvent(root, { type: "deliverable.renamed", kit: null, detail: { oldPath, newPath, deliverables: changed } })
  return changed > 0
}

// ── 查询辅助（诊断与只读读面） ────────────────────────────────────

/** 某类产物的版本数（index 面板显示用）。 */
export function countArtifactVersions(root: string, runId: string, kind: string): number {
  const store = openStore(root)
  if (!store) return 0
  const row = store.db.prepare("SELECT COUNT(*) AS c FROM artifacts WHERE run_id = ? AND kind = ?").get(runId, kind) as
    | { c: number }
    | undefined
  return row?.c ?? 0
}
