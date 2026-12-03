/**
 * Agent 上下文记录器（四套 agentkit 共用，构建时写入每套的 fs/plugin/context-recorder.js）。
 *
 * 目标：把**每一步 LLM 调用的真实逻辑 payload** 全量落盘，而不是靠日志拼出来：
 *   system（system.transform 的最终值）+ messages（messages.transform 的最终值，
 *   含完整工具调用与工具返回）+ params + headers（脱敏）+ tools（tool.definition）
 *   + provider/model/agent 元信息 + session（含子 agent 的 parentID）+ 工程路径。
 *
 * 为什么需要它：
 * - 会话消息里的工具结果可能被截断/二次加工，日志只有摘要；
 * - 复盘「模型到底看到了什么」必须拿到 provider 调用前的完整消息树与工具 schema；
 * - 子 agent 与主 agent 交替执行时，只有 sessionID 能还原每一步属于谁。
 *
 * 钩子能力边界（如实记录，不伪造）：
 * - provider 私有序列化（Anthropic cache_control、thinking 块、图片转 base64、
 *   tool schema 方言转换）发生在钩子之后，拿不到；这里记录 opencode 交给
 *   provider 之前的逻辑消息树，这已经是钩子层能拿到的「完整 payload」。
 * - chat.headers 只包含插件新增的请求头，不是完整 HTTP 头；值按键名脱敏。
 * - tool.definition 没有 sessionID，按 toolID+sha256 全局去重落 registry；
 *   snapshot 里用 registry 引用 + 最近一批 definition 触发记录做近似归属
 *   （toolsetApprox），不声称精确到某一次请求。
 * - 响应侧补齐：tool.execute.after 拿完整 output（消息 part 里可能被截断）；
 *   experimental.text.complete 拿最终助手文本；message.updated 拿 token/cost/finish/error。
 *
 * 开关（默认只记录 agentkit agent，避免普通会话产生大文件）：
 * - DATAFORGE_CONTEXT_RECORD=0|false|off        关闭
 * - DATAFORGE_CONTEXT_RECORD=all|1|true|yes     记录所有会话
 * - DATAFORGE_CONTEXT_RECORD 未设置/其它值       仅记录 agentkit agent（doc-/dw-/diag-/qa-/onto-/ana-）
 * - DATAFORGE_CONTEXT_DIR                      覆盖落盘根目录（默认 <DATAFORGE_HOME>/agent-context）
 * - DATAFORGE_HOME                             覆盖 ~/.dataforge
 *
 * 落盘（每 session 一目录）：
 *   <root>/<sessionID>/index.jsonl                              所有记录的追加索引
 *   <root>/<sessionID>/step-<seq>-<ts>-<userMsg>.json.gz        每次 LLM 调用前的完整 payload
 *   <root>/<sessionID>/tools/tool-<ts>-<callID>-<tool>.json.gz  工具实参 + 完整返回
 *   <root>/<sessionID>/text/text-<ts>-<msg>-<part>.json.gz      最终助手文本
 *   <root>/<sessionID>/messages/message-<ts>-<msg>.json.gz      助手消息元信息（tokens/cost/finish/error）
 *   <root>/<sessionID>/parts/part-<ts>-<msg>-<part>-<type>.json.gz  完成态 part（文本/推理/工具成功或失败）
 *   <root>/<sessionID>/compaction/compaction-<ts>.json.gz       上下文压缩（若发生）
 *   <root>/tool-definitions.jsonl                               全局工具定义（toolID+hash 去重）
 *
 * 写盘策略：每 session 一条串行队列 + gzip 异步压缩；钩子只做内存拼装，
 * 任何异常只告警（最多 5 条）绝不阻断对话。目录 0700 / 文件 0600。
 *
 * 导出形态必须与运行时一致：opencode 的 PluginModule 要求 default export 是
 * `{ id?, server(input) => Hooks }` 对象，而不是裸函数（见 guard.ts 同名说明）。
 */
import type { Hooks, PluginModule } from "@opencode-ai/plugin"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gzip } from "node:zlib"

export const CONTEXT_SCHEMA = "dataforge.agent-context.v1"

export type RecordMode = "off" | "agentkit" | "all"

const OFF_VALUES = new Set(["0", "false", "off", "no"])
const ALL_VALUES = new Set(["all", "1", "true", "yes", "on"])

/**
 * 解析记录开关。默认 agentkit：普通会话（build/plan/general）不落盘，
 * 否则每轮全量上下文会迅速堆积成 GB 级文件。
 */
export function recordMode(raw = process.env.DATAFORGE_CONTEXT_RECORD): RecordMode {
  const value = (raw ?? "").trim().toLowerCase()
  if (!value) return "agentkit"
  if (OFF_VALUES.has(value)) return "off"
  if (ALL_VALUES.has(value)) return "all"
  return "agentkit"
}

/** agentkit 的 agent 命名前缀（opencode 用 agent 文件名作为 agent id）。 */
const AGENTKIT_AGENT_PREFIXES = ["doc-", "dw-", "diag-", "qa-", "onto-", "ana-"]

export function isAgentkitAgent(agent?: string | null): boolean {
  const id = (agent ?? "").trim().toLowerCase()
  if (!id) return false
  // qa 套件的 agent 叫 qa-orchestrator，保留 qa 本身只为兼容显式命名。
  if (id === "qa") return true
  return AGENTKIT_AGENT_PREFIXES.some((prefix) => id.startsWith(prefix))
}

export function shouldRecord(agent: string | null | undefined, mode: RecordMode): boolean {
  if (mode === "off") return false
  if (mode === "all") return true
  return isAgentkitAgent(agent)
}

/** 头部/选项里的敏感键：命中即整体替换为 [redacted]，不保留长度等侧信道。 */
const SENSITIVE_KEY_RE =
  /(^|[-_])(api[-_]?key|apikey|authorization|auth|cookie|token|secret|password|passwd|credential|private[-_]?key|access[-_]?key|client[-_]?secret|session[-_]?key)([-_]|$)/i

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || /^apiKey$|^accessToken$|^refreshToken$/i.test(key)
}

export function redactHeaders(headers: Record<string, string> | null | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    result[key] = isSensitiveKey(key) ? "[redacted]" : typeof value === "string" ? value : safeStringify(value)
  }
  return result
}

/**
 * 递归脱敏：只按「键名」判断敏感，内容（用户输入、工具参数、文件正文）保持原样——
 * 记录的目的是还原模型真实输入，正文改写会让复盘失真。
 */
export function redact(value: unknown, depth = 0, ancestors = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  const type = typeof value
  if (type === "bigint") return String(value)
  if (type === "function") return "[function]"
  if (type !== "object") return value
  if (depth >= 8) return "[depth-limit]"
  const object = value as object
  // 只把「当前递归路径上的祖先」判为循环；同一对象被多处引用是正常结构，
  // 用全局 visited 会把重复引用误标成 [circular] 并跳过脱敏。
  if (ancestors.has(object)) return "[circular]"
  ancestors.add(object)
  try {
    if (Array.isArray(object)) return object.map((item) => redact(item, depth + 1, ancestors))
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(object as Record<string, unknown>)) {
      result[key] = isSensitiveKey(key) ? "[redacted]" : redact(item, depth + 1, ancestors)
    }
    return result
  } finally {
    ancestors.delete(object)
  }
}

function jsonSafe(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (value === null) return null
  const type = typeof value
  if (type === "bigint") return String(value)
  if (type === "function") return "[function]"
  if (type === "symbol" || type === "undefined") return undefined
  if (type !== "object") return value
  if (depth >= 12) return "[depth-limit]"
  const object = value as object
  if (ancestors.has(object)) return "[circular]"
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      return object.map((item) => jsonSafe(item, depth + 1, ancestors) ?? null)
    }
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(object as Record<string, unknown>)) {
      const converted = jsonSafe(item, depth + 1, ancestors)
      if (converted !== undefined) result[key] = converted
    }
    return result
  } finally {
    ancestors.delete(object)
  }
}

/** 宽松 JSON：BigInt、函数、循环引用都不抛错（消息树来自运行时，不能假设纯净）。 */
export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(jsonSafe(value, 0, new Set())) ?? "null"
  } catch {
    try {
      return String(value)
    } catch {
      return "[unserializable]"
    }
  }
}

export function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

/** 记录根目录：显式 DATAFORGE_CONTEXT_DIR 优先，其次 DATAFORGE_HOME，最后 ~/.dataforge。 */
export function contextRoot(): string {
  const override = process.env.DATAFORGE_CONTEXT_DIR?.trim()
  if (override) return path.resolve(override)
  return path.join(dataforgeHome(), "agent-context")
}

/** 文件名安全片段：去掉路径分隔符/控制字符，限制长度，避免 ../ 逃逸。 */
export function safeToken(value: unknown, fallback = "x"): string {
  const raw = typeof value === "string" ? value.trim() : value == null ? "" : String(value)
  const token = raw
    .replace(/[^0-9A-Za-z._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80)
  return token || fallback
}

export function sessionDirectory(sessionID: string, root = contextRoot()): string {
  return path.join(root, safeToken(sessionID, "session"))
}

/** `2026-12-03T02:15:30.123Z` → `20261203T021530123Z`，可排序且无特殊字符。 */
function timestamp(iso: string): string {
  return iso.replace(/[-:.]/g, "")
}

export function snapshotFileName(seq: number, at: string, userMessageID?: string | null): string {
  return `step-${String(seq).padStart(4, "0")}-${timestamp(at)}-${safeToken(userMessageID, "user")}.json.gz`
}

export function toolFileName(at: string, callID?: string | null, tool?: string | null): string {
  return `tools/tool-${timestamp(at)}-${safeToken(callID, "call")}-${safeToken(tool, "tool")}.json.gz`
}

export function textFileName(at: string, messageID?: string | null, partID?: string | null): string {
  return `text/text-${timestamp(at)}-${safeToken(messageID, "msg")}-${safeToken(partID, "part")}.json.gz`
}

export function messageFileName(at: string, messageID?: string | null): string {
  return `messages/message-${timestamp(at)}-${safeToken(messageID, "msg")}.json.gz`
}

export function partFileName(
  at: string,
  messageID?: string | null,
  partID?: string | null,
  type?: string | null,
): string {
  return `parts/part-${timestamp(at)}-${safeToken(messageID, "msg")}-${safeToken(partID, "part")}-${safeToken(type, "part")}.json.gz`
}

type MessageRow = {
  info?: {
    id?: string
    sessionID?: string
    role?: string
    agent?: string
    mode?: string
    model?: { providerID?: string; modelID?: string }
    modelID?: string
    providerID?: string
  }
  parts?: Array<{ type?: string; state?: { status?: string } }>
}

export type MessageSummary = {
  total: number
  user: number
  assistant: number
  partsByType: Record<string, number>
  toolCalls: number
  toolErrors: number
}

export function summarizeMessages(rows: readonly MessageRow[] | null | undefined): MessageSummary {
  const summary: MessageSummary = {
    total: 0,
    user: 0,
    assistant: 0,
    partsByType: {},
    toolCalls: 0,
    toolErrors: 0,
  }
  for (const row of rows ?? []) {
    summary.total += 1
    if (row.info?.role === "user") summary.user += 1
    if (row.info?.role === "assistant") summary.assistant += 1
    for (const part of row.parts ?? []) {
      const type = typeof part.type === "string" ? part.type : "unknown"
      summary.partsByType[type] = (summary.partsByType[type] ?? 0) + 1
      if (type === "tool") {
        summary.toolCalls += 1
        if (part.state?.status === "error") summary.toolErrors += 1
      }
    }
  }
  return summary
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex")
}

/* -------------------------------------------------------------------------- */
/* 运行时状态                                                                  */
/* -------------------------------------------------------------------------- */

type SystemRecord = { at: string; model: unknown; system: string[] }
type MessagesRecord = { at: string; rows: MessageRow[]; userMessageID?: string; agent?: string; modelHint?: unknown }
type ParamsRecord = {
  at: string
  userMessageID: string
  agent: string
  model: unknown
  provider: unknown
  values: Record<string, unknown>
}
type HeadersRecord = { at: string; userMessageID: string; headers: Record<string, string> }
type SessionState = {
  agent?: string
  system?: SystemRecord
  messages?: MessagesRecord
  paramsByMessage: Map<string, ParamsRecord>
  headersByMessage: Map<string, HeadersRecord>
  seq?: number
  timer?: ReturnType<typeof setTimeout>
  firstScheduledAtMs?: number
}

const FLUSH_DELAY_MS = 150
const FLUSH_POLL_MS = 300
const FLUSH_MAX_WAIT_MS = 2_500
const SYSTEM_MAX_AGE_MS = 60_000
const TOOLSET_GAP_MS = 3_000
const MAX_REMEMBERED_MESSAGES = 500

let warnCount = 0

function warnOnce(error: unknown): void {
  if (warnCount >= 5) return
  warnCount += 1
  console.warn(`[agentkit] context-recorder：${error instanceof Error ? error.message : String(error)}`)
}

function nowIso(): string {
  return new Date().toISOString()
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

function relativeName(base: string, file: string): string {
  return path.relative(base, file).split(path.sep).join("/")
}

async function writeGzipFile(file: string, value: unknown): Promise<{ bytes: number; gzipBytes: number }> {
  const raw = Buffer.from(safeStringify(value), "utf8")
  const compressed = await new Promise<Buffer>((resolve, reject) => {
    gzip(raw, (error, result) => (error ? reject(error) : resolve(result)))
  })
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fs.promises.writeFile(file, compressed, { mode: 0o600 })
  return { bytes: raw.byteLength, gzipBytes: compressed.byteLength }
}

async function appendJsonl(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await fs.promises.appendFile(file, `${safeStringify(value)}\n`, { mode: 0o600 })
}

/** 每 session 串行写盘：快照/工具/文本/index 的顺序与产生顺序一致。 */
const sessionQueues = new Map<string, Promise<void>>()

function enqueue(sessionID: string, task: () => Promise<void>): void {
  const previous = sessionQueues.get(sessionID) ?? Promise.resolve()
  const next = previous.then(task, task).catch((error) => warnOnce(error))
  sessionQueues.set(sessionID, next)
}

/** 全局工具定义 registry 单独一条队列，避免与 session 写盘互相阻塞。 */
let globalQueue: Promise<void> = Promise.resolve()

function enqueueGlobal(task: () => Promise<void>): void {
  globalQueue = globalQueue.then(task, task).catch((error) => warnOnce(error))
}

/* -------------------------------------------------------------------------- */
/* 工具定义 registry                                                           */
/* -------------------------------------------------------------------------- */

type ToolDefinitionEntry = { hash: string; at: string }
const toolDefinitions = new Map<string, ToolDefinitionEntry>()
let toolRegistryHashCache: string | null = null

let toolsetGeneration = 0
let lastDefinitionAtMs = 0
let generationTools = new Set<string>()

/** 工具定义按批次聚类：同一轮请求内 definition 触发间隔很短，间隔过大视为新批次。 */
function noteToolDefinition(toolID: string): void {
  const now = Date.now()
  if (now - lastDefinitionAtMs > TOOLSET_GAP_MS) {
    toolsetGeneration += 1
    generationTools = new Set()
  }
  lastDefinitionAtMs = now
  generationTools.add(toolID)
}

export function toolDefinitionsPath(): string {
  return path.join(contextRoot(), "tool-definitions.jsonl")
}

function toolRegistryInfo(): { ref: string; count: number; sha256: string } {
  if (toolRegistryHashCache === null) {
    const entries = [...toolDefinitions.entries()].sort(([a], [b]) => a.localeCompare(b))
    toolRegistryHashCache = sha256(entries.map(([id, entry]) => `${id}:${entry.hash}`).join("\n"))
  }
  return {
    ref: toolDefinitionsPath(),
    count: toolDefinitions.size,
    sha256: toolRegistryHashCache,
  }
}

function toolsetInfo(): { generation: number; toolIDs: string[] } {
  return {
    generation: toolsetGeneration,
    toolIDs: [...generationTools].sort(),
  }
}

/* -------------------------------------------------------------------------- */
/* 快照拼装                                                                    */
/* -------------------------------------------------------------------------- */

const sessions = new Map<string, SessionState>()
let latestSystem: SystemRecord | null = null
const recordedMessages = new Set<string>()
const recordedParts = new Set<string>()

function ensureSession(sessionID: string): SessionState {
  let state = sessions.get(sessionID)
  if (!state) {
    state = { paramsByMessage: new Map(), headersByMessage: new Map() }
    sessions.set(sessionID, state)
  }
  return state
}

function remember(set: Set<string>, key: string): void {
  set.add(key)
  if (set.size > MAX_REMEMBERED_MESSAGES) {
    const first = set.values().next().value
    if (typeof first === "string") set.delete(first)
  }
}

function pruneMap<T>(map: Map<string, T>): void {
  while (map.size > 20) {
    const first = map.keys().next().value
    if (typeof first !== "string") break
    map.delete(first)
  }
}

function sessionIdOf(rows: readonly MessageRow[]): string | undefined {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const sessionID = rows[index]?.info?.sessionID
    if (typeof sessionID === "string" && sessionID) return sessionID
  }
  return undefined
}

function lastOf<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

function pickModel(model: unknown): unknown {
  if (!model || typeof model !== "object") return null
  const record = model as Record<string, unknown>
  return {
    id: record.id ?? null,
    providerID: record.providerID ?? null,
    name: record.name ?? null,
    api: record.api ?? null,
    limit: record.limit ?? null,
    capabilities: record.capabilities ?? null,
  }
}

function pickProvider(provider: unknown): unknown {
  if (!provider || typeof provider !== "object") return null
  const record = provider as Record<string, unknown>
  const info = (record.info && typeof record.info === "object" ? record.info : {}) as Record<string, unknown>
  return {
    source: record.source ?? null,
    id: info.id ?? null,
    name: info.name ?? null,
    env: Array.isArray(info.env) ? info.env : undefined,
    options: redact(record.options ?? info.options ?? {}),
  }
}

type ProjectInfo = { directory: string; worktree: string; projectID: string | null }

type RecorderRuntime = {
  mode: RecordMode
  project: ProjectInfo
}

/** 已确认属于 agentkit 的 session：轮次结束后 state 被清理，仍要继续记录后续轮次。 */
const knownSessions = new Set<string>()

type SessionMeta = {
  parentID: string | null
  directory: string | null
  title: string | null
  version: string | null
  createdAt: number | null
}

/** 子 agent 的 parentID 只能从 session 事件拿；挂在快照上用于还原编排树。 */
const sessionMeta = new Map<string, SessionMeta>()

function rememberSessionInfo(info: unknown): void {
  if (!info || typeof info !== "object") return
  const record = info as Record<string, unknown>
  const id = typeof record.id === "string" ? record.id : ""
  if (!id) return
  const time = (record.time && typeof record.time === "object" ? record.time : {}) as Record<string, unknown>
  sessionMeta.set(id, {
    parentID: typeof record.parentID === "string" ? record.parentID : null,
    directory: typeof record.directory === "string" ? record.directory : null,
    title: typeof record.title === "string" ? record.title : null,
    version: typeof record.version === "string" ? record.version : null,
    createdAt: typeof time.created === "number" ? time.created : null,
  })
  if (sessionMeta.size > 200) {
    const first = sessionMeta.keys().next().value
    if (typeof first === "string") sessionMeta.delete(first)
  }
}

function isRecordable(sessionID: string, agent: string | null): boolean {
  if (runtime.mode === "all") return true
  if (isAgentkitAgent(agent)) return true
  if (knownSessions.has(sessionID)) return true
  // 插件热更新/晚加载时内存状态可能缺失：已有记录目录说明是本会话之前记录过，继续录。
  try {
    return fs.existsSync(sessionDirectory(sessionID))
  } catch {
    return false
  }
}

let runtime: RecorderRuntime = {
  mode: "agentkit",
  project: { directory: "", worktree: "", projectID: null },
}

function nextSeq(sessionID: string, state: SessionState): number {
  if (state.seq === undefined) {
    let max = 0
    try {
      for (const name of fs.readdirSync(sessionDirectory(sessionID))) {
        const match = /^step-(\d+)-/.exec(name)
        if (match) max = Math.max(max, Number(match[1]))
      }
    } catch {
      /* 目录不存在：从 1 开始 */
    }
    state.seq = max
  }
  state.seq += 1
  return state.seq
}

function systemFor(state: SessionState): { record: SystemRecord; source: "session" | "latest-global" } | null {
  if (state.system) return { record: state.system, source: "session" }
  if (latestSystem && Date.now() - Date.parse(latestSystem.at) <= SYSTEM_MAX_AGE_MS) {
    return { record: latestSystem, source: "latest-global" }
  }
  return null
}

function scheduleFlush(sessionID: string, delayMs = FLUSH_DELAY_MS): void {
  const state = sessions.get(sessionID)
  if (!state) return
  if (state.timer) clearTimeout(state.timer)
  if (state.firstScheduledAtMs === undefined) state.firstScheduledAtMs = Date.now()

  const fire = (): void => {
    const current = sessions.get(sessionID)
    if (!current) return
    current.timer = undefined
    const userMessageID = current.messages?.userMessageID
    const hasParams = Boolean(userMessageID && current.paramsByMessage.has(userMessageID))
    const waited = Date.now() - (current.firstScheduledAtMs ?? Date.now())
    // chat.params 与 messages.transform 的先后顺序不是公开契约：params 未到就短暂轮询，
    // 超过上限仍按现有内容落盘，并在 paramsMeta 里标明缺失，避免丢整步。
    if (!hasParams && waited < FLUSH_MAX_WAIT_MS) {
      scheduleFlush(sessionID, FLUSH_POLL_MS)
      return
    }
    flushSession(sessionID)
  }

  const timer = setTimeout(fire, delayMs)
  unrefTimer(timer)
  state.timer = timer
}

function flushSession(sessionID: string): void {
  const state = sessions.get(sessionID)
  if (!state?.messages) return
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = undefined
  }

  const messages = state.messages
  // 消费掉本次快照：下一次 messages.transform 代表下一步。
  state.messages = undefined
  state.firstScheduledAtMs = undefined

  const userMessageID = messages.userMessageID
  const params = userMessageID ? state.paramsByMessage.get(userMessageID) : undefined
  const headers = userMessageID ? state.headersByMessage.get(userMessageID) : undefined
  if (userMessageID) {
    state.paramsByMessage.delete(userMessageID)
    state.headersByMessage.delete(userMessageID)
  }

  const agent = params?.agent ?? messages.agent ?? state.agent ?? null
  if (!isRecordable(sessionID, agent)) return
  knownSessions.add(sessionID)

  const system = systemFor(state)
  const at = nowIso()
  const seq = nextSeq(sessionID, state)
  const directory = sessionDirectory(sessionID)
  const file = path.join(directory, snapshotFileName(seq, at, userMessageID))

  const snapshot = {
    schema: CONTEXT_SCHEMA,
    kind: "step",
    at,
    seq,
    sessionID,
    session: sessionMeta.get(sessionID) ?? null,
    agent,
    userMessageID: userMessageID ?? null,
    model: params?.model ?? messages.modelHint ?? null,
    provider: params?.provider ?? null,
    project: runtime.project,
    system: system?.record.system ?? [],
    systemMeta: system
      ? { at: system.record.at, source: system.source, model: system.record.model ?? null }
      : null,
    messages: messages.rows,
    messageSummary: summarizeMessages(messages.rows),
    params: params?.values ?? null,
    paramsMeta: params
      ? { at: params.at, agent: params.agent, matchedUserMessage: params.userMessageID === userMessageID }
      : null,
    headers: headers?.headers ?? null,
    headersMeta: headers ? { at: headers.at } : null,
    toolDefinitions: toolRegistryInfo(),
    toolsetApprox: toolsetInfo(),
  }

  enqueue(sessionID, async () => {
    const sizes = await writeGzipFile(file, snapshot)
    await appendJsonl(path.join(directory, "index.jsonl"), {
      at,
      kind: "step",
      seq,
      sessionID,
      agent,
      userMessageID: userMessageID ?? null,
      file: relativeName(directory, file),
      bytes: sizes.bytes,
      gzipBytes: sizes.gzipBytes,
      messages: snapshot.messageSummary,
    })
  })
}

/* -------------------------------------------------------------------------- */
/* 插件                                                                        */
/* -------------------------------------------------------------------------- */

export default {
  id: "dataforge-context-recorder",
  server: async ({ directory, worktree, project }): Promise<Hooks> => {
    const mode = recordMode()
    runtime = {
      mode,
      project: {
        directory: directory ?? "",
        worktree: worktree ?? "",
        projectID: (project as { id?: string } | undefined)?.id ?? null,
      },
    }
    // 关闭时不注册任何钩子，连 tool.definition 也不落盘。
    if (mode === "off") return {}

    return {
      "experimental.chat.system.transform": async (input, output) => {
        try {
          const record: SystemRecord = {
            at: nowIso(),
            model: pickModel(input?.model),
            system: Array.isArray(output?.system) ? [...output.system] : [],
          }
          latestSystem = record
          if (input?.sessionID) ensureSession(input.sessionID).system = record
        } catch (error) {
          warnOnce(error)
        }
      },

      "chat.params": async (input, output) => {
        try {
          const sessionID = input?.sessionID
          if (!sessionID) return
          const state = ensureSession(sessionID)
          if (input.agent) state.agent = input.agent
          const userMessageID = input?.message?.id
          if (!userMessageID) return
          state.paramsByMessage.set(userMessageID, {
            at: nowIso(),
            userMessageID,
            agent: input.agent ?? state.agent ?? "unknown",
            model: pickModel(input.model),
            provider: pickProvider(input.provider),
            values: {
              temperature: output?.temperature ?? null,
              topP: output?.topP ?? null,
              topK: output?.topK ?? null,
              maxOutputTokens: output?.maxOutputTokens ?? null,
              options: redact(output?.options ?? {}),
            },
          })
          pruneMap(state.paramsByMessage)
          if (state.messages?.userMessageID === userMessageID) scheduleFlush(sessionID)
        } catch (error) {
          warnOnce(error)
        }
      },

      "chat.headers": async (input, output) => {
        try {
          const sessionID = input?.sessionID
          const userMessageID = input?.message?.id
          if (!sessionID || !userMessageID) return
          const state = ensureSession(sessionID)
          state.headersByMessage.set(userMessageID, {
            at: nowIso(),
            userMessageID,
            headers: redactHeaders(output?.headers),
          })
          pruneMap(state.headersByMessage)
          if (state.messages?.userMessageID === userMessageID) scheduleFlush(sessionID)
        } catch (error) {
          warnOnce(error)
        }
      },

      "experimental.chat.messages.transform": async (_input, output) => {
        try {
          const rows = (output?.messages ?? []) as unknown as MessageRow[]
          if (rows.length === 0) return
          const sessionID = sessionIdOf(rows)
          if (!sessionID) return

          const lastUser = lastOf(rows, (row) => row.info?.role === "user")
          const lastAssistant = lastOf(rows, (row) => row.info?.role === "assistant")
          const agent =
            (typeof lastUser?.info?.agent === "string" ? lastUser.info.agent : undefined) ??
            (typeof lastAssistant?.info?.mode === "string" ? lastAssistant.info.mode : undefined)

          const modelHint =
            lastAssistant?.info?.providerID || lastAssistant?.info?.modelID
              ? { providerID: lastAssistant.info.providerID ?? null, modelID: lastAssistant.info.modelID ?? null }
              : lastUser?.info?.model ?? undefined

          const state = ensureSession(sessionID)
          if (agent) state.agent = agent
          // 上一步还没落盘就来了下一步（工具极快 + 短轮询窗口）：先强制落上一步，
          // 否则 state.messages 被覆盖会丢整步。
          if (state.messages) flushSession(sessionID)
          state.messages = {
            at: nowIso(),
            rows,
            userMessageID: typeof lastUser?.info?.id === "string" ? lastUser.info.id : undefined,
            agent,
            modelHint,
          }
          scheduleFlush(sessionID)
        } catch (error) {
          warnOnce(error)
        }
      },

      "tool.definition": async (input, output) => {
        try {
          const toolID = typeof input?.toolID === "string" ? input.toolID : ""
          if (!toolID) return
          noteToolDefinition(toolID)
          const description = typeof output?.description === "string" ? output.description : ""
          const parameters = output?.parameters ?? null
          const hash = sha256(`${description}\u0000${safeStringify(parameters)}`)
          if (toolDefinitions.get(toolID)?.hash === hash) return
          const at = nowIso()
          toolDefinitions.set(toolID, { hash, at })
          toolRegistryHashCache = null
          enqueueGlobal(async () => {
            await appendJsonl(toolDefinitionsPath(), {
              schema: CONTEXT_SCHEMA,
              kind: "tool-definition",
              at,
              toolID,
              hash,
              description,
              parameters,
            })
          })
        } catch (error) {
          warnOnce(error)
        }
      },

      "tool.execute.after": async (input, output) => {
        try {
          const sessionID = input?.sessionID
          if (!sessionID) return
          const state = sessions.get(sessionID)
          const agent = state?.agent ?? null
          if (!isRecordable(sessionID, agent)) return

          const at = nowIso()
          const directory = sessionDirectory(sessionID)
          const file = path.join(directory, toolFileName(at, input.callID, input.tool))
          const payload = {
            schema: CONTEXT_SCHEMA,
            kind: "tool",
            at,
            sessionID,
            agent,
            callID: input.callID ?? null,
            tool: input.tool ?? null,
            args: input.args ?? null,
            title: output?.title ?? null,
            output: output?.output ?? "",
            metadata: output?.metadata ?? null,
          }
          enqueue(sessionID, async () => {
            const sizes = await writeGzipFile(file, payload)
            await appendJsonl(path.join(directory, "index.jsonl"), {
              at,
              kind: "tool",
              sessionID,
              agent,
              callID: input.callID ?? null,
              tool: input.tool ?? null,
              file: relativeName(directory, file),
              bytes: sizes.bytes,
              gzipBytes: sizes.gzipBytes,
            })
          })
        } catch (error) {
          warnOnce(error)
        }
      },

      "experimental.text.complete": async (input, output) => {
        try {
          const sessionID = input?.sessionID
          if (!sessionID) return
          const state = sessions.get(sessionID)
          const agent = state?.agent ?? null
          if (!isRecordable(sessionID, agent)) return

          const at = nowIso()
          const directory = sessionDirectory(sessionID)
          const file = path.join(directory, textFileName(at, input.messageID, input.partID))
          const payload = {
            schema: CONTEXT_SCHEMA,
            kind: "text",
            at,
            sessionID,
            agent,
            messageID: input.messageID ?? null,
            partID: input.partID ?? null,
            text: output?.text ?? "",
          }
          enqueue(sessionID, async () => {
            const sizes = await writeGzipFile(file, payload)
            await appendJsonl(path.join(directory, "index.jsonl"), {
              at,
              kind: "text",
              sessionID,
              agent,
              messageID: input.messageID ?? null,
              partID: input.partID ?? null,
              file: relativeName(directory, file),
              bytes: sizes.bytes,
              gzipBytes: sizes.gzipBytes,
            })
          })
        } catch (error) {
          warnOnce(error)
        }
      },

      "experimental.session.compacting": async (input, output) => {
        try {
          const sessionID = input?.sessionID
          if (!sessionID) return
          const state = sessions.get(sessionID)
          const agent = state?.agent ?? null
          if (!isRecordable(sessionID, agent)) return

          const at = nowIso()
          const directory = sessionDirectory(sessionID)
          const file = path.join(directory, "compaction", `compaction-${timestamp(at)}.json.gz`)
          const payload = {
            schema: CONTEXT_SCHEMA,
            kind: "compaction",
            at,
            sessionID,
            agent,
            context: output?.context ?? [],
            prompt: output?.prompt ?? null,
          }
          enqueue(sessionID, async () => {
            const sizes = await writeGzipFile(file, payload)
            await appendJsonl(path.join(directory, "index.jsonl"), {
              at,
              kind: "compaction",
              sessionID,
              agent,
              file: relativeName(directory, file),
              bytes: sizes.bytes,
              gzipBytes: sizes.gzipBytes,
            })
          })
        } catch (error) {
          warnOnce(error)
        }
      },

      event: async ({ event }) => {
        try {
          if (!event || typeof event.type !== "string") return
          const properties = (event as { properties?: Record<string, unknown> }).properties ?? {}

          if (event.type === "session.created" || event.type === "session.updated") {
            rememberSessionInfo(properties.info)
            return
          }

          if (event.type === "message.updated") {
            const info = properties.info as
              | {
                  id?: string
                  sessionID?: string
                  role?: string
                  mode?: string
                  finish?: string
                  error?: unknown
                  time?: { completed?: number }
                }
              | undefined
            if (!info || info.role !== "assistant") return
            if (!info.time?.completed && !info.finish && !info.error) return
            const sessionID = info.sessionID
            if (!sessionID) return
            const state = sessions.get(sessionID)
            const agent = state?.agent ?? info.mode ?? null
            if (!isRecordable(sessionID, agent)) return

            const key = `${info.id ?? ""}:${info.time?.completed ?? ""}`
            if (recordedMessages.has(key)) return
            remember(recordedMessages, key)

            const at = nowIso()
            const directory = sessionDirectory(sessionID)
            const file = path.join(directory, messageFileName(at, info.id))
            const payload = {
              schema: CONTEXT_SCHEMA,
              kind: "assistant-message",
              at,
              sessionID,
              agent,
              message: info,
            }
            enqueue(sessionID, async () => {
              const sizes = await writeGzipFile(file, payload)
              await appendJsonl(path.join(directory, "index.jsonl"), {
                at,
                kind: "assistant-message",
                sessionID,
                agent,
                messageID: info.id ?? null,
                finish: info.finish ?? null,
                file: relativeName(directory, file),
                bytes: sizes.bytes,
                gzipBytes: sizes.gzipBytes,
              })
            })
            return
          }

          if (event.type === "message.part.updated") {
            const part = properties.part as
              | {
                  id?: string
                  sessionID?: string
                  messageID?: string
                  type?: string
                  time?: { start?: number; end?: number }
                  state?: { status?: string }
                }
              | undefined
            if (!part || typeof part !== "object" || typeof part.type !== "string") return
            // 只记录「完成态」：文本/推理看 time.end，工具看 state.status。
            // 工具抛错时 tool.execute.after 不会触发，错误输出只能从 part 补。
            const status =
              part.type === "tool"
                ? part.state?.status
                : part.type === "text" || part.type === "reasoning"
                  ? typeof part.time?.end === "number"
                    ? "completed"
                    : undefined
                  : undefined
            if (status !== "completed" && status !== "error") return
            const sessionID = typeof part.sessionID === "string" ? part.sessionID : ""
            if (!sessionID) return
            const state = sessions.get(sessionID)
            const agent = state?.agent ?? null
            if (!isRecordable(sessionID, agent)) return

            const key = `${part.id ?? ""}:${part.type}:${status}:${part.time?.end ?? ""}`
            if (recordedParts.has(key)) return
            remember(recordedParts, key)

            const at = nowIso()
            const directory = sessionDirectory(sessionID)
            const file = path.join(directory, partFileName(at, part.messageID, part.id, part.type))
            const payload = {
              schema: CONTEXT_SCHEMA,
              kind: "part",
              at,
              sessionID,
              agent,
              messageID: part.messageID ?? null,
              status,
              part,
            }
            enqueue(sessionID, async () => {
              const sizes = await writeGzipFile(file, payload)
              await appendJsonl(path.join(directory, "index.jsonl"), {
                at,
                kind: "part",
                sessionID,
                agent,
                messageID: part.messageID ?? null,
                partID: part.id ?? null,
                partType: part.type ?? null,
                status,
                file: relativeName(directory, file),
                bytes: sizes.bytes,
                gzipBytes: sizes.gzipBytes,
              })
            })
            return
          }

          if (event.type === "session.idle") {
            const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : ""
            if (!sessionID) return
            const state = sessions.get(sessionID)
            if (state) {
              if (state.timer) {
                clearTimeout(state.timer)
                state.timer = undefined
              }
              // 轮次结束时兜底落一步：避免 params 始终未到达时数据留在内存。
              flushSession(sessionID)
            }
            sessions.delete(sessionID)
          }
        } catch (error) {
          warnOnce(error)
        }
      },

      dispose: async () => {
        for (const [sessionID, state] of sessions) {
          if (state.timer) clearTimeout(state.timer)
          if (state.messages) flushSession(sessionID)
        }
        sessions.clear()
        // best-effort：最多等 2s，避免退出时无限挂起。
        await Promise.race([
          Promise.all([...sessionQueues.values(), globalQueue]),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2_000)
            unrefTimer(timer)
          }),
        ])
      },
    }
  },
} satisfies PluginModule
