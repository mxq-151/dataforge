/**
 * ResumeBrief：跨 session 唯一恢复载体（不是聊天记录）。
 *
 * 正常写 procs.db.session_briefs；DB 不可用时回退
 * ~/.dataforge/code-agents/briefs/<sessionId>.<agentId>.json。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { procsRoot, procsRootFor, projectCode } from "./lib/procs"
import type { RunIdentity } from "./run-identity"
import type { ReviewBudget } from "./review-budget"

export interface BriefIssue {
  code: string
  gate?: string
  ownerStage?: string
  chapter?: number
  requirementIds?: string[]
  artifactHashes?: Record<string, string>
  repairAction?: string
  message: string
  status?: "open" | "resolved" | "stale" | "obsolete"
  severity?: string
}

export interface BriefArtifact {
  kind: string
  path: string
  hash: string
  valid?: boolean
  status?: string
  ownerStage?: string
}

export interface SessionBrief {
  briefId: string
  schemaVersion: 1
  source: {
    sessionId: string
    runId?: string
    parentSessionId?: string
    agentId: string
    createdAt: string
    updatedAt?: string
    trigger: string
  }
  identity: {
    hostKey: string
    tenantId: string
    userKey: string | null
    projectCode: string
    projectRoot: string
    directory: string
  }
  objectiveKey?: string
  runStatus: string
  scope: Record<string, unknown>
  intent?: string
  objective?: string
  phase: string
  facts: Record<string, unknown>
  reviewBudgets: Record<string, ReviewBudget>
  artifacts: BriefArtifact[]
  openIssues: BriefIssue[]
  decisions: string[]
  rejected: Array<{ option: string; reason?: string } | string>
  nextActions: string[]
  stale: boolean
  staleReasons: string[]
  omitted: Record<string, { omittedCount: number; omittedChars: number; reason: string | null; externalRef: string | null }>
  taskType?: string
  engine?: string
  domain?: string
}

export interface BriefQuery {
  identity: RunIdentity
  directory?: string | null
  updatedAfter?: string | null
  agentIds?: string[]
  sessionId?: string
  briefId?: string
  objectiveKey?: string
  limit?: number
}

const MAX_BRIEF_CHARS = 8_000
const KEEP_PER_SESSION = 10
const stores = new Map<string, DatabaseSync | null>()

function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

export function briefFallbackDir(): string {
  return path.join(dataforgeHome(), "code-agents", "briefs")
}

function safe(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, "_")
}

function fallbackFile(sessionId: string, agentId: string): string {
  return path.join(briefFallbackDir(), `${safe(sessionId)}.${safe(agentId)}.json`)
}

function openDb(projectRoot: string, hostKey?: string, explicitProjectCode?: string): DatabaseSync | null {
  let dir: string
  try {
    // DSH 不写 process.env；必须按本轮 identity.hostKey/projectCode 选库，
    // 否则不同 host 或显式项目编码会落到错误目录。SQL 仍做完整身份过滤。
    dir = hostKey
      ? procsRootFor(hostKey, explicitProjectCode || projectCode(projectRoot, hostKey))
      : procsRoot(projectRoot)
  } catch {
    return null
  }
  if (stores.has(dir)) return stores.get(dir) ?? null
  try {
    fs.mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(path.join(dir, "procs.db"))
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;")
    db.exec(DDL)
    stores.set(dir, db)
    return db
  } catch {
    stores.set(dir, null)
    return null
  }
}

const DDL = `
CREATE TABLE IF NOT EXISTS session_briefs (
  brief_id           TEXT PRIMARY KEY,
  schema_version     INTEGER NOT NULL DEFAULT 1,
  session_id         TEXT NOT NULL,
  run_id             TEXT,
  parent_session_id  TEXT,
  host_key           TEXT NOT NULL,
  tenant_id          TEXT NOT NULL,
  user_key           TEXT NOT NULL,
  project_code       TEXT NOT NULL,
  project_root       TEXT NOT NULL,
  directory          TEXT NOT NULL,
  agent_id           TEXT NOT NULL,
  intent             TEXT,
  objective          TEXT,
  objective_key      TEXT,
  phase              TEXT,
  run_status         TEXT,
  source_trigger     TEXT,
  domain             TEXT,
  task_type          TEXT,
  engine             TEXT,
  scope_json         TEXT,
  facts_json         TEXT,
  review_budgets_json TEXT,
  artifacts_json     TEXT,
  open_issues_json   TEXT,
  decisions_json     TEXT,
  rejected_json      TEXT,
  next_actions_json  TEXT,
  stale              INTEGER NOT NULL DEFAULT 0,
  stale_reasons_json TEXT,
  omitted_json       TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_brief_identity_scope
  ON session_briefs(host_key, tenant_id, user_key, project_code, project_root, directory, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_brief_session ON session_briefs(session_id, updated_at DESC);
`

function clipList<T>(items: T[], max: number): { kept: T[]; omitted: number; chars: number } {
  if (items.length <= max) return { kept: items, omitted: 0, chars: 0 }
  const removed = items.slice(max)
  return { kept: items.slice(0, max), omitted: removed.length, chars: JSON.stringify(removed).length }
}

/** 按设计顺序裁剪；硬依赖（身份/预算/phase/hash/issue 归属）不删。 */
export function compactBrief(brief: SessionBrief): SessionBrief {
  let next: SessionBrief = {
    ...brief,
    decisions: [...brief.decisions],
    rejected: [...brief.rejected],
    nextActions: [...brief.nextActions],
    artifacts: [...brief.artifacts],
    openIssues: [...brief.openIssues],
    omitted: { ...brief.omitted },
  }
  const note = (field: string, omittedCount: number, omittedChars: number, reason: string) => {
    if (omittedCount <= 0) return
    next.omitted[field] = { omittedCount, omittedChars, reason, externalRef: null }
  }
  // 1. 已解决/重复描述性内容。
  const activeIssues = next.openIssues.filter((issue) => issue.status !== "resolved" && issue.status !== "stale" && issue.status !== "obsolete")
  if (activeIssues.length !== next.openIssues.length) {
    note("openIssues", next.openIssues.length - activeIssues.length, 0, "resolved/stale/obsolete removed")
    next.openIssues = activeIssues
  }
  if (JSON.stringify(next).length <= MAX_BRIEF_CHARS) return next

  const decisions = clipList(next.decisions, 8)
  note("decisions", decisions.omitted, decisions.chars, "old decisions summarized")
  next.decisions = decisions.kept
  const rejected = clipList(next.rejected, 6)
  note("rejected", rejected.omitted, rejected.chars, "old rejected options removed")
  next.rejected = rejected.kept
  const actions = clipList(next.nextActions, 6)
  note("nextActions", actions.omitted, actions.chars, "duplicate next actions removed")
  next.nextActions = actions.kept
  if (JSON.stringify(next).length <= MAX_BRIEF_CHARS) return next

  const artifacts = next.artifacts.map((artifact) => ({
    kind: artifact.kind,
    path: artifact.path,
    hash: artifact.hash,
    ...(artifact.valid !== undefined ? { valid: artifact.valid } : {}),
    ...(artifact.ownerStage ? { ownerStage: artifact.ownerStage } : {}),
  }))
  const artifactClip = clipList(artifacts, 20)
  note("artifacts", artifactClip.omitted, artifactClip.chars, "unrelated artifact metadata trimmed")
  next.artifacts = artifactClip.kept
  if (JSON.stringify(next).length <= MAX_BRIEF_CHARS) return next

  // 未解决 issues 超限时保留前 N 个阻断项，并把完整列表外化到 facts.externalIssuesRef。
  const issuesClip = clipList(next.openIssues, 12)
  note("openIssues", issuesClip.omitted, issuesClip.chars, "unresolved issues externalized")
  next.openIssues = issuesClip.kept
  if (issuesClip.omitted > 0) {
    const externalRef = `brief-issues:${next.briefId}`
    next.omitted.openIssues.externalRef = externalRef
    next.facts = { ...next.facts, externalIssuesRef: externalRef, openIssueCount: next.openIssues.length + issuesClip.omitted }
  }
  // 关键硬字段永不删除；先压缩 facts 描述，再裁剪长 issue/scope/objective。
  if (JSON.stringify(next).length > MAX_BRIEF_CHARS) {
    const facts = { ...next.facts }
    for (const key of Object.keys(facts)) {
      if (HARD_FACT_KEYS.has(key)) continue
      const text = JSON.stringify(facts[key])
      if (text && text.length > 1_000) facts[key] = `${text.slice(0, 1_000)}…[brief-truncated]`
    }
    next.facts = facts
  }
  return enforceBriefLimit(next)
}

const HARD_FACT_KEYS = new Set([
  "artifactPath", "docPath", "docHash", "planHash", "scopeHash", "modelHash", "modelContentHash",
  "externalIssuesRef", "openIssueCount", "reviewPlan", "reviewReceipts", "requirementIds",
  "recoveredFromSession", "objectiveKey", "pendingIntent",
])

function clipLongText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…[brief-truncated]`
}

/**
 * 序列化体积是最终事实：逐级缩短长文本/数组，直到 <=8000。
 * 身份、phase、预算、hash 与 issue 的 code/ownerStage/artifactHashes 保留；
 * 被截断内容在 omitted 中显式标记，不能静默丢失。
 */
function enforceBriefLimit(brief: SessionBrief): SessionBrief {
  let next = brief
  const size = (): number => JSON.stringify(next).length
  if (size() <= MAX_BRIEF_CHARS) return next
  next = {
    ...next,
    objective: next.objective ? clipLongText(next.objective, 500) : next.objective,
    staleReasons: next.staleReasons.map((reason) => clipLongText(reason, 300)),
    scope: Object.fromEntries(Object.entries(next.scope).map(([key, value]) => [
      key,
      typeof value === "string" ? clipLongText(value, 500) : value,
    ])),
    omitted: {
      ...next.omitted,
      briefBytes: { omittedCount: 1, omittedChars: Math.max(0, size() - MAX_BRIEF_CHARS), reason: "hard-8KB-enforced", externalRef: null },
    },
  }
  for (const limit of [300, 160, 80]) {
    if (size() <= MAX_BRIEF_CHARS) return next
    next = {
      ...next,
      decisions: next.decisions.map((item) => clipLongText(item, limit)),
      nextActions: next.nextActions.map((item) => clipLongText(item, limit)),
      openIssues: next.openIssues.map((issue) => ({
        ...issue,
        message: clipLongText(issue.message, limit),
        ...(issue.repairAction ? { repairAction: clipLongText(issue.repairAction, limit) } : {}),
      })),
      facts: Object.fromEntries(Object.entries(next.facts).map(([key, value]) => {
        if (HARD_FACT_KEYS.has(key)) return [key, value]
        if (typeof value === "string") return [key, clipLongText(value, limit)]
        const text = JSON.stringify(value)
        return [key, text.length > limit * 2 ? `${text.slice(0, limit * 2)}…[brief-truncated]` : value]
      })),
    }
  }
  // 极端情况下（大量硬字段/预算/候选）仍必须满足上限：只压缩非必要集合与 omitted 元数据。
  if (size() > MAX_BRIEF_CHARS) {
    next = {
      ...next,
      decisions: [],
      rejected: [],
      nextActions: [],
      staleReasons: next.staleReasons.slice(0, 4),
      artifacts: next.artifacts.slice(0, 20),
      openIssues: next.openIssues.slice(0, 4).map((issue) => ({ ...issue, message: clipLongText(issue.message, 80) })),
      scope: { docPath: next.scope.docPath, domain: next.scope.domain },
    }
  }
  if (size() > MAX_BRIEF_CHARS) {
    const budgets = Object.fromEntries(Object.entries(next.reviewBudgets).slice(0, 4))
    next = {
      ...next,
      reviewBudgets: budgets,
      omitted: { briefBytes: next.omitted.briefBytes },
      facts: Object.fromEntries(Object.entries(next.facts).filter(([key]) => HARD_FACT_KEYS.has(key)).map(([key, value]) => {
        if (key === "reviewReceipts" && Array.isArray(value)) {
          return [key, value.slice(0, 8).map((receipt) => {
            if (!receipt || typeof receipt !== "object") return receipt
            const item = receipt as Record<string, unknown>
            return {
              check: item.check, generation: item.generation, scopeHash: item.scopeHash,
              status: item.status, verdict: item.verdict, checkedHashes: item.checkedHashes,
              completedAt: item.completedAt, issues: [],
            }
          })]
        }
        if (key === "reviewPlan" && value && typeof value === "object") {
          const plan = value as Record<string, unknown>
          return [key, {
            reviewGeneration: plan.reviewGeneration, scopeHash: plan.scopeHash,
            requiredChecks: plan.requiredChecks, planReportRequired: plan.planReportRequired,
            noWorkBasis: plan.noWorkBasis, requiredFiles: plan.requiredFiles,
          }]
        }
        return [key, value]
      })),
    }
  }
  return next
}

function rowToBrief(row: Record<string, unknown>): SessionBrief {
  const parse = <T>(raw: unknown, fallback: T): T => {
    if (typeof raw !== "string" || !raw) return fallback
    try {
      return JSON.parse(raw) as T
    } catch {
      return fallback
    }
  }
  const identity = {
    hostKey: String(row.host_key),
    tenantId: String(row.tenant_id),
    userKey: row.user_key ? String(row.user_key) : null,
    projectCode: String(row.project_code),
    projectRoot: String(row.project_root),
    directory: String(row.directory ?? ""),
  }
  return {
    briefId: String(row.brief_id),
    schemaVersion: 1,
    source: {
      sessionId: String(row.session_id),
      runId: row.run_id ? String(row.run_id) : undefined,
      parentSessionId: row.parent_session_id ? String(row.parent_session_id) : undefined,
      agentId: String(row.agent_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      trigger: String(row.source_trigger ?? "checkpoint"),
    },
    identity,
    objectiveKey: row.objective_key ? String(row.objective_key) : undefined,
    runStatus: String(row.run_status ?? "running"),
    scope: parse(row.scope_json, {}),
    intent: row.intent ? String(row.intent) : undefined,
    objective: row.objective ? String(row.objective) : undefined,
    phase: String(row.phase ?? ""),
    facts: parse(row.facts_json, {}),
    reviewBudgets: parse(row.review_budgets_json, {}),
    artifacts: parse(row.artifacts_json, []),
    openIssues: parse(row.open_issues_json, []),
    decisions: parse(row.decisions_json, []),
    rejected: parse(row.rejected_json, []),
    nextActions: parse(row.next_actions_json, []),
    stale: Number(row.stale) === 1,
    staleReasons: parse(row.stale_reasons_json, []),
    omitted: parse(row.omitted_json, {}),
    domain: row.domain ? String(row.domain) : undefined,
    taskType: row.task_type ? String(row.task_type) : undefined,
    engine: row.engine ? String(row.engine) : undefined,
  }
}

function writeFallback(brief: SessionBrief): void {
  try {
    const file = fallbackFile(brief.source.sessionId, brief.source.agentId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(brief, null, 2)}\n`)
    fs.renameSync(tmp, file)
  } catch {
    // 恢复能力降级失败不得阻断主流程。
  }
}

export function saveSessionBrief(input: Omit<SessionBrief, "briefId" | "schemaVersion"> & { briefId?: string }): SessionBrief {
  const now = new Date().toISOString()
  const brief = compactBrief({
    ...input,
    briefId: input.briefId ?? `brief_${crypto.randomUUID()}`,
    schemaVersion: 1,
    source: { ...input.source, updatedAt: now },
  })
  const identity = brief.identity
  const db = identity.userKey ? openDb(identity.projectRoot, identity.hostKey, identity.projectCode) : null
  if (!db || !identity.userKey) {
    writeFallback(brief)
    return brief
  }
  try {
    db.prepare(
      `INSERT INTO session_briefs (
        brief_id, schema_version, session_id, run_id, parent_session_id, host_key, tenant_id, user_key,
        project_code, project_root, directory, agent_id, intent, objective, objective_key, phase, run_status,
        source_trigger, domain, task_type, engine, scope_json, facts_json, review_budgets_json, artifacts_json,
        open_issues_json, decisions_json, rejected_json, next_actions_json, stale, stale_reasons_json,
        omitted_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(brief_id) DO UPDATE SET
        phase=excluded.phase, run_status=excluded.run_status, facts_json=excluded.facts_json,
        review_budgets_json=excluded.review_budgets_json, artifacts_json=excluded.artifacts_json,
        open_issues_json=excluded.open_issues_json, decisions_json=excluded.decisions_json,
        rejected_json=excluded.rejected_json, next_actions_json=excluded.next_actions_json,
        stale=excluded.stale, stale_reasons_json=excluded.stale_reasons_json,
        omitted_json=excluded.omitted_json, updated_at=excluded.updated_at`,
    ).run(
      brief.briefId, 1, brief.source.sessionId, brief.source.runId ?? null, brief.source.parentSessionId ?? null,
      identity.hostKey, identity.tenantId, identity.userKey, identity.projectCode, identity.projectRoot,
      identity.directory, brief.source.agentId, brief.intent ?? null, brief.objective ?? null,
      brief.objectiveKey ?? null, brief.phase, brief.runStatus, brief.source.trigger, brief.domain ?? null,
      brief.taskType ?? null, brief.engine ?? null, JSON.stringify(brief.scope), JSON.stringify(brief.facts),
      JSON.stringify(brief.reviewBudgets), JSON.stringify(brief.artifacts), JSON.stringify(brief.openIssues),
      JSON.stringify(brief.decisions), JSON.stringify(brief.rejected), JSON.stringify(brief.nextActions),
      brief.stale ? 1 : 0, JSON.stringify(brief.staleReasons), JSON.stringify(brief.omitted),
      brief.source.createdAt, now,
    )
    // 每会话保留最近 10 份。
    db.prepare(
      `DELETE FROM session_briefs WHERE session_id = ? AND brief_id NOT IN (
         SELECT brief_id FROM session_briefs WHERE session_id = ? ORDER BY updated_at DESC LIMIT ?
       )`,
    ).run(brief.source.sessionId, brief.source.sessionId, KEEP_PER_SESSION)
  } catch {
    writeFallback(brief)
  }
  return brief
}

function readFallback(sessionId: string, agentId: string): SessionBrief | null {
  try {
    const file = fallbackFile(sessionId, agentId)
    return JSON.parse(fs.readFileSync(file, "utf8")) as SessionBrief
  } catch {
    return null
  }
}

export function latestSessionBrief(sessionId: string, agentId: string, identity?: RunIdentity): SessionBrief | null {
  const db = identity?.userKey ? openDb(identity.projectRoot, identity.hostKey, identity.projectCode) : null
  if (db && identity?.userKey) {
    try {
      const row = db
        .prepare(
          `SELECT * FROM session_briefs WHERE session_id = ? AND agent_id = ?
           AND host_key = ? AND tenant_id = ? AND user_key = ? AND project_root = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(sessionId, agentId, identity.hostKey, identity.tenantId, identity.userKey, identity.projectRoot) as
        | Record<string, unknown>
        | undefined
      if (row) return rowToBrief(row)
    } catch {
      // 落到文件。
    }
  }
  return readFallback(sessionId, agentId)
}

/**
 * 身份谓词必须齐全；本函数故意不设置 SQL LIMIT，过滤/打分由应用层完成。
 * 返回 [] 表示查询成功且无候选；null 表示存储不可用/查询失败，调用方必须区分。
 */
export function queryBriefs(query: BriefQuery): SessionBrief[] | null {
  const identity = query.identity
  if (!identity.userKey || !identity.projectRoot) return []
  const db = openDb(identity.projectRoot, identity.hostKey, identity.projectCode)
  if (!db) return null
  const clauses = [
    "host_key = ?", "tenant_id = ?", "user_key = ?", "project_code = ?", "project_root = ?",
  ]
  const params: unknown[] = [
    identity.hostKey, identity.tenantId, identity.userKey, identity.projectCode, identity.projectRoot,
  ]
  if (query.directory !== undefined && query.directory !== null) {
    clauses.push("directory = ?")
    params.push(query.directory)
  }
  if (query.updatedAfter) {
    clauses.push("updated_at >= ?")
    params.push(query.updatedAfter)
  }
  if (query.agentIds?.length) {
    clauses.push(`agent_id IN (${query.agentIds.map(() => "?").join(",")})`)
    params.push(...query.agentIds)
  }
  if (query.sessionId) {
    clauses.push("session_id = ?")
    params.push(query.sessionId)
  }
  if (query.briefId) {
    clauses.push("brief_id = ?")
    params.push(query.briefId)
  }
  if (query.objectiveKey) {
    clauses.push("objective_key = ?")
    params.push(query.objectiveKey)
  }
  try {
    const rows = db
      .prepare(`SELECT * FROM session_briefs WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC`)
      .all(...params) as Array<Record<string, unknown>>
    const briefs = rows.map(rowToBrief)
    return query.limit && query.limit > 0 ? briefs.slice(0, query.limit) : briefs
  } catch {
    return null
  }
}

function discoverProjectBriefDbs(): string[] {
  const home = dataforgeHome()
  const roots = new Set<string>()
  const visit = (dir: string, depth: number): void => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const absolute = path.join(dir, entry.name)
      if (entry.name === "procs") {
        roots.add(absolute)
        continue
      }
      visit(absolute, depth + 1)
    }
  }
  visit(home, 0)
  const files: string[] = []
  for (const procsDir of roots) {
    let projects: fs.Dirent[]
    try {
      projects = fs.readdirSync(procsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const file = path.join(procsDir, project.name, "procs.db")
      if (fs.existsSync(file)) files.push(file)
    }
  }
  return files
}

export function deleteSessionBriefs(
  sessionId: string,
  identity?: { projectRoot?: string; userKey?: string | null },
): void {
  const dbs = new Set<DatabaseSync>()
  if (identity?.projectRoot) {
    const db = openDb(identity.projectRoot)
    if (db) dbs.add(db)
  }
  // 同进程可能访问过多个项目库；未提供 projectRoot 时全部按 session 清理。
  for (const db of stores.values()) {
    if (db) dbs.add(db)
  }
  // 宿主重启后 stores 为空：枚举 DATAFORGE_HOME 下所有 host/procs/<project>/procs.db，
  // 避免“另一个项目库未预热”导致删除后 brief 仍可被检索。
  for (const file of discoverProjectBriefDbs()) {
    try {
      const existing = [...dbs].some((db) => {
        try {
          return db.prepare("PRAGMA database_list").all().some((row) => String((row as { file?: unknown }).file ?? "") === file)
        } catch {
          return false
        }
      })
      if (existing) continue
      const db = new DatabaseSync(file)
      db.exec("PRAGMA busy_timeout=5000")
      dbs.add(db)
    } catch {
      // 损坏/不可打开的库不能阻断其他库与 JSON 清理。
    }
  }
  for (const db of dbs) {
    try {
      if (identity?.userKey) {
        db.prepare(
          "DELETE FROM session_briefs WHERE (session_id = ? OR parent_session_id = ?) AND user_key = ?",
        ).run(sessionId, sessionId, identity.userKey)
      } else {
        db.prepare("DELETE FROM session_briefs WHERE session_id = ? OR parent_session_id = ?").run(sessionId, sessionId)
      }
    } catch {
      // ignore
    }
  }
  // 仅关闭本次枚举新打开的连接；stores 中的缓存连接继续复用。
  for (const db of dbs) {
    if (![...stores.values()].includes(db)) {
      try { db.close() } catch { /* ignore */ }
    }
  }
  try {
    const dir = briefFallbackDir()
    const prefix = safe(sessionId)
    for (const file of fs.readdirSync(dir)) {
      const ownsSession = file.startsWith(`${prefix}.`) || file.startsWith(`${prefix}_`)
      if (ownsSession && file.endsWith(".json")) fs.rmSync(path.join(dir, file), { force: true })
    }
  } catch {
    // ignore
  }
}

/** 测试隔离：关闭项目库连接缓存。 */
export function resetSessionBriefStoreForTest(): void {
  for (const db of stores.values()) {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
  stores.clear()
}
