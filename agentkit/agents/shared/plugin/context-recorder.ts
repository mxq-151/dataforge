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
import { Plugin } from "@opencode/plugin"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gzip } from "node:zlib"
import { resolveSessionDirectory } from "../lib/opencode"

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
/* v2 运行时状态                                                               */
/* -------------------------------------------------------------------------- */

type ProjectInfo = { directory: string; worktree: string; projectID: string | null }
type RecorderRuntime = { mode: RecordMode; project: ProjectInfo }

const knownSessions = new Set<string>()
const sessionAgents = new Map<string, string>()
const sessionMeta = new Map<string, SessionMeta>()
let runtime: RecorderRuntime = {
  mode: "agentkit",
  project: { directory: "", worktree: "", projectID: null },
}
let warnCount = 0

export function toolDefinitionsPath(): string {
  return path.join(contextRoot(), "tool-definitions.jsonl")
}

type SessionMeta = {
  parentID: string | null
  directory: string | null
  title: string | null
  version: string | null
  createdAt: number | null
}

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

const sessionQueues = new Map<string, Promise<void>>()
let globalQueue: Promise<void> = Promise.resolve()

function enqueue(sessionID: string, task: () => Promise<void>): void {
  const previous = sessionQueues.get(sessionID) ?? Promise.resolve()
  const next = previous.then(task, task).catch((error) => warnOnce(error))
  sessionQueues.set(sessionID, next)
}

function enqueueGlobal(task: () => Promise<void>): void {
  globalQueue = globalQueue.then(task, task).catch((error) => warnOnce(error))
}

function rememberSessionInfo(raw: unknown): void {
  if (!raw || typeof raw !== "object") return
  const record = raw as Record<string, unknown>
  const id = typeof record.id === "string" ? record.id : typeof record.sessionID === "string" ? record.sessionID : ""
  if (!id) return
  const time = (record.time && typeof record.time === "object" ? record.time : {}) as Record<string, unknown>
  const location = (record.location && typeof record.location === "object" ? record.location : {}) as Record<string, unknown>
  sessionMeta.set(id, {
    parentID: typeof record.parentID === "string" ? record.parentID : null,
    directory: typeof location.directory === "string" ? location.directory : typeof record.directory === "string" ? record.directory : null,
    title: typeof record.title === "string" ? record.title : null,
    version: typeof record.version === "string" ? record.version : null,
    createdAt: typeof time.created === "number" ? time.created : null,
  })
  if (sessionMeta.size > 200) {
    const first = sessionMeta.keys().next().value
    if (typeof first === "string") sessionMeta.delete(first)
  }
}

function isRecordable(sessionID: string, agent?: string | null): boolean {
  if (runtime.mode === "off") return false
  if (runtime.mode === "all") return true
  if (isAgentkitAgent(agent)) return true
  if (agent && isAgentkitAgent(sessionAgents.get(sessionID))) return true
  if (knownSessions.has(sessionID)) return true
  try {
    return fs.existsSync(sessionDirectory(sessionID))
  } catch {
    return false
  }
}

function noteAgent(sessionID: string, agent?: string | null): void {
  if (agent && typeof agent === "string") sessionAgents.set(sessionID, agent)
  if (isAgentkitAgent(agent) || knownSessions.has(sessionID)) knownSessions.add(sessionID)
}

let seqBySession = new Map<string, number>()

function nextSeq(sessionID: string): number {
  let seq = seqBySession.get(sessionID)
  if (seq === undefined) {
    let max = 0
    try {
      for (const name of fs.readdirSync(sessionDirectory(sessionID))) {
        const match = /^step-(\d+)-/.exec(name)
        if (match) max = Math.max(max, Number(match[1]))
      }
    } catch {
      /* 目录不存在：从 1 开始 */
    }
    seq = max
  }
  seq += 1
  seqBySession.set(sessionID, seq)
  return seq
}

function requestSummary(messages: readonly unknown[]): Record<string, unknown> {
  const roles: Record<string, number> = {}
  const contentTypes: Record<string, number> = {}
  let toolCalls = 0
  for (const message of messages) {
    if (!message || typeof message !== "object") continue
    const record = message as Record<string, unknown>
    const role = typeof record.role === "string" ? record.role : "unknown"
    roles[role] = (roles[role] ?? 0) + 1
    const content = Array.isArray(record.content) ? record.content : []
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      const type = typeof (part as Record<string, unknown>).type === "string" ? String((part as Record<string, unknown>).type) : "unknown"
      contentTypes[type] = (contentTypes[type] ?? 0) + 1
      if (type === "tool" || type === "tool-call") toolCalls += 1
    }
  }
  return { total: messages.length, roles, contentTypes, toolCalls }
}

/* 工具定义：v2 没有 tool.definition 钩子，改从 session.context.tools 与 tool.list() 记录。 */
const toolDefinitions = new Map<string, { hash: string; at: string }>()
let toolRegistryHashCache: string | null = null
let toolsetGeneration = 0
let lastToolsetAt = 0
let generationTools = new Set<string>()
const TOOLSET_GAP_MS = 3_000

function noteToolDefinition(name: string, description: string, input: unknown): void {
  const atMs = Date.now()
  if (atMs - lastToolsetAt > TOOLSET_GAP_MS) {
    toolsetGeneration += 1
    generationTools = new Set()
  }
  lastToolsetAt = atMs
  generationTools.add(name)
  const hash = sha256(`${description}\u0000${safeStringify(input)}`)
  if (toolDefinitions.get(name)?.hash === hash) return
  const at = nowIso()
  toolDefinitions.set(name, { hash, at })
  toolRegistryHashCache = null
  enqueueGlobal(async () => {
    await appendJsonl(toolDefinitionsPath(), {
      schema: CONTEXT_SCHEMA,
      kind: "tool-definition",
      at,
      toolID: name,
      hash,
      description,
      parameters: input,
      source: "session.context.tools",
    })
  })
}

function recordToolset(tools: unknown): void {
  if (!tools || typeof tools !== "object") return
  for (const [name, definition] of Object.entries(tools as Record<string, unknown>)) {
    const record = definition && typeof definition === "object" ? (definition as Record<string, unknown>) : {}
    noteToolDefinition(
      name,
      typeof record.description === "string" ? record.description : "",
      record.input ?? record.parameters ?? null,
    )
  }
}

function toolRegistryInfo(): { ref: string; count: number; sha256: string } {
  if (toolRegistryHashCache === null) {
    const entries = [...toolDefinitions.entries()].sort(([a], [b]) => a.localeCompare(b))
    toolRegistryHashCache = sha256(entries.map(([id, entry]) => `${id}:${entry.hash}`).join("\n"))
  }
  return { ref: toolDefinitionsPath(), count: toolDefinitions.size, sha256: toolRegistryHashCache }
}

function toolsetInfo(): { generation: number; toolIDs: string[] } {
  return { generation: toolsetGeneration, toolIDs: [...generationTools].sort() }
}

type RecordEnvelope = {
  sessionID: string
  agent?: string | null
  at: string
  kind: string
  file: string
  payload: Record<string, unknown>
  index?: Record<string, unknown>
}

function writeRecord(envelope: RecordEnvelope): void {
  const directory = sessionDirectory(envelope.sessionID)
  const file = path.join(directory, envelope.file)
  enqueue(envelope.sessionID, async () => {
    const sizes = await writeGzipFile(file, envelope.payload)
    await appendJsonl(path.join(directory, "index.jsonl"), {
      schema: CONTEXT_SCHEMA,
      at: envelope.at,
      kind: envelope.kind,
      sessionID: envelope.sessionID,
      agent: envelope.agent ?? null,
      file: relativeName(directory, file),
      bytes: sizes.bytes,
      gzipBytes: sizes.gzipBytes,
      ...(envelope.index ?? {}),
    })
  })
}

function recordContext(input: {
  sessionID: string
  agent: string
  model: unknown
  kind: string
  system: unknown
  messages: unknown
  tools: unknown
}): void {
  const sessionID = input.sessionID
  noteAgent(sessionID, input.agent)
  if (!isRecordable(sessionID, input.agent)) return
  recordToolset(input.tools)
  const at = nowIso()
  const seq = nextSeq(sessionID)
  const file = snapshotFileName(seq, at)
  const messages = Array.isArray(input.messages) ? input.messages : []
  writeRecord({
    sessionID,
    agent: input.agent,
    at,
    kind: "step",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "step",
      at,
      seq,
      sessionID,
      session: sessionMeta.get(sessionID) ?? null,
      agent: input.agent,
      requestKind: input.kind,
      userMessageID: null,
      model: input.model,
      provider: null,
      project: runtime.project,
      system: input.system,
      messages,
      messageSummary: requestSummary(messages),
      tools: input.tools,
      toolDefinitions: toolRegistryInfo(),
      toolsetApprox: toolsetInfo(),
      fieldSources: {
        system: "session.context.system",
        messages: "session.context.messages",
        tools: "session.context.tools",
        params: null,
        headers: "model.request/http.request（独立文件）",
      },
    },
    index: { seq, messages: requestSummary(messages) },
  })
}

function recordToolAfter(input: {
  tool: string
  sessionID: string
  agent: string
  messageID: string
  id: string
  input: unknown
  status: "completed" | "error"
  result?: unknown
  error?: unknown
}): void {
  noteAgent(input.sessionID, input.agent)
  if (!isRecordable(input.sessionID, input.agent)) return
  const at = nowIso()
  const file = toolFileName(at, input.id, input.tool)
  writeRecord({
    sessionID: input.sessionID,
    agent: input.agent,
    at,
    kind: "tool",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "tool",
      at,
      sessionID: input.sessionID,
      agent: input.agent,
      messageID: input.messageID,
      callID: input.id,
      tool: input.tool,
      args: input.input ?? null,
      status: input.status,
      result: input.status === "completed" ? input.result ?? null : null,
      error: input.status === "error" ? input.error ?? null : null,
    },
    index: { callID: input.id, tool: input.tool, status: input.status },
  })
}

function recordModelRequest(input: {
  sessionID: string
  agent: string
  model: unknown
  kind: string
  baseURL?: string
  headers: Record<string, string>
}): void {
  noteAgent(input.sessionID, input.agent)
  if (!isRecordable(input.sessionID, input.agent)) return
  const at = nowIso()
  const file = `model-requests/model-${timestamp(at)}-${safeToken(input.kind, "request")}.json.gz`
  writeRecord({
    sessionID: input.sessionID,
    agent: input.agent,
    at,
    kind: "model-request",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "model-request",
      at,
      sessionID: input.sessionID,
      agent: input.agent,
      model: input.model,
      requestKind: input.kind,
      baseURL: input.baseURL ?? null,
      headers: redactHeaders(input.headers),
    },
  })
}

async function recordHttpRequest(input: {
  sessionID: string
  agent: string
  model: unknown
  kind: string
  request: Request
}): Promise<void> {
  noteAgent(input.sessionID, input.agent)
  if (!isRecordable(input.sessionID, input.agent)) return
  let body: string | null = null
  let bodyJson: unknown = null
  try {
    body = await input.request.clone().text()
    try {
      bodyJson = body ? JSON.parse(body) : null
    } catch {
      bodyJson = null
    }
  } catch {
    body = null
  }
  const at = nowIso()
  const file = `http/http-request-${timestamp(at)}.json.gz`
  const headers: Record<string, string> = {}
  input.request.headers.forEach((value, key) => { headers[key] = value })
  writeRecord({
    sessionID: input.sessionID,
    agent: input.agent,
    at,
    kind: "http-request",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "http-request",
      at,
      sessionID: input.sessionID,
      agent: input.agent,
      model: input.model,
      requestKind: input.kind,
      method: input.request.method,
      url: input.request.url,
      headers: redactHeaders(headers),
      body,
      bodyJson,
      bodyNote: body === null ? "请求体无法读取（可能为流式请求）" : null,
    },
  })
}

function recordHttpResponse(input: {
  sessionID: string
  agent: string
  model: unknown
  kind: string
  response: Response
}): void {
  noteAgent(input.sessionID, input.agent)
  if (!isRecordable(input.sessionID, input.agent)) return
  const at = nowIso()
  const file = `http/http-response-${timestamp(at)}.json.gz`
  const headers: Record<string, string> = {}
  input.response.headers.forEach((value, key) => { headers[key] = value })
  writeRecord({
    sessionID: input.sessionID,
    agent: input.agent,
    at,
    kind: "http-response",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "http-response",
      at,
      sessionID: input.sessionID,
      agent: input.agent,
      model: input.model,
      requestKind: input.kind,
      status: input.response.status,
      statusText: input.response.statusText,
      headers: redactHeaders(headers),
      body: null,
      bodyNote: "响应体可能是 SSE 流；插件不消费、不缓存，避免阻塞或改变模型响应。",
    },
  })
}

function recordCompaction(input: {
  sessionID: string
  agent: string
  result?: unknown
  system: unknown
  messages: unknown
  tools: unknown
}): void {
  noteAgent(input.sessionID, input.agent)
  if (!isRecordable(input.sessionID, input.agent)) return
  const at = nowIso()
  const file = path.join("compaction", `compaction-${timestamp(at)}.json.gz`)
  writeRecord({
    sessionID: input.sessionID,
    agent: input.agent,
    at,
    kind: "compaction",
    file,
    payload: {
      schema: CONTEXT_SCHEMA,
      kind: "compaction",
      at,
      sessionID: input.sessionID,
      agent: input.agent,
      result: input.result ?? null,
      system: input.system,
      messages: input.messages,
      tools: input.tools,
    },
  })
}

function recordEvent(event: { type: string; data?: Record<string, unknown>; id?: string }): void {
  const data = event.data ?? {}
  if (event.type === "session.created" || event.type === "session.renamed" || event.type === "session.moved") {
    rememberSessionInfo({ ...data, id: data.sessionID ?? data.id })
    return
  }
  if (event.type === "session.idle") {
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    if (sessionID) sessionAgents.delete(sessionID)
    return
  }
  if (event.type === "session.step.ended") {
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    if (!sessionID) return
    const agent = sessionAgents.get(sessionID) ?? null
    if (!isRecordable(sessionID, agent)) return
    const at = nowIso()
    const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null
    const file = path.join("messages", `message-${timestamp(at)}-${safeToken(messageID, "msg")}.json.gz`)
    writeRecord({
      sessionID,
      agent,
      at,
      kind: "assistant-message",
      file,
      payload: {
        schema: CONTEXT_SCHEMA,
        kind: "assistant-message",
        at,
        sessionID,
        agent,
        messageID,
        // v2 session.step.ended 直接携带 finish/cost/tokens；不是旧 message.updated 行。
        step: data,
      },
      index: { messageID, finish: data.finish ?? null },
    })
    return
  }
  if (
    event.type === "session.text.ended" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted" ||
    event.type === "session.execution.succeeded"
  ) {
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    if (!sessionID) return
    const agent = sessionAgents.get(sessionID) ?? null
    if (!isRecordable(sessionID, agent)) return
    const at = nowIso()
    const messageID = typeof data.assistantMessageID === "string"
      ? data.assistantMessageID
      : typeof data.messageID === "string" ? data.messageID : null
    if (event.type === "session.text.ended") {
      const file = textFileName(at, messageID, typeof data.partID === "string" ? data.partID : null)
      writeRecord({
        sessionID,
        agent,
        at,
        kind: "text",
        file,
        payload: { schema: CONTEXT_SCHEMA, kind: "text", at, sessionID, agent, messageID, event: data },
        index: { messageID },
      })
    } else {
      const file = `events/${safeToken(event.type, "event")}-${timestamp(at)}.json.gz`
      writeRecord({
        sessionID,
        agent,
        at,
        kind: "session-event",
        file,
        payload: { schema: CONTEXT_SCHEMA, kind: "session-event", at, sessionID, agent, event: data },
        index: { eventType: event.type },
      })
    }
  }
}

async function consumeEvents(ctx: Parameters<typeof resolveSessionDirectory>[0], signal: AbortSignal): Promise<void> {
  let failures = 0
  while (!signal.aborted) {
    try {
      const stream = ctx.event.subscribe({
        signal,
        types: [
          "session.created",
          "session.renamed",
          "session.moved",
          "session.idle",
          "session.step.ended",
          "session.text.ended",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.execution.succeeded",
        ],
      } as never) as AsyncIterable<{ type: string; data?: Record<string, unknown> }>
      failures = 0
      for await (const event of stream) {
        try {
          recordEvent(event)
        } catch (error) {
          warnOnce(error)
        }
      }
    } catch (error) {
      if (signal.aborted) return
      failures += 1
      if (failures <= 2) warnOnce(error)
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000)
      unrefTimer(timer)
      signal.addEventListener("abort", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    })
  }
}

export default Plugin.define({
  id: "dataforge-context-recorder",
  async setup(ctx) {
    const mode = recordMode()
    runtime = {
      mode,
      project: {
        directory: ctx.location?.directory ?? "",
        worktree: ctx.location?.directory ?? "",
        projectID: ctx.location?.project?.id ? String(ctx.location.project.id) : null,
      },
    }
    if (mode === "off") return

    const cleanups: Array<() => Promise<void> | void> = []
    const sessionHook = async (name: string, callback: (input: never) => Promise<void> | void): Promise<void> => {
      try {
        const registration = await ctx.session.hook(name as never, callback as never)
        cleanups.push(() => registration.dispose())
      } catch (error) {
        warnOnce(error)
      }
    }
    const toolHook = async (name: string, callback: (input: never) => Promise<void> | void): Promise<void> => {
      try {
        const registration = await ctx.tool.hook(name as never, callback as never)
        cleanups.push(() => registration.dispose())
      } catch (error) {
        warnOnce(error)
      }
    }

    await sessionHook("context", async (input) => {
      try {
        recordContext(input as never)
      } catch (error) {
        warnOnce(error)
      }
    })
    await sessionHook("compaction", async (input) => {
      try {
        recordCompaction(input as never)
      } catch (error) {
        warnOnce(error)
      }
    })
    await sessionHook("model.request", async (input) => {
      try {
        const value = input as unknown as {
          sessionID: string; agent: string; model: unknown; kind: string; baseURL?: string; headers?: Record<string, string>
        }
        recordModelRequest({ ...value, headers: value.headers ?? {} })
      } catch (error) {
        warnOnce(error)
      }
    })
    await sessionHook("http.request", async (input) => {
      try {
        const value = input as unknown as {
          sessionID: string; agent: string; model: unknown; kind: string; request: Request
        }
        // 请求体可能是流式内容：后台 clone/read，绝不让记录器延迟或阻断模型请求。
        void recordHttpRequest(value).catch((error) => warnOnce(error))
      } catch (error) {
        warnOnce(error)
      }
    })
    await sessionHook("http.response", async (input) => {
      try {
        recordHttpResponse(input as never)
      } catch (error) {
        warnOnce(error)
      }
    })
    await toolHook("execute.after", async (input) => {
      try {
        recordToolAfter(input as never)
      } catch (error) {
        warnOnce(error)
      }
    })

    const abort = new AbortController()
    const eventLoop = consumeEvents(ctx, abort.signal)
    cleanups.push(() => abort.abort())

    return async () => {
      for (const cleanup of cleanups) {
        try {
          await cleanup()
        } catch {
          /* dispose best-effort */
        }
      }
      await Promise.race([
        Promise.all([eventLoop, ...sessionQueues.values(), globalQueue]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000)
          unrefTimer(timer)
        }),
      ])
    }
  },
})
