/**
 * 子 agent 派发上下文库（dispatch ledger）——外部 SQLite 存储。
 *
 * 背景：子 agent 每次派发都使用独立会话（sessionId 带 runToken/序号），状态机与
 * transcript 都不跨次复用。父 agent 按 A1 → B1 → A1 的顺序派发时，第二次调用的 A1
 * 只能拿到父 agent 当时的 facts 与新指令，看不到 A1 自己上一轮的结论，也看不到
 * 兄弟 agent（B1）的结论，只能盲目重做。本模块把每次派发的指令与结论按父会话
 * 落入 SQLite；派发前自动读出同父会话下全部子 agent 的历史执行记录，
 * 由各 agent 类的上下文管理器（context-manager）做业务取舍后注入子 agent 上下文。
 *
 * 与 state-guard 的关系：子 agent 状态文件仍按「父会话:子agent:runToken:序号」隔离，
 * 阶段状态不复用（新一轮不能继承上次的 done）；跨 run 复用的是**结论**，由本模块承担。
 *
 * 存储：<dataforgeHome>/code-agents/subagent-context.db（node:sqlite，WAL，单库多会话）：
 * - 表 subagent_runs 按 (parent_session_id, parent_agent_id, seq) 唯一；
 *   parentAgentId 用于过滤——同一会话先后使用不同父 agent 时互不串味；
 * - 单条截断：结论 4000 字符、指令 500 字符；每会话每父 agent 最多 20 条
 *   （超出丢最旧）；注入总预算 24000 字符（预算内从最新往回收集，最新必留）；
 * - 失败隔离（与 runstore 同精神）：DB 打不开/读写失败只降级（进程内告警一次），
 *   record 静默跳过、load 返回空，绝不阻断派发流程。
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { insertSubagentRun, listSubagentRuns, clearSubagentRuns } from "./agentkit-store"
import { sanitizeForLlm } from "./backend"

/** 一次子 agent 派发的完整记录。 */
export interface SubagentRunRecord {
  /** 父会话内递增序号（从 1 开始），用于时间线排序与展示。 */
  seq: number
  /** 发起派发的父 agent ID；加载时按它过滤，避免同会话不同父 agent 互相污染。 */
  parentAgentId: string
  /** 被派发的子 agent ID。 */
  agentId: string
  /** 父 agent 下发的任务说明（已截断）。 */
  instruction?: unknown
  /** 子 agent 结束状态。 */
  status: "completed" | "blocked" | "failed"
  /** finalize 结论（completed）或错误信息（blocked/failed），已截断。 */
  output?: unknown
  /** 记录时间（ISO）。 */
  at: string
}

const MAX_RECORDS = 20
const MAX_OUTPUT_CHARS = 4_000
const MAX_INSTRUCTION_CHARS = 500
const CONTEXT_BUDGET_CHARS = 24_000
const SCHEMA_VERSION = 1

/** 与 context-recorder 的 dataforgeHome 语义一致：显式 env 优先，缺省 ~/.dataforge。 */
function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

/** 上下文库文件路径（导出供运维/测试直接检查）。 */
export function subagentContextDbFile(): string {
  return path.join(dataforgeHome(), "code-agents", "subagent-context.db")
}

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subagent_runs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_session_id TEXT NOT NULL,
  parent_agent_id   TEXT NOT NULL,
  agent_id          TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  instruction       TEXT,
  status            TEXT NOT NULL
                    CHECK (status IN ('completed','blocked','failed')),
  output            TEXT,
  at                TEXT NOT NULL,
  UNIQUE (parent_session_id, parent_agent_id, seq)
);
CREATE INDEX IF NOT EXISTS ix_subagent_runs_session
  ON subagent_runs(parent_session_id, parent_agent_id, seq);
`

type Store = { db: DatabaseSync; file: string }

/** undefined = 尚未尝试打开；null = 打开失败（降级）；否则为已缓存连接。 */
const stores = new Map<string, Store | null>()
let warnCount = 0

function warnOnce(message: string): void {
  if (warnCount >= 5) return
  warnCount += 1
  console.warn(`[agentkit] subagent-context：${message}`)
}

function openStore(): Store | null {
  const file = subagentContextDbFile()
  const cached = stores.get(file)
  if (cached !== undefined) return cached
  let result: Store | null = null
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;")
    db.exec(DDL)
    db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      String(SCHEMA_VERSION),
    )
    result = { db, file }
  } catch (error) {
    warnOnce(`SQLite 打不开，上下文注入降级为无历史：${error instanceof Error ? error.message : String(error)}`)
  }
  stores.set(file, result)
  return result
}

/** 超长值截断为字符串；小值保留原类型（对象仍是对象，便于下游 JSON 渲染）。 */
function clipValue(value: unknown, max: number): unknown {
  if (value === undefined || value === null) return value
  const text = typeof value === "string" ? value : JSON.stringify(value)
  if (typeof text !== "string") return value
  if (text.length <= max) return value
  return `${text.slice(0, max)}…[truncated]`
}

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null
  try {
    return JSON.stringify(value) ?? null
  } catch {
    return null
  }
}

function fromJson(raw: unknown): unknown {
  if (raw === null || raw === undefined) return undefined
  if (typeof raw !== "string") return raw
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/**
 * 派发结束后记录一条结论。成功与失败都记——失败原因对同一子 agent 的重试
 * 同样是关键上下文。同步写入（DatabaseSync），派发在 runner 循环里顺序执行；
 * WAL + busy_timeout 兜底多进程（宿主/测试）并发。DB 故障静默降级不阻断派发。
 */
export function recordSubagentRun(
  parentSessionId: string,
  input: {
    parentAgentId: string
    agentId: string
    instruction?: unknown
    status: SubagentRunRecord["status"]
    output?: unknown
  },
): void {
  const clippedInstruction = clipValue(sanitizeForLlm(input.instruction), MAX_INSTRUCTION_CHARS)
  const clippedOutput = clipValue(sanitizeForLlm(input.output), MAX_OUTPUT_CHARS)
  if (insertSubagentRun(parentSessionId, input.parentAgentId, {
    agentId: input.agentId,
    instruction: clippedInstruction,
    status: input.status,
    output: clippedOutput,
  })) return
  const store = openStore()
  if (!store) return
  try {
    const next = store.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM subagent_runs WHERE parent_session_id = ? AND parent_agent_id = ?",
      )
      .get(parentSessionId, input.parentAgentId) as { next: number }
    const seq = Number(next?.next ?? 1)
    store.db
      .prepare(
        `INSERT INTO subagent_runs (parent_session_id, parent_agent_id, agent_id, seq, instruction, status, output, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parentSessionId,
        input.parentAgentId,
        input.agentId,
        seq,
        toJson(clipValue(input.instruction, MAX_INSTRUCTION_CHARS)),
        input.status,
        toJson(clipValue(input.output, MAX_OUTPUT_CHARS)),
        new Date().toISOString(),
      )
    // 每个 (会话, 父 agent) 只保留最近 MAX_RECORDS 条：seq 单调递增，超出阈值直接删。
    store.db
      .prepare(
        `DELETE FROM subagent_runs
         WHERE parent_session_id = ? AND parent_agent_id = ?
           AND seq <= (SELECT COALESCE(MAX(seq), 0) - ? FROM subagent_runs
                       WHERE parent_session_id = ? AND parent_agent_id = ?)`,
      )
      .run(parentSessionId, input.parentAgentId, MAX_RECORDS, parentSessionId, input.parentAgentId)
  } catch (error) {
    warnOnce(`写入失败（不影响派发流程）：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 派发前取同父会话、同父 agent 下全部子 agent 的历史结论（时间线正序）。
 * 包含目标子 agent 自己的历史与兄弟 agent（如 A1/B1 场景里的 B1）的结论；
 * 体积超预算时从最旧开始丢弃，最新一条始终保留。DB 故障返回空（无历史）。
 */
export function loadSubagentHistory(parentSessionId: string, parentAgentId: string): SubagentRunRecord[] {
  const primary = listSubagentRuns(parentSessionId, parentAgentId)
  if (primary !== null) {
    return applyHistoryBudget(primary.map((row) => ({ ...row, parentAgentId })))
  }
  const store = openStore()
  if (!store) return []
  try {
    const rows = store.db
      .prepare(
        `SELECT seq, agent_id, instruction, status, output, at
         FROM subagent_runs
         WHERE parent_session_id = ? AND parent_agent_id = ?
         ORDER BY seq ASC`,
      )
      .all(parentSessionId, parentAgentId) as Array<Record<string, unknown>>
    const records: SubagentRunRecord[] = []
    for (const row of rows) {
      const status = row.status
      if (status !== "completed" && status !== "blocked" && status !== "failed") continue
      records.push({
        seq: Number(row.seq),
        parentAgentId,
        agentId: String(row.agent_id ?? ""),
        instruction: fromJson(row.instruction),
        status,
        output: fromJson(row.output),
        at: String(row.at ?? ""),
      })
    }
    return applyHistoryBudget(records)
  } catch (error) {
    warnOnce(`读取失败（按无历史处理）：${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

function applyHistoryBudget(records: SubagentRunRecord[]): SubagentRunRecord[] {
  const kept: SubagentRunRecord[] = []
  let budget = CONTEXT_BUDGET_CHARS
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    const cost = JSON.stringify(record)?.length ?? 0
    // 最新一条无论如何保留；其余按预算从新到旧收集。
    if (kept.length > 0 && cost > budget) break
    kept.push(record)
    budget -= cost
  }
  return kept.reverse()
}

function inline(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? "null"
  } catch {
    return String(value)
  }
}

/** 渲染为提示词章节：每条结论一行头部 + 指令 + 结论体。 */
export function renderSubagentHistory(records: readonly SubagentRunRecord[]): string {
  return records
    .map((record) => {
      const lines = [`- [${record.seq}] agent=${record.agentId} 状态=${record.status} 时间=${record.at}`]
      if (record.instruction !== undefined && record.instruction !== null) {
        lines.push(`  指令: ${inline(record.instruction)}`)
      }
      if (record.output !== undefined && record.output !== null) {
        lines.push(`  结论: ${inline(record.output)}`)
      }
      return lines.join("\n")
    })
    .join("\n")
}

/** 会话删除：清理旧 SQLite 台账中的主会话与直接/嵌套子会话记录。 */
export function deleteLegacySubagentSession(sessionId: string): void {
  const store = openStore()
  if (!store) return
  try {
    const nested = "substr(parent_session_id, 1, length(?) + 1) = ? || ':'"
    store.db
      .prepare(`DELETE FROM subagent_runs WHERE parent_session_id = ? OR ${nested}`)
      .run(sessionId, sessionId, sessionId)
  } catch (error) {
    warnOnce(`删除旧子 agent 台账失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 测试隔离：清空指定父会话的全部台账行。 */
export function resetSubagentContextForTest(parentSessionId: string): void {
  clearSubagentRuns(parentSessionId)
  const store = openStore()
  if (!store) return
  try {
    store.db.prepare("DELETE FROM subagent_runs WHERE parent_session_id = ?").run(parentSessionId)
  } catch (error) {
    warnOnce(`清理失败：${error instanceof Error ? error.message : String(error)}`)
  }
}
