/**
 * 宿主侧 usage 采集（opencode 实际 token 消耗）。
 *
 * 数据来源只有一个：opencode sidecar 的 HTTP API。
 * - `GET /session`：会话列表（含 parentID），用于还原会话树；
 * - `GET /session/{id}/message`：每条 assistant 消息的 tokens/cost/model/time；
 * - `GET /session/{id}/children`：会话列表不可用时的兜底（可选）。
 *
 * 不做任何估算：API 不可达时只写 `available:false` 与失败原因，不写 token 数字。
 *
 * 口径（同时给出，避免把「会话累计」当成「本次 run」）：
 * - `session`：整棵会话树累计，可能包含同一会话中更早/更晚的 run；
 * - `runWindow`：`time.created` 落在 run 创建时间到采集时刻之间（或事件里直接出现过的
 *   messageID）的消息，作为本次 run 的可归因口径。
 *
 * 已知边界（写入 usage.json，不隐藏）：
 * - finalize 自身所在的 assistant 消息在采集时尚未 complete，该条 token 不计入；
 * - 子 agent 会话通过 parentID 关系纳入；发现不到时在 warnings 说明；
 * - token 数值来自宿主上报，不是本地估算。
 */
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "./io"
import { readRunMeta, runRoot, upsertRunMeta } from "./procs"
import { insertArtifact, insertRunEvent, runstoreEnabled, upsertUsageMessages, type UsageMessageRecord } from "./runstore"

export type UsageTokens = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
  total: number
}

export type UsageBucket = { messages: number; tokens: UsageTokens; cost: number }

export type MessageUsage = {
  sessionId: string
  messageId: string
  agent: string | null
  modelID: string | null
  providerID: string | null
  tokens: UsageTokens
  cost: number
  createdAt: string | null
  completedAt: string | null
  finish: string | null
  inRunWindow: boolean
}

export type UsageAttempt = { url: string; step: string; status: number; error?: string }

export type UsageReport = {
  version: 1
  kit: string
  runId: string
  available: boolean
  granularity: "assistant-message"
  collectedAt: string
  source: {
    kind: "opencode-http"
    baseUrl: string | null
    endpoints: string[]
  }
  runStartedAt: string | null
  boundaries: string[]
  warnings: string[]
  attempts: UsageAttempt[]
  reason?: string
  session?: UsageBucket
  runWindow?: UsageBucket & { byAgent: Record<string, UsageBucket> }
  bySession?: Array<{ sessionId: string; messages: number; tokens: UsageTokens; cost: number }>
  byMessage?: MessageUsage[]
}

export type CollectUsageInput = {
  root: string
  runId: string
  kit: string
  context: { directory?: string }
}

type RawSession = { id?: string; parentID?: string; directory?: string }

type RawMessageInfo = {
  id?: string
  sessionID?: string
  role?: string
  parentID?: string
  mode?: string
  agent?: string
  modelID?: string
  providerID?: string
  cost?: number
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
  time?: { created?: number; completed?: number }
  finish?: string
}

type FetchResult = { ok: boolean; status: number; data?: unknown; error?: string }

const BOUNDARIES = [
  "usage 来自 opencode 宿主上报（assistant 消息级），不是本地估算。",
  "finalize 执行时其自身所在的 assistant 消息尚未 complete，该条 token 不计入。",
  "session 为整棵会话树累计，可能包含同一会话中更早/更晚的 run；runWindow 只按本轮 run 起始时间过滤。",
  "子 agent 会话通过 /session 的 parentID 关系纳入；API 不可用或发现不到时会在 warnings 说明。",
]

function argValue(argv: string[], flag: string): string | null {
  const withEquals = argv.find((item) => item.startsWith(`${flag}=`))
  if (withEquals) return withEquals.slice(flag.length + 1)
  const index = argv.indexOf(flag)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : null
}

/** 按优先级给出候选地址：显式环境变量 → 进程 argv 的 serve 参数 → 默认端口。 */
export function resolveServerCandidates(env = process.env, argv = process.argv): string[] {
  const out: string[] = []
  const push = (value: string) => {
    const normalized = value.trim().replace(/\/+$/, "")
    if (normalized && !out.includes(normalized)) out.push(normalized)
  }
  if (env.DATAFORGE_OPENCODE_URL) push(env.DATAFORGE_OPENCODE_URL)
  const port = argValue(argv, "--port")
  const host = argValue(argv, "--hostname") ?? "127.0.0.1"
  if (port) push(`http://${host}:${port}`)
  push("http://127.0.0.1:4096")
  return out
}

async function getJson(url: string, directory: string, timeoutMs = 1_500): Promise<FetchResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json", "x-opencode-directory": directory },
    })
    const text = await response.text().catch(() => "")
    if (!response.ok) return { ok: false, status: response.status, error: text.slice(0, 200) }
    try {
      return { ok: true, status: response.status, data: text ? (JSON.parse(text) as unknown) : null }
    } catch {
      return { ok: false, status: response.status, error: "响应不是 JSON" }
    }
  } catch (error) {
    return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

function emptyTokens(): UsageTokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, total: 0 }
}

function tokensOf(info: RawMessageInfo): UsageTokens {
  const input = num(info.tokens?.input)
  const output = num(info.tokens?.output)
  const reasoning = num(info.tokens?.reasoning)
  const read = num(info.tokens?.cache?.read)
  const write = num(info.tokens?.cache?.write)
  return { input, output, reasoning, cache: { read, write }, total: input + output + reasoning + read + write }
}

function emptyBucket(): UsageBucket {
  return { messages: 0, tokens: emptyTokens(), cost: 0 }
}

function addToBucket(bucket: UsageBucket, tokens: UsageTokens, cost: number): void {
  bucket.messages += 1
  bucket.tokens.input += tokens.input
  bucket.tokens.output += tokens.output
  bucket.tokens.reasoning += tokens.reasoning
  bucket.tokens.cache.read += tokens.cache.read
  bucket.tokens.cache.write += tokens.cache.write
  bucket.tokens.total += tokens.total
  bucket.cost += cost
}

function readEventRefs(root: string, runId: string): { sessions: Set<string>; messages: Set<string> } {
  const file = path.join(runRoot(root, runId), "events.jsonl")
  let text = ""
  try {
    text = fs.readFileSync(file, "utf8")
  } catch {
    text = ""
  }
  const sessions = new Set<string>()
  const messages = new Set<string>()
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line) as { sessionId?: unknown; messageId?: unknown }
      if (typeof event.sessionId === "string" && event.sessionId) sessions.add(event.sessionId)
      if (typeof event.messageId === "string" && event.messageId) messages.add(event.messageId)
    } catch {
      /* 单行损坏不影响其余事件 */
    }
  }
  return { sessions, messages }
}

/** 由种子会话向上找根，再按 parentID 展开整棵树。未出现在列表中的种子按根处理。 */
export function buildSessionTree(sessions: RawSession[], seeds: string[]): string[] {
  const map = new Map<string, RawSession>()
  for (const session of sessions) {
    if (session.id) map.set(session.id, session)
  }
  const children = new Map<string, string[]>()
  for (const session of sessions) {
    if (!session.id || !session.parentID) continue
    const list = children.get(session.parentID) ?? []
    list.push(session.id)
    children.set(session.parentID, list)
  }
  const roots = new Set<string>()
  for (const seed of seeds) {
    let current = seed
    const seen = new Set<string>()
    for (;;) {
      seen.add(current)
      const parent = map.get(current)?.parentID
      if (!parent || seen.has(parent)) {
        roots.add(current)
        break
      }
      current = parent
    }
  }
  const order: string[] = []
  const queue = [...roots]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (visited.has(id)) continue
    visited.add(id)
    order.push(id)
    for (const child of children.get(id) ?? []) queue.push(child)
  }
  for (const seed of seeds) {
    if (!visited.has(seed)) {
      visited.add(seed)
      order.push(seed)
    }
  }
  return order
}

async function fetchSessions(baseUrl: string, directory: string, attempts: UsageAttempt[]): Promise<RawSession[] | null> {
  const url = `${baseUrl}/session?directory=${encodeURIComponent(directory)}`
  const result = await getJson(url, directory)
  if (result.ok && Array.isArray(result.data)) return result.data as RawSession[]
  attempts.push({ url, step: "list", status: result.status, error: result.error })
  return null
}

async function fetchMessages(
  baseUrl: string,
  sessionId: string,
  directory: string,
  attempts: UsageAttempt[],
): Promise<{ ok: boolean; messages: RawMessageInfo[] }> {
  const url = `${baseUrl}/session/${encodeURIComponent(sessionId)}/message?directory=${encodeURIComponent(directory)}`
  const result = await getJson(url, directory)
  if (result.ok && Array.isArray(result.data)) {
    const messages = (result.data as Array<{ info?: RawMessageInfo }>)
      .map((item) => item?.info)
      .filter((info): info is RawMessageInfo => Boolean(info))
    return { ok: true, messages }
  }
  attempts.push({ url, step: "messages", status: result.status, error: result.error })
  return { ok: false, messages: [] }
}

/**
 * usage 的 DB 面（v2 runstore）：assistant 消息级账本 UPSERT + 采集元数据留档。
 * 失败只告警不阻断——usage.json 文件仍照常落盘。
 */
function persistUsageToStore(input: CollectUsageInput, report: UsageReport): void {
  if (!runstoreEnabled(input.kit)) return
  try {
    if (report.available && report.byMessage && report.byMessage.length > 0) {
      const messages: UsageMessageRecord[] = report.byMessage.map((message) => ({
        runId: input.runId,
        sessionId: message.sessionId,
        messageId: message.messageId,
        agent: message.agent,
        modelId: message.modelID,
        providerId: message.providerID,
        inRunWindow: message.inRunWindow,
        tokens: message.tokens,
        cost: message.cost,
        finish: message.finish,
        createdAt: message.createdAt,
        completedAt: message.completedAt,
      }))
      upsertUsageMessages(input.root, input.kit, messages)
    }
    insertArtifact(input.root, {
      runId: input.runId,
      producer: "usage-collector",
      kind: "usage-report",
      name: report.collectedAt,
      content: JSON.stringify(report, null, 2),
    })
    insertRunEvent(input.root, {
      runId: input.runId,
      kit: input.kit,
      type: "usage.collected",
      actor: "usage-collector",
      detail: {
        available: report.available,
        messages: report.byMessage?.length ?? 0,
        reason: report.reason ?? null,
        warnings: report.warnings,
      },
    })
  } catch (error) {
    console.warn(`[agentkit] usage runstore 写入失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function unavailableReport(
  input: CollectUsageInput,
  collectedAt: string,
  runStartedAt: string | null,
  reason: string,
  attempts: UsageAttempt[],
  warnings: string[],
): UsageReport {
  return {
    version: 1,
    kit: input.kit,
    runId: input.runId,
    available: false,
    granularity: "assistant-message",
    collectedAt,
    source: { kind: "opencode-http", baseUrl: null, endpoints: ["/session", "/session/{id}/message"] },
    runStartedAt,
    boundaries: BOUNDARIES,
    warnings,
    attempts,
    reason,
  }
}

export async function collectRunUsage(input: CollectUsageInput): Promise<UsageReport> {
  const directory = input.context.directory || input.root
  const collectedAt = nowIso()
  const meta = readRunMeta(input.root, input.runId)
  const runStartedAt = meta?.createdAt ?? null
  const runStartedMs = runStartedAt ? Date.parse(runStartedAt) : Number.NaN
  const collectedMs = Date.parse(collectedAt)
  const attempts: UsageAttempt[] = []
  const warnings: string[] = []
  const refs = readEventRefs(input.root, input.runId)
  const candidates = resolveServerCandidates()

  let chosen: { baseUrl: string; discovered: boolean; messagesBySession: Map<string, RawMessageInfo[]> } | null = null

  if (refs.sessions.size === 0) {
    warnings.push("events.jsonl 中没有可用的 sessionId，无法定位宿主会话。")
  } else {
    for (const baseUrl of candidates) {
      const sessions = await fetchSessions(baseUrl, directory, attempts)
      if (!sessions) warnings.push(`无法列举会话（${baseUrl}），只统计事件中出现过的会话。`)
      const tree = buildSessionTree(sessions ?? [], [...refs.sessions])
      const messagesBySession = new Map<string, RawMessageInfo[]>()
      let okCount = 0
      for (const sessionId of tree) {
        const fetched = await fetchMessages(baseUrl, sessionId, directory, attempts)
        if (fetched.ok) okCount += 1
        messagesBySession.set(sessionId, fetched.messages)
      }
      if (okCount > 0) {
        chosen = { baseUrl, discovered: Boolean(sessions), messagesBySession }
        break
      }
    }
  }

  if (!chosen) {
    const reason =
      refs.sessions.size === 0
        ? "events.jsonl 中没有 sessionId，未采集宿主 usage（不写估算数字）。"
        : "opencode HTTP API 不可达或未返回会话消息，未采集宿主 usage（不写估算数字）。"
    const report = unavailableReport(input, collectedAt, runStartedAt, reason, attempts, warnings)
    const file = path.join(runRoot(input.root, input.runId), "usage.json")
    writeJsonAtomic(file, report)
    persistUsageToStore(input, report)
    upsertRunMeta(input.root, input.runId, input.kit, {
      usagePath: file,
      usage: { available: false, reason, granularity: "assistant-message", collectedAt },
    })
    return report
  }

  const messages: MessageUsage[] = []
  for (const [sessionId, infos] of chosen.messagesBySession) {
    for (const info of infos) {
      if (info.role !== "assistant" || !info.tokens) continue
      const messageId = info.id ?? ""
      const createdMs = typeof info.time?.created === "number" ? info.time.created : null
      const forced = messageId !== "" && refs.messages.has(messageId)
      const inRunWindow =
        forced ||
        (Number.isFinite(runStartedMs) && createdMs !== null && createdMs >= runStartedMs && createdMs <= collectedMs)
      messages.push({
        sessionId: info.sessionID ?? sessionId,
        messageId,
        agent: info.mode ?? info.agent ?? null,
        modelID: info.modelID ?? null,
        providerID: info.providerID ?? null,
        tokens: tokensOf(info),
        cost: num(info.cost),
        createdAt: createdMs === null ? null : new Date(createdMs).toISOString(),
        completedAt: typeof info.time?.completed === "number" ? new Date(info.time.completed).toISOString() : null,
        finish: info.finish ?? null,
        inRunWindow,
      })
    }
  }

  const sessionBucket = emptyBucket()
  const runBucket = emptyBucket()
  const runByAgent: Record<string, UsageBucket> = {}
  const sessionBuckets = new Map<string, UsageBucket>()

  for (const message of messages) {
    addToBucket(sessionBucket, message.tokens, message.cost)
    const perSession = sessionBuckets.get(message.sessionId) ?? emptyBucket()
    addToBucket(perSession, message.tokens, message.cost)
    sessionBuckets.set(message.sessionId, perSession)

    if (!message.inRunWindow) continue
    addToBucket(runBucket, message.tokens, message.cost)
    const agentKey = message.agent ?? "unknown"
    const perAgent = runByAgent[agentKey] ?? emptyBucket()
    addToBucket(perAgent, message.tokens, message.cost)
    runByAgent[agentKey] = perAgent
  }

  if (!chosen.discovered) {
    warnings.push("会话列表不可用，子 agent 会话可能未纳入统计。")
  }

  const report: UsageReport = {
    version: 1,
    kit: input.kit,
    runId: input.runId,
    available: true,
    granularity: "assistant-message",
    collectedAt,
    source: {
      kind: "opencode-http",
      baseUrl: chosen.baseUrl,
      endpoints: ["/session", "/session/{id}/message"],
    },
    runStartedAt,
    boundaries: BOUNDARIES,
    warnings,
    attempts,
    session: sessionBucket,
    runWindow: { ...runBucket, byAgent: runByAgent },
    bySession: [...sessionBuckets.entries()].map(([sessionId, bucket]) => ({ sessionId, ...bucket })),
    byMessage: messages,
  }

  const file = path.join(runRoot(input.root, input.runId), "usage.json")
  writeJsonAtomic(file, report)
  persistUsageToStore(input, report)
  upsertRunMeta(input.root, input.runId, input.kit, {
    usagePath: file,
    usage: {
      available: true,
      granularity: "assistant-message",
      source: "opencode-http",
      collectedAt,
      runWindow: report.runWindow,
      session: report.session,
    },
  })
  return report
}

/** 供测试/诊断读取已落盘报告。 */
export function readUsageReport(root: string, runId: string): UsageReport | null {
  return readJson<UsageReport>(path.join(runRoot(root, runId), "usage.json"))
}
