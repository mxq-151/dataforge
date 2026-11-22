/**
 * 跨 kit 运行协议（Phase 4）。
 *
 * 只统一“怎么派发、怎么回传、怎么交接”，不碰任何领域语义：
 * - ContextPacket：主 agent → 子代理的派发载荷；
 * - ChildResult：子代理 → 主 agent 的摘要回传（全文留在 artifacts/evidence 指向的文件）；
 * - Handoff：跨 kit 的只读线索，固定落在 `<stateDir>/runs/<runId>/handoff/<from>.json`。
 *
 * 所有结构都保留 schemaVersion 与 extras；旧调用方不传新字段也能工作。
 */
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "./io"

export const PROTOCOL_SCHEMA_VERSION = 1
export const DEFAULT_HANDOFF_BYTES = 64 * 1024

export type ContextPacket = {
  schemaVersion: number
  runId?: string
  objective?: string
  scopePath?: string
  capabilitiesPath?: string
  evidencePaths?: string[]
  target?: unknown
  timeRange?: unknown
  constraints?: string[]
  budget?: Record<string, number>
  returnContract?: ReturnContract
  extras?: Record<string, unknown>
}

export type ReturnContract = {
  format: "child-result-json"
  summaryMaxLines?: number
  requiredFields?: string[]
  extras?: Record<string, unknown>
}

export type ContextPacketInput = Omit<ContextPacket, "schemaVersion"> & { schemaVersion?: number }

/** 组装派发载荷；只补 schemaVersion，不替调用方猜字段。 */
export function contextPacket(input: ContextPacketInput): ContextPacket {
  return { ...input, schemaVersion: input.schemaVersion ?? PROTOCOL_SCHEMA_VERSION }
}

export type ChildStatus = "ok" | "partial" | "failed" | "blocked"

export type ChildResult = {
  schemaVersion: number
  status: ChildStatus
  summary: string
  evidenceRefs: string[]
  artifacts: string[]
  gaps: string[]
  budgetSpent: Record<string, number>
  needs: string[]
  extras?: Record<string, unknown>
}

export type ChildResultInput = Omit<ChildResult, "schemaVersion" | "evidenceRefs" | "artifacts" | "gaps" | "budgetSpent" | "needs"> &
  Partial<Pick<ChildResult, "schemaVersion" | "evidenceRefs" | "artifacts" | "gaps" | "budgetSpent" | "needs">>

/** 组装子代理回传；数组缺省为空，避免调用方为了形状写一堆 []。 */
export function childResult(input: ChildResultInput): ChildResult {
  return {
    schemaVersion: input.schemaVersion ?? PROTOCOL_SCHEMA_VERSION,
    status: input.status,
    summary: input.summary,
    evidenceRefs: input.evidenceRefs ?? [],
    artifacts: input.artifacts ?? [],
    gaps: input.gaps ?? [],
    budgetSpent: input.budgetSpent ?? {},
    needs: input.needs ?? [],
    ...(input.extras ? { extras: input.extras } : {}),
  }
}

const CHILD_STATUS: ChildStatus[] = ["ok", "partial", "failed", "blocked"]

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

function numberRecord(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === "number" && Number.isFinite(item)) out[key] = item
  }
  return out
}

/** 宽松解析：旧子代理只回摘要文本时返回 null，由调用方回退到文本解读。 */
export function normalizeChildResult(raw: unknown): ChildResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  const status = CHILD_STATUS.includes(data.status as ChildStatus) ? (data.status as ChildStatus) : null
  if (!status) return null
  return {
    schemaVersion: typeof data.schemaVersion === "number" ? data.schemaVersion : PROTOCOL_SCHEMA_VERSION,
    status,
    summary: typeof data.summary === "string" ? data.summary : "",
    evidenceRefs: stringList(data.evidenceRefs),
    artifacts: stringList(data.artifacts),
    gaps: stringList(data.gaps),
    budgetSpent: numberRecord(data.budgetSpent),
    needs: stringList(data.needs),
    ...(data.extras && typeof data.extras === "object" && !Array.isArray(data.extras)
      ? { extras: data.extras as Record<string, unknown> }
      : {}),
  }
}

// ── Handoff ──────────────────────────────────────────────────────────────

export type HandoffDirection = { from: string; to: string }

export class ProtocolError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "ProtocolError"
    this.code = code
  }
}

const SAFE_TOKEN = /^[A-Za-z0-9._-]+$/

export function assertSafeToken(value: string, field: string): string {
  if (!value || !SAFE_TOKEN.test(value) || value === "." || value === "..") {
    throw new ProtocolError("HANDOFF_INVALID", `${field} 含非法字符：${value || "(空)"}`)
  }
  return value
}

export function handoffDir(root: string, stateDir: string, runId: string): string {
  assertSafeToken(runId, "runId")
  return path.join(root, stateDir, "runs", runId, "handoff")
}

export function handoffFile(root: string, stateDir: string, runId: string, from: string): string {
  assertSafeToken(from, "from")
  return path.join(handoffDir(root, stateDir, runId), `${from}.json`)
}

export function assertHandoffDirection(direction: HandoffDirection, allowed: HandoffDirection[]): void {
  const hit = allowed.some((item) => item.from === direction.from && item.to === direction.to)
  if (!hit) {
    throw new ProtocolError(
      "HANDOFF_DIRECTION",
      `不允许的 handoff 方向：${direction.from} → ${direction.to}（允许：${
        allowed.map((item) => `${item.from}→${item.to}`).join("、") || "（空）"
      }）`,
    )
  }
}

export type WriteHandoffInput = {
  root: string
  stateDir: string
  runId: string
  from: string
  to: string
  payload: unknown
  allowed: HandoffDirection[]
  maxBytes?: number
  extras?: Record<string, unknown>
}

export type HandoffFile = { path: string; bytes: number; schemaVersion: number; direction: HandoffDirection }

/**
 * 写交接包：固定路径 + 方向白名单 + 大小上限。
 * payload 顶层会被展开，保持旧 reader 仍能读 `verdict/gaps` 等扁平字段。
 */
export function writeHandoff(input: WriteHandoffInput): HandoffFile {
  const direction = { from: input.from, to: input.to }
  assertHandoffDirection(direction, input.allowed)
  const dir = handoffDir(input.root, input.stateDir, input.runId)
  const file = handoffFile(input.root, input.stateDir, input.runId, input.from)
  const maxBytes = Math.max(1024, Math.trunc(input.maxBytes ?? DEFAULT_HANDOFF_BYTES))
  const payload =
    input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
      ? (input.payload as Record<string, unknown>)
      : { value: input.payload }
  const envelope = {
    ...payload,
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    runId: input.runId,
    from: input.from,
    to: input.to,
    fromEngine: input.from,
    usage: "lead-only",
    createdAt: nowIso(),
    ...(input.extras ? { extras: input.extras } : {}),
  }
  const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8")
  if (bytes > maxBytes) {
    throw new ProtocolError(
      "HANDOFF_TOO_LARGE",
      `handoff 超过 ${maxBytes} 字节（实际 ${bytes}）；请裁剪为摘要，全文留在证据文件里`,
    )
  }
  fs.mkdirSync(dir, { recursive: true })
  writeJsonAtomic(file, envelope)
  return { path: path.relative(input.root, file), bytes, schemaVersion: PROTOCOL_SCHEMA_VERSION, direction }
}

export type ReadHandoffInput = {
  root: string
  stateDir: string
  runId: string
  from: string
  to: string
  allowed: HandoffDirection[]
  maxBytes?: number
}

export type HandoffContent = {
  path: string
  bytes: number
  data: Record<string, unknown>
  direction: HandoffDirection
}

/** 读交接包：先校验方向与路径，再校验大小；任何一步失败都不返回内容。 */
export function readHandoffFile(input: ReadHandoffInput): HandoffContent {
  const direction = { from: input.from, to: input.to }
  assertHandoffDirection(direction, input.allowed)
  const file = handoffFile(input.root, input.stateDir, input.runId, input.from)
  const dir = handoffDir(input.root, input.stateDir, input.runId)
  const resolved = path.resolve(file)
  if (!resolved.startsWith(`${path.resolve(dir)}${path.sep}`)) {
    throw new ProtocolError("HANDOFF_DIRECTION", "handoff 路径越界")
  }
  if (!fs.existsSync(resolved)) {
    throw new ProtocolError("HANDOFF_MISSING", `未找到 handoff：${path.relative(input.root, resolved)}`)
  }
  const bytes = fs.statSync(resolved).size
  const maxBytes = Math.max(1024, Math.trunc(input.maxBytes ?? DEFAULT_HANDOFF_BYTES))
  if (bytes > maxBytes) {
    throw new ProtocolError("HANDOFF_TOO_LARGE", `handoff 文件过大（${bytes} 字节，上限 ${maxBytes}）`)
  }
  const data = readJson<Record<string, unknown>>(resolved)
  if (!data) throw new ProtocolError("HANDOFF_INVALID", "handoff 不是合法 JSON 对象")
  return { path: path.relative(input.root, resolved), bytes, data, direction }
}
