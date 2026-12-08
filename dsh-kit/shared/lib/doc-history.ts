/**
 * 文档历史版本与差异：为增量更新提供“相对上一版改了什么”的事实。
 *
 * - 版本快照存放在 DATAFORGE_HOME/doc-history/<host>/<key>/vN.md；
 * - 写入/读取/定稿都只读快照，不修改工作区；
 * - 差异按章节 + 标识（assetId / 各类编码）汇总，供智能体与用户查看。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const HISTORY_ROOT = "doc-history"

export interface DocVersionRecord {
  version: number
  hash: string
  bytes: number
  createdAt: string
  file: string
  /** checkpoint=自动写入/读取快照；delivered=正式定稿/提交基线。 */
  kind?: "checkpoint" | "delivered"
  deliveredAt?: string
  runId?: string
}

interface HistoryMeta {
  docPath: string
  workspace: string
  versions: DocVersionRecord[]
}

export interface DocContentVersion {
  version: number
  hash: string
  bytes: number
  createdAt: string
  content: string
}

export interface SectionChange {
  no: number
  title?: string
  status: "added" | "removed" | "changed"
  addedLines?: number
  removedLines?: number
  preview?: string
}

export interface DocChangeSummary {
  docPath?: string
  baseVersion: number | null
  currentVersion: number | null
  summary: string
  sections: SectionChange[]
  ids: { added: string[]; removed: string[] }
  stats: {
    beforeBytes: number
    afterBytes: number
    beforeHash: string
    afterHash: string
    addedLines: number
    removedLines: number
  }
}

function hashOf(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex")
}

function home(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

function hostKey(): string {
  const raw = process.env.DATAFORGE_API_HOST?.trim() || "default"
  return raw.replace(/[^0-9A-Za-z._-]/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "default"
}

function docKey(workspace: string, docPath: string): string {
  return crypto.createHash("sha1").update(`${path.resolve(workspace)}::${docPath}`).digest("hex").slice(0, 16)
}

function historyDir(workspace: string, docPath: string): string {
  return path.join(home(), HISTORY_ROOT, hostKey(), docKey(workspace, docPath))
}

function readMeta(dir: string): HistoryMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as HistoryMeta
    if (!parsed || !Array.isArray(parsed.versions)) return null
    return parsed
  } catch {
    return null
  }
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}

function writeMeta(dir: string, meta: HistoryMeta): void {
  fs.mkdirSync(dir, { recursive: true })
  writeAtomic(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2))
}

/** 读取快照正文；文件缺失返回 null。 */
function readVersionContent(dir: string, record: DocVersionRecord): string | null {
  try {
    return fs.readFileSync(path.join(dir, record.file), "utf8")
  } catch {
    return null
  }
}

/**
 * 记录一版文档；内容与最近一版相同则不新增版本。
 * 返回当前内容对应的版本信息（content 为该版本正文）。
 */
export function recordDocVersion(input: {
  workspace: string
  docPath: string
  content: string
  kind?: "checkpoint" | "delivered"
  runId?: string
  /** 与 Markdown 同版本保存的结构化需求模型；序列化为 vN.json。 */
  requirementModel?: unknown
}): DocContentVersion {
  const dir = historyDir(input.workspace, input.docPath)
  const meta = readMeta(dir) ?? { docPath: input.docPath, workspace: path.resolve(input.workspace), versions: [] }
  const hash = hashOf(input.content)
  const latest = meta.versions[meta.versions.length - 1]
  const kind = input.kind ?? "checkpoint"
  const deliveredAt = kind === "delivered" ? new Date().toISOString() : undefined
  if (input.requirementModel !== undefined) {
    const versionForModel = latest?.hash === hash ? latest.version : (latest?.version ?? 0) + 1
    writeAtomic(path.join(dir, `v${versionForModel}.json`), `${JSON.stringify(input.requirementModel, null, 2)}\n`)
  }
  if (latest && latest.hash === hash) {
    if (kind === "delivered" && latest.kind !== "delivered") {
      latest.kind = "delivered"
      latest.deliveredAt = deliveredAt
      if (input.runId) latest.runId = input.runId
      writeMeta(dir, meta)
    }
    return { ...latest, content: input.content }
  }
  const version = (latest?.version ?? 0) + 1
  const createdAt = new Date().toISOString()
  const file = `v${version}.md`
  fs.mkdirSync(dir, { recursive: true })
  writeAtomic(path.join(dir, file), input.content)
  meta.docPath = input.docPath
  meta.workspace = path.resolve(input.workspace)
  const record: DocVersionRecord = {
    version,
    hash,
    bytes: Buffer.byteLength(input.content),
    createdAt,
    file,
    kind,
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
  }
  meta.versions.push(record)
  writeMeta(dir, meta)
  return { ...record, content: input.content }
}

/** 把指定 hash 的已有快照标记为正式交付；找不到时由调用方决定是否记录当前稿。 */
export function markDocDelivered(input: {
  workspace: string
  docPath: string
  hash: string
  runId?: string
}): DocContentVersion | null {
  const dir = historyDir(input.workspace, input.docPath)
  const meta = readMeta(dir)
  if (!meta) return null
  const normalized = input.hash.replace(/^sha256:/, "")
  const record = [...meta.versions].reverse().find((item) => item.hash === normalized)
  if (!record) return null
  record.kind = "delivered"
  record.deliveredAt ??= new Date().toISOString()
  if (input.runId) record.runId = input.runId
  writeMeta(dir, meta)
  const content = readVersionContent(dir, record)
  return content === null ? null : { ...record, content }
}

/** 没有历史时把当前内容登记为基线；已有历史则不动。 */
export function ensureDocBaseline(input: {
  workspace: string
  docPath: string
  content: string
}): DocContentVersion {
  const dir = historyDir(input.workspace, input.docPath)
  const meta = readMeta(dir)
  if (meta && meta.versions.length > 0) {
    const latest = meta.versions[meta.versions.length - 1]
    const content = readVersionContent(dir, latest)
    return { ...latest, content: content ?? "" }
  }
  return recordDocVersion(input)
}

/**
 * 找到最近一版与当前 hash 不同的历史版本。
 * baseline=delivered 只取正式交付基线；旧 meta 无 kind 时不能把中间稿冒充交付，
 * 因此返回 null。baseline=any 保留给“相对上一稿”的修复 diff 和增量编码。
 */
export function latestDistinctVersion(input: {
  workspace: string
  docPath: string
  hash: string
  baseline?: "any" | "delivered"
}): DocContentVersion | null {
  const dir = historyDir(input.workspace, input.docPath)
  const meta = readMeta(dir)
  if (!meta) return null
  for (let index = meta.versions.length - 1; index >= 0; index -= 1) {
    const record = meta.versions[index]
    if (record.hash === input.hash) continue
    if (input.baseline === "delivered" && record.kind !== "delivered") continue
    const content = readVersionContent(dir, record)
    if (content === null) continue
    return { ...record, content }
  }
  return null
}

/** 章节切片：`## N.`；子编号 `## 8.1` 不切新章。 */
function chaptersOf(document: string): Map<number, { title: string; body: string }> {
  const re = /^##\s*(\d+)\.(?!\d)\s*([^\n]*)$/gm
  const marks: Array<{ no: number; title: string; start: number; bodyStart: number }> = []
  for (const match of document.matchAll(re)) {
    const start = match.index ?? 0
    marks.push({ no: Number(match[1]), title: match[2].trim(), start, bodyStart: start + match[0].length })
  }
  const result = new Map<number, { title: string; body: string }>()
  for (let index = 0; index < marks.length; index += 1) {
    const current = marks[index]
    if (result.has(current.no)) continue
    const end = index + 1 < marks.length ? marks[index + 1].start : document.length
    result.set(current.no, { title: current.title, body: document.slice(current.bodyStart, end).trim() })
  }
  return result
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
}

function lineStats(before: string, after: string): { added: number; removed: number; preview: string[] } {
  const beforeLines = nonEmptyLines(before)
  const afterLines = nonEmptyLines(after)
  const counts = new Map<string, number>()
  for (const line of beforeLines) counts.set(line, (counts.get(line) ?? 0) + 1)
  const addedLines: string[] = []
  for (const line of afterLines) {
    const remaining = counts.get(line) ?? 0
    if (remaining > 0) counts.set(line, remaining - 1)
    else addedLines.push(line)
  }
  const removedLines: string[] = []
  for (const [line, count] of counts) {
    for (let index = 0; index < count; index += 1) removedLines.push(line)
  }
  const preview = (addedLines.length > 0 ? addedLines : removedLines)
    .slice(0, 3)
    .map((line) => (line.length > 100 ? `${line.slice(0, 100)}…` : line))
  return { added: addedLines.length, removed: removedLines.length, preview }
}

const ASSET_ID_RE = /\b(?:table|metric|bdomain|term|field|bentity|brelation):[A-Za-z0-9_./-]+/g
const LABELED_CODE_RE =
  /(?:指标编码|清洗规则编码|质检规则编码|规则编码|实体编码|关系编码|业务域编码|术语编码)\s*[:：]\s*`?([A-Za-z][A-Za-z0-9_.:-]*)`?/g
const TABLE_FIRST_CELL_RE = /^\s*\|\s*`?([A-Za-z][A-Za-z0-9_.:-]*)`?\s*\|/gm

/** 提取文档中所有稳定标识：assetId、各类编码、指标/规则/设计表首列编码。 */
export function documentIdsOf(document: string): Set<string> {
  const ids = new Set<string>()
  for (const match of document.matchAll(ASSET_ID_RE)) ids.add(match[0])
  for (const match of document.matchAll(LABELED_CODE_RE)) {
    if (match[1]) ids.add(match[1])
  }
  // 只把第 5/6/7 章的指标/规则编码与第 8 章的目标表名视为稳定 ID；
  // 第 1~4 章的 Q01/A1/RM-01 等是编辑编号，允许随需求澄清增删。
  const chapters = chaptersOf(document)
  for (const no of [5, 6, 7, 8]) {
    const body = chapters.get(no)?.body
    if (!body) continue
    for (const match of body.matchAll(TABLE_FIRST_CELL_RE)) {
      const token = match[1]
      if (!token || token.length < 2) continue
      if (!/[0-9_:.-]/.test(token) && !token.includes("_")) continue
      ids.add(token)
    }
  }
  return ids
}

/** 对比两版文档：章节变更、标识增删、行级统计。 */
export function diffDocuments(before: string, after: string, options: { docPath?: string } = {}): DocChangeSummary {
  const beforeChapters = chaptersOf(before)
  const afterChapters = chaptersOf(after)
  const sections: SectionChange[] = []
  const allNumbers = [...new Set([...beforeChapters.keys(), ...afterChapters.keys()])].sort((a, b) => a - b)
  let addedLines = 0
  let removedLines = 0
  for (const no of allNumbers) {
    const previous = beforeChapters.get(no)
    const next = afterChapters.get(no)
    if (!previous && next) {
      const stats = lineStats("", next.body)
      addedLines += stats.added
      sections.push({ no, title: next.title, status: "added", addedLines: stats.added, preview: stats.preview })
      continue
    }
    if (previous && !next) {
      const stats = lineStats(previous.body, "")
      removedLines += stats.removed
      sections.push({ no, title: previous.title, status: "removed", removedLines: stats.removed, preview: stats.preview })
      continue
    }
    if (previous && next && previous.body !== next.body) {
      const stats = lineStats(previous.body, next.body)
      addedLines += stats.added
      removedLines += stats.removed
      sections.push({
        no,
        title: next.title,
        status: "changed",
        addedLines: stats.added,
        removedLines: stats.removed,
        preview: stats.preview,
      })
    }
  }

  const beforeIds = documentIdsOf(before)
  const afterIds = documentIdsOf(after)
  const ids = {
    added: [...afterIds].filter((id) => !beforeIds.has(id)).sort(),
    removed: [...beforeIds].filter((id) => !afterIds.has(id)).sort(),
  }
  const sectionText =
    sections.length > 0 ? `${sections.map((section) => `第 ${section.no} 章`).join("、")}有变更` : "无章节级变更"
  const idText =
    ids.added.length > 0 || ids.removed.length > 0
      ? `；标识新增 ${ids.added.length} 个、移除 ${ids.removed.length} 个`
      : ""
  const created = !before.trim() && Boolean(after.trim())
  return {
    ...(options.docPath ? { docPath: options.docPath } : {}),
    baseVersion: null,
    currentVersion: null,
    summary: `${created ? "新建文档" : ""}${created ? "；" : ""}${sectionText}；新增 ${addedLines} 行、删除 ${removedLines} 行${idText}`,
    sections,
    ids,
    stats: {
      beforeBytes: Buffer.byteLength(before),
      afterBytes: Buffer.byteLength(after),
      beforeHash: hashOf(before),
      afterHash: hashOf(after),
      addedLines,
      removedLines,
    },
  }
}

/**
 * 相对历史版本生成变更摘要；没有历史时视为新建文档。
 * recordCurrent=true 时把当前内容登记为新版本（finalize 使用）。
 */
export function summarizeAgainstHistory(input: {
  workspace: string
  docPath: string
  content: string
  recordCurrent?: boolean
  /** delivered=true 时，changes 相对上次正式交付，并把当前稿标记为交付。 */
  delivered?: boolean
  runId?: string
  requirementModel?: unknown
}): { baseVersion: number | null; currentVersion: number | null; changes: DocChangeSummary } {
  const currentHash = hashOf(input.content)
  const previous = latestDistinctVersion({
    workspace: input.workspace,
    docPath: input.docPath,
    hash: currentHash,
    baseline: input.delivered ? "delivered" : "any",
  })
  const current = input.recordCurrent
    ? recordDocVersion({
        workspace: input.workspace,
        docPath: input.docPath,
        content: input.content,
        kind: input.delivered ? "delivered" : "checkpoint",
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.requirementModel !== undefined ? { requirementModel: input.requirementModel } : {}),
      })
    : null
  const changes = diffDocuments(previous?.content ?? "", input.content, { docPath: input.docPath })
  changes.baseVersion = previous?.version ?? null
  changes.currentVersion = current?.version ?? null
  return { baseVersion: changes.baseVersion, currentVersion: changes.currentVersion, changes }
}
