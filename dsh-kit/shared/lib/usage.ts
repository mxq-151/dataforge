/**
 * 旧宿主 usage 采集（仅测试保留，生产链路不可达）。
 *
 * DSH 已成为唯一引擎，token 用量由 DSH 会话记录提供；本文件只保留给历史
 * usage 报表测试，不要再被插件或宿主导入。
 *
 * 数据来源只有一个：旧 sidecar 的 HTTP API。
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
 * 已知边界（报告只落 runstore artifacts，不落 usage.json）：
 * - finalize 自身所在的 assistant 消息在采集时尚未 complete，该条 token 不计入；
 * - 子 agent 会话通过 parentID 关系纳入；发现不到时在 warnings 说明；
 * - token 数值来自宿主上报，不是本地估算。
 */
import { nowIso } from "./io"
import { readRunMeta, upsertRunMeta } from "./procs"
import {
  getLatestArtifact,
  insertArtifact,
  insertRunEvent,
  listEventRefs,
  readArtifactContent,
  runstoreEnabled,
  upsertUsageMessages,
  type UsageMessageRecord,
} from "./runstore"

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
    apiVersion?: "v2" | "legacy" | null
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

type RawSession = {
  id?: string
  parentID?: string
  directory?: string
  location?: { directory?: string }
  data?: RawSession
}

type RawMessageInfo = {
  id?: string
  sessionID?: string
  role?: string
  type?: string
  parentID?: string
  mode?: string
  agent?: string
  modelID?: string
  providerID?: string
  model?: { id?: string; modelID?: string; providerID?: string }
  cost?: number
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
  time?: { created?: number | string; completed?: number | string }
  finish?: string
}

type FetchResult = { ok: boolean; status: number; data?: unknown; error?: string }

const BOUNDARIES = [
  "usage 来自 opencode 宿主上报（assistant 消息级），不是本地估算。",
  "finalize 执行时其自身所在的 assistant 消息尚未 complete，该条 token 不计入。",
  "session 为整棵会话树累计，可能包含同一会话中更早/更晚的 run；runWindow 只按本轮 run 起始时间过滤。",
  "子 agent 会话通过会话列表的 parentID 关系纳入；API 不可用或发现不到时会在 warnings 说明。",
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
  // DataForge app 的 opencode sidecar 默认 4099；4096 保留给独立 opencode 默认端口。
  push(`http://127.0.0.1:${env.DATAFORGE_OPENCODE_PORT || "4099"}`)
  push("http://127.0.0.1:4096")
  return out
}

function opencodeAuthHeaders(): Record<string, string> {
  const password = (process.env.OPENCODE_SERVER_PASSWORD ?? process.env.OPENCODE_PASSWORD ?? "").trim()
  if (!password) return {}
  const username = (process.env.OPENCODE_SERVER_USERNAME ?? "opencode").trim() || "opencode"
  return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
}

async function getJson(url: string, directory: string, timeoutMs = 1_500): Promise<FetchResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "x-opencode-directory": encodeURIComponent(directory),
        ...opencodeAuthHeaders(),
      },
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
  const refs = listEventRefs(root, runId)
  return { sessions: new Set(refs.sessions), messages: new Set(refs.messages) }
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

function unwrapSession(item: unknown): RawSession | null {
  if (!item || typeof item !== "object") return null
  const record = item as RawSession & { data?: RawSession }
  return record.data && typeof record.data === "object" ? { ...record.data } : record
}

function normalizeSessions(data: unknown): RawSession[] {
  if (Array.isArray(data)) return data.map(unwrapSession).filter((item): item is RawSession => Boolean(item))
  if (data && typeof data === "object") {
    const record = data as { data?: unknown; sessions?: unknown; items?: unknown }
    if (Array.isArray(record.data)) return normalizeSessions(record.data)
    if (Array.isArray(record.sessions)) return normalizeSessions(record.sessions)
    if (Array.isArray(record.items)) return normalizeSessions(record.items)
  }
  return []
}

async function fetchSessions(
  baseUrl: string,
  directory: string,
  attempts: UsageAttempt[],
): Promise<{ items: RawSession[]; version: "v2" | "legacy" } | null> {
  const query = `directory=${encodeURIComponent(directory)}&location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const paths = [`/api/session?${query}`, `/session?${query}`] as const
  for (const path of paths) {
    const url = `${baseUrl}${path}`
    const result = await getJson(url, directory)
    const sessions = normalizeSessions(result.data)
    // 空数组也是有效响应；不能把「确实没有会话」误判为端点不存在。
    if (result.ok && (Array.isArray(result.data) || (result.data && typeof result.data === "object"))) {
      return { items: sessions, version: path.startsWith("/api/") ? "v2" : "legacy" }
    }
    attempts.push({ url, step: "list", status: result.status, error: result.error })
    // 404/405 才尝试旧前缀；401/403/超时继续换前缀通常也无意义，但保留 best-effort。
    if (result.status !== 404 && result.status !== 405) break
  }
  return null
}

function normalizeMessage(item: unknown): RawMessageInfo | null {
  if (!item || typeof item !== "object") return null
  const record = item as RawMessageInfo & { info?: RawMessageInfo; data?: RawMessageInfo }
  const info = record.info ?? record.data ?? record
  if (!info || typeof info !== "object") return null
  if (!info.role && info.type) info.role = info.type
  if (info.model && typeof info.model === "object") {
    info.modelID = info.model.modelID ?? info.model.id ?? info.modelID
    info.providerID = info.model.providerID ?? info.providerID
  }
  return info
}

function normalizeMessages(data: unknown): RawMessageInfo[] {
  const rows = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? ((data as { data?: unknown }).data as unknown)
      : null
  if (!Array.isArray(rows)) return []
  return rows.map(normalizeMessage).filter((info): info is RawMessageInfo => Boolean(info))
}

async function fetchMessages(
  baseUrl: string,
  sessionId: string,
  directory: string,
  attempts: UsageAttempt[],
): Promise<{ ok: boolean; messages: RawMessageInfo[] }> {
  const query = `directory=${encodeURIComponent(directory)}&location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  const paths = [
    `/api/session/${encodeURIComponent(sessionId)}/message?${query}`,
    `/session/${encodeURIComponent(sessionId)}/message?${query}`,
    // v2 生成客户端的 context 端点返回扁平 SessionMessageInfo[]，包含 assistant tokens。
    `/api/session/${encodeURIComponent(sessionId)}/context?${query}`,
  ]
  for (const path of paths) {
    const url = `${baseUrl}${path}`
    const result = await getJson(url, directory)
    if (result.ok) {
      const messages = normalizeMessages(result.data)
      if (Array.isArray(result.data) || (result.data && typeof result.data === "object")) {
        return { ok: true, messages }
      }
    }
    attempts.push({ url, step: "messages", status: result.status, error: result.error })
    if (result.status !== 404 && result.status !== 405) break
  }
  return { ok: false, messages: [] }
}

/**
 * usage 的 DB 面（v2 runstore）：assistant 消息级账本 UPSERT + 采集元数据留档。
 * 失败只告警不阻断——报告只进 artifacts（kind=usage-report），不落 usage.json。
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
    source: {
      kind: "opencode-http",
      baseUrl: null,
      endpoints: ["/api/session", "/api/session/{id}/message", "/api/session/{id}/context", "/session (legacy fallback)"],
      apiVersion: null,
    },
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

  let chosen: {
    baseUrl: string
    discovered: boolean
    apiVersion: "v2" | "legacy"
    messagesBySession: Map<string, RawMessageInfo[]>
  } | null = null

  if (refs.sessions.size === 0) {
    warnings.push("run 记录里没有可用的 sessionId，无法定位宿主会话。")
  } else {
    for (const baseUrl of candidates) {
      const listed = await fetchSessions(baseUrl, directory, attempts)
      if (!listed) warnings.push(`无法列举会话（${baseUrl}），只统计事件中出现过的会话。`)
      const tree = buildSessionTree(listed?.items ?? [], [...refs.sessions])
      const messagesBySession = new Map<string, RawMessageInfo[]>()
      let okCount = 0
      for (const sessionId of tree) {
        const fetched = await fetchMessages(baseUrl, sessionId, directory, attempts)
        if (fetched.ok) okCount += 1
        messagesBySession.set(sessionId, fetched.messages)
      }
      if (okCount > 0) {
        chosen = {
          baseUrl,
          discovered: Boolean(listed),
          apiVersion: listed?.version ?? "v2",
          messagesBySession,
        }
        break
      }
    }
  }

  if (!chosen) {
    const reason =
      refs.sessions.size === 0
        ? "run 记录里没有 sessionId，未采集宿主 usage（不写估算数字）。"
        : "opencode HTTP API 不可达或未返回会话消息，未采集宿主 usage（不写估算数字）。"
    const report = unavailableReport(input, collectedAt, runStartedAt, reason, attempts, warnings)
    persistUsageToStore(input, report)
    upsertRunMeta(input.root, input.runId, input.kit, {
      usage: { available: false, reason, granularity: "assistant-message", collectedAt },
    })
    return report
  }

  const messages: MessageUsage[] = []
  for (const [sessionId, infos] of chosen.messagesBySession) {
    for (const info of infos) {
      if (info.role !== "assistant" || !info.tokens) continue
      const messageId = info.id ?? ""
      const createdRaw = info.time?.created
      const createdMs = typeof createdRaw === "number"
        ? createdRaw
        : typeof createdRaw === "string" ? Date.parse(createdRaw) : Number.NaN
      const completedRaw = info.time?.completed
      const completedMs = typeof completedRaw === "number"
        ? completedRaw
        : typeof completedRaw === "string" ? Date.parse(completedRaw) : Number.NaN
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
        createdAt: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : null,
        completedAt: Number.isFinite(completedMs) ? new Date(completedMs).toISOString() : null,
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
      endpoints: chosen.apiVersion === "v2"
        ? ["/api/session", "/api/session/{id}/message", "/api/session/{id}/context"]
        : ["/session", "/session/{id}/message"],
      apiVersion: chosen.apiVersion,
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

  persistUsageToStore(input, report)
  upsertRunMeta(input.root, input.runId, input.kit, {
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

/** 供测试/诊断读取最近一次采集报告（runstore artifacts，kind=usage-report）。 */
export function readUsageReport(root: string, runId: string): UsageReport | null {
  const artifact = getLatestArtifact(root, runId, "usage-report")
  if (!artifact) return null
  const text = readArtifactContent(root, artifact)
  if (!text) return null
  try {
    return JSON.parse(text) as UsageReport
  } catch {
    return null
  }
}
