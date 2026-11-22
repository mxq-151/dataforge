/**
 * 设计文档评审（G3.5）：章节索引、评审意见、陈旧判定与 Gate 放行条件。
 *
 * 事实源仍是契约：章节只记录“锚定了契约的哪些表/字段/指标”，不存正文，
 * 也不把文档切成独立章节文件。批准后契约发生结构性变更时，只有覆盖了被改
 * 字段/属性的章节变 stale，并给出该章 diff 供重审。
 *
 * 结构性变更白名单：
 * - 增删表、增删字段；
 * - 改主键（grain）或分区；
 * - 改字段类型；
 * - 改指标绑定；
 * - 改分层或域归属。
 * 改描述、示例、负责人、纯格式化不进入锚定哈希，因此不会触发 stale。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { nowIso, readJson } from "../../shared/lib/io"
import {
  CODES,
  DESIGN_DOC_FILES,
  REPORTS_DIR,
  contractPath,
  metricsPath,
  reqSpecPath,
  runDir,
} from "./constants"
import { loadContract, readMetricsFile, tableByFqn } from "./contract"
import type { Contract, ContractTable, Finding } from "./schema"

export const DOCS_CHAPTERS_FILE = "docs_chapters.json"
export const DOCS_REVIEW_FILE = "docs_review.json"

export const CHAPTER_STATUSES = ["draft", "reviewing", "approved", "stale"] as const
export type ChapterStatus = (typeof CHAPTER_STATUSES)[number]

export const REVIEW_SEVERITIES = ["blocker", "major", "minor", "info"] as const
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number]

export const CLOSE_RESOLUTIONS = ["contract", "render", "no-change"] as const
export type CloseResolution = (typeof CLOSE_RESOLUTIONS)[number]

/** 同一章连续自动重审失败的上限；达到后升级为需要人决策，自动流程不再自行批准。 */
export const AUTO_REVIEW_MAX_ATTEMPTS = 3

const DESIGN_DOC = DESIGN_DOC_FILES[1]
const TRACE_DOC = DESIGN_DOC_FILES[0]
const DICTIONARY_DOC = DESIGN_DOC_FILES[3]

export class ReviewError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "ReviewError"
    this.code = code
  }
}

export type ChapterAnchor = {
  tables: string[]
  fields: string[]
  metrics: string[]
}

type ChapterMode = "layer" | "domain" | "naming" | "table"

type TableSnapshot = {
  fqn: string
  layer?: string
  domain?: string
  partition?: { columns: string[]; type: string }
  grain?: string[]
  columns?: Array<{ name: string; type: string; partition: boolean; binding?: string; metrics: string[] }>
}

type MetricSnapshot = {
  metric_code: string
  output_table: string
  output_columns: string[]
}

type ChapterSnapshot = {
  mode: ChapterMode
  tables: TableSnapshot[]
  fields?: string[]
  metrics: MetricSnapshot[]
}

export type ChapterDiff = {
  tablesAdded: string[]
  tablesRemoved: string[]
  fieldsAdded: string[]
  fieldsRemoved: string[]
  typeChanges: Array<{ field: string; from: string; to: string }>
  partitionChanges: Array<{ table: string; from: string; to: string }>
  grainChanges: Array<{ table: string; from: string; to: string }>
  layerChanges: Array<{ table: string; from: string; to: string }>
  domainChanges: Array<{ table: string; from: string; to: string }>
  metricChanges: Array<{ metric: string; from: string; to: string }>
}

export type ChapterStale = {
  detectedAt: string
  previousHash: string
  currentHash: string
  diff: ChapterDiff
  summary: string[]
}

export type ApprovalSource = "auto" | "manual"

export type DesignCheck = {
  id: string
  label: string
  passed: boolean
  detail: string
}

export type AutoReviewState = {
  attempts: number
  maxAttempts: number
  lastAt: string | null
  lastResult: "passed" | "failed" | "escalated" | null
  escalatedAt: string | null
  escalationReason: string | null
}

export type ChapterRecord = {
  key: string
  doc: string
  chapter: string
  mode: ChapterMode
  anchor: ChapterAnchor
  status: ChapterStatus
  contentSha: string | null
  anchorHash: string
  approvedHash: string | null
  approvedSnapshot: ChapterSnapshot | null
  approvedAt: string | null
  approvedBy: string | null
  /** auto：确定性检查通过后自动批准；manual：人确认或人推翻后批准；null：未批准。 */
  approvalSource: ApprovalSource | null
  approvalChecks: DesignCheck[] | null
  approvalRationale: string | null
  approvalDurationMs: number | null
  stale: ChapterStale | null
  /** 自动重审状态：失败次数、上限、是否已升级为需人决策。 */
  autoReview: AutoReviewState
  updatedAt: string
}

export type ChapterIndex = {
  schemaVersion: 1
  runId: string
  generatedAt: string
  contractSha256: string | null
  chapters: ChapterRecord[]
}

export type ReviewFinding = {
  id: string
  doc: string
  chapter: string
  anchor: ChapterAnchor
  severity: ReviewSeverity
  comment: string
  status: "open" | "closed"
  resolution?: CloseResolution
  note?: string
  /** 提意见时的章节内容哈希；重渲染后内容变化，自动复审可作废旧意见。 */
  chapterContentSha?: string | null
  /** 由自动复审作废（非人工关闭），用于审计区分。 */
  supersededByAuto?: boolean
  createdAt: string
  createdBy: string
  closedAt?: string
  closedBy?: string
}

export type ReviewFile = {
  schemaVersion: 1
  runId: string
  updatedAt: string
  findings: ReviewFinding[]
}

export type ChapterSpec = {
  doc: string
  chapter: string
  mode: ChapterMode
  tables: ContractTable[]
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex")
}

function sha256File(file: string): string | null {
  if (!fs.existsSync(file)) return null
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function sortStrings(values: string[]): string[] {
  return [...values].sort()
}

/** 稳定序列化：对象键与数组统一排序，保证同一结构总是同一哈希。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`
  }
  return JSON.stringify(value ?? null)
}

function tableFieldNames(table: ContractTable): string[] {
  return table.columns.map((column) => column.fqn.split(".").pop() as string)
}

function metricBound(table: ContractTable, contract: Contract): boolean {
  if (table.columns.some((column) => (column.metric_codes ?? []).length > 0)) return true
  return (contract.metrics ?? []).some((metric) => metric.output_table === table.fqn)
}

function isTempTable(table: ContractTable): boolean {
  const name = table.fqn.split(".")[2] ?? ""
  return name.startsWith("tmp_")
}

function isCrossDomain(table: ContractTable, contract: Contract): boolean {
  for (const source of table.sources) {
    const sourceTable = tableByFqn(contract, source)
    if (sourceTable && sourceTable.domain !== table.domain) return true
  }
  return false
}

/** 逐章审：带指标绑定或跨域的非临时表；其余（中间表/临时表）按层批量。 */
function isIndividualTable(table: ContractTable, contract: Contract): boolean {
  if (isTempTable(table)) return false
  return metricBound(table, contract) || isCrossDomain(table, contract)
}

export function chapterSpecsFor(contract: Contract): ChapterSpec[] {
  const specs: ChapterSpec[] = [
    { doc: DESIGN_DOC, chapter: "分层", mode: "layer", tables: contract.tables },
    { doc: DESIGN_DOC, chapter: "域划分", mode: "domain", tables: contract.tables },
    { doc: DESIGN_DOC, chapter: "命名规则", mode: "naming", tables: contract.tables },
  ]

  const individual = contract.tables.filter((table) => isIndividualTable(table, contract))
  for (const table of individual) {
    specs.push({ doc: DICTIONARY_DOC, chapter: table.fqn, mode: "table", tables: [table] })
  }

  const layers = [...new Set(contract.tables.filter((table) => !isIndividualTable(table, contract)).map((table) => table.layer))].sort()
  for (const layer of layers) {
    const tables = contract.tables.filter((table) => table.layer === layer && !isIndividualTable(table, contract))
    if (tables.length > 0) specs.push({ doc: DICTIONARY_DOC, chapter: `layer:${layer}`, mode: "table", tables })
  }
  return specs
}

export function chapterKey(doc: string, chapter: string): string {
  return `${doc}#${chapter}`
}

function anchorOf(spec: ChapterSpec): ChapterAnchor {
  const tables = spec.tables.map((table) => table.fqn)
  const fields = spec.mode === "naming" || spec.mode === "table" ? spec.tables.flatMap((table) => table.columns.map((column) => column.fqn)) : []
  const metrics = spec.mode === "naming" || spec.mode === "layer" || spec.mode === "domain" ? [] : spec.tables.flatMap(metricCodesOf)
  return { tables: sortStrings(tables), fields: sortStrings(fields), metrics: sortStrings([...new Set(metrics)]) }
}

function metricCodesOf(table: ContractTable): string[] {
  return table.columns.flatMap((column) => column.metric_codes ?? [])
}

function tableSnapshot(mode: ChapterMode, table: ContractTable): TableSnapshot {
  if (mode === "layer") return { fqn: table.fqn, layer: table.layer }
  if (mode === "domain") return { fqn: table.fqn, domain: table.domain }
  if (mode === "naming") return { fqn: table.fqn }
  return {
    fqn: table.fqn,
    layer: table.layer,
    domain: table.domain,
    partition: { columns: sortStrings(table.partition_spec.columns), type: table.partition_spec.type },
    grain: sortStrings(table.grain),
    columns: table.columns
      .map((column) => ({
        name: column.fqn.split(".").pop() as string,
        type: column.type,
        partition: Boolean(column.partition),
        binding: column.binding,
        metrics: sortStrings(column.metric_codes ?? []),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }
}

function metricSnapshots(spec: ChapterSpec, contract: Contract): MetricSnapshot[] {
  if (spec.mode === "layer" || spec.mode === "domain") return []
  const codes = new Set(spec.tables.flatMap(metricCodesOf))
  return (contract.metrics ?? [])
    .filter((metric) => codes.has(metric.metric_code))
    .map((metric) => ({
      metric_code: metric.metric_code,
      output_table: metric.output_table,
      output_columns: sortStrings(metric.output_columns),
    }))
    .sort((a, b) => a.metric_code.localeCompare(b.metric_code))
}

function snapshotOf(spec: ChapterSpec, contract: Contract): ChapterSnapshot {
  const snapshot: ChapterSnapshot = {
    mode: spec.mode,
    tables: spec.tables.map((table) => tableSnapshot(spec.mode, table)).sort((a, b) => a.fqn.localeCompare(b.fqn)),
    metrics: metricSnapshots(spec, contract),
  }
  if (spec.mode === "naming") {
    snapshot.fields = sortStrings(spec.tables.flatMap((table) => table.columns.map((column) => column.fqn)))
  }
  return snapshot
}

function hashSnapshot(snapshot: ChapterSnapshot): string {
  return sha256Text(canonical(snapshot))
}

function tableSection(doc: string, fqn: string): string | null {
  const lines = doc.split("\n")
  const start = lines.findIndex((line) => line.trim() === `## ${fqn}`)
  if (start < 0) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,2}\s/.test(line))
  return [lines[start], ...(end < 0 ? rest : rest.slice(0, end))].join("\n")
}

function contentShaOf(spec: ChapterSpec, docs: Record<string, string> | null): string | null {
  if (!docs) return null
  if (spec.doc === DESIGN_DOC) {
    const text = docs[DESIGN_DOC]
    return text ? sha256Text(text) : null
  }
  const text = docs[DICTIONARY_DOC]
  if (!text) return null
  const sections = spec.tables.map((table) => tableSection(text, table.fqn)).filter((item): item is string => Boolean(item))
  return sections.length > 0 ? sha256Text(sections.join("\n\n")) : null
}

function diffSnapshots(previous: ChapterSnapshot | null, current: ChapterSnapshot): ChapterDiff {
  const diff: ChapterDiff = {
    tablesAdded: [],
    tablesRemoved: [],
    fieldsAdded: [],
    fieldsRemoved: [],
    typeChanges: [],
    partitionChanges: [],
    grainChanges: [],
    layerChanges: [],
    domainChanges: [],
    metricChanges: [],
  }
  if (!previous) return diff

  const prevTables = new Map(previous.tables.map((table) => [table.fqn, table]))
  const nextTables = new Map(current.tables.map((table) => [table.fqn, table]))
  for (const fqn of nextTables.keys()) if (!prevTables.has(fqn)) diff.tablesAdded.push(fqn)
  for (const fqn of prevTables.keys()) if (!nextTables.has(fqn)) diff.tablesRemoved.push(fqn)

  for (const [fqn, next] of nextTables) {
    const prev = prevTables.get(fqn)
    if (!prev) continue
    if (prev.layer !== next.layer) diff.layerChanges.push({ table: fqn, from: prev.layer ?? "", to: next.layer ?? "" })
    if (prev.domain !== next.domain) diff.domainChanges.push({ table: fqn, from: prev.domain ?? "", to: next.domain ?? "" })
    if (canonical(prev.partition ?? null) !== canonical(next.partition ?? null)) {
      diff.partitionChanges.push({
        table: fqn,
        from: (prev.partition?.columns ?? []).join(","),
        to: (next.partition?.columns ?? []).join(","),
      })
    }
    if (canonical(prev.grain ?? []) !== canonical(next.grain ?? [])) {
      diff.grainChanges.push({ table: fqn, from: (prev.grain ?? []).join(","), to: (next.grain ?? []).join(",") })
    }
    const prevColumns = new Map((prev.columns ?? []).map((column) => [column.name, column]))
    const nextColumns = new Map((next.columns ?? []).map((column) => [column.name, column]))
    for (const [name, column] of nextColumns) {
      const before = prevColumns.get(name)
      if (!before) {
        diff.fieldsAdded.push(`${fqn}.${name}`)
        continue
      }
      if (before.type !== column.type) diff.typeChanges.push({ field: `${fqn}.${name}`, from: before.type, to: column.type })
      if (canonical(before.metrics) !== canonical(column.metrics)) {
        diff.metricChanges.push({
          metric: `${fqn}.${name}`,
          from: before.metrics.join(",") || "(无)",
          to: column.metrics.join(",") || "(无)",
        })
      }
    }
    for (const name of prevColumns.keys()) if (!nextColumns.has(name)) diff.fieldsRemoved.push(`${fqn}.${name}`)
  }

  const prevFields = new Set(previous.fields ?? [])
  const nextFields = new Set(current.fields ?? [])
  for (const field of nextFields) if (!prevFields.has(field) && !diff.fieldsAdded.includes(field)) diff.fieldsAdded.push(field)
  for (const field of prevFields) if (!nextFields.has(field) && !diff.fieldsRemoved.includes(field)) diff.fieldsRemoved.push(field)

  const prevMetrics = new Map(previous.metrics.map((metric) => [metric.metric_code, metric]))
  const nextMetrics = new Map(current.metrics.map((metric) => [metric.metric_code, metric]))
  for (const [code, metric] of nextMetrics) {
    const before = prevMetrics.get(code)
    if (!before) {
      diff.metricChanges.push({ metric: code, from: "(无)", to: metric.output_table })
      continue
    }
    const beforeKey = `${before.output_table}:${before.output_columns.join(",")}`
    const afterKey = `${metric.output_table}:${metric.output_columns.join(",")}`
    if (beforeKey !== afterKey) diff.metricChanges.push({ metric: code, from: beforeKey, to: afterKey })
  }
  for (const code of prevMetrics.keys()) {
    if (!nextMetrics.has(code)) diff.metricChanges.push({ metric: code, from: "已绑定", to: "(已移除)" })
  }

  diff.tablesAdded = sortStrings(diff.tablesAdded)
  diff.tablesRemoved = sortStrings(diff.tablesRemoved)
  diff.fieldsAdded = sortStrings(diff.fieldsAdded)
  diff.fieldsRemoved = sortStrings(diff.fieldsRemoved)
  diff.typeChanges.sort((a, b) => a.field.localeCompare(b.field))
  diff.partitionChanges.sort((a, b) => a.table.localeCompare(b.table))
  diff.grainChanges.sort((a, b) => a.table.localeCompare(b.table))
  diff.layerChanges.sort((a, b) => a.table.localeCompare(b.table))
  diff.domainChanges.sort((a, b) => a.table.localeCompare(b.table))
  diff.metricChanges.sort((a, b) => a.metric.localeCompare(b.metric))
  return diff
}

export function diffSummary(diff: ChapterDiff): string[] {
  const lines: string[] = []
  if (diff.tablesAdded.length) lines.push(`新增表：${diff.tablesAdded.join(", ")}`)
  if (diff.tablesRemoved.length) lines.push(`删除表：${diff.tablesRemoved.join(", ")}`)
  if (diff.fieldsAdded.length) lines.push(`新增字段：${diff.fieldsAdded.join(", ")}`)
  if (diff.fieldsRemoved.length) lines.push(`删除字段：${diff.fieldsRemoved.join(", ")}`)
  for (const item of diff.typeChanges) lines.push(`字段类型：${item.field} ${item.from} -> ${item.to}`)
  for (const item of diff.partitionChanges) lines.push(`分区：${item.table} [${item.from}] -> [${item.to}]`)
  for (const item of diff.grainChanges) lines.push(`主键/粒度：${item.table} [${item.from}] -> [${item.to}]`)
  for (const item of diff.layerChanges) lines.push(`分层：${item.table} ${item.from} -> ${item.to}`)
  for (const item of diff.domainChanges) lines.push(`域划分：${item.table} ${item.from} -> ${item.to}`)
  for (const item of diff.metricChanges) lines.push(`指标绑定：${item.metric} ${item.from} -> ${item.to}`)
  return lines
}

export function chapterIndexPath(root: string, runId: string): string {
  return path.join(runDir(root, runId), REPORTS_DIR, DOCS_CHAPTERS_FILE)
}

export function reviewFilePath(root: string, runId: string): string {
  return path.join(runDir(root, runId), REPORTS_DIR, DOCS_REVIEW_FILE)
}

export function readChapterIndex(root: string, runId: string): ChapterIndex | null {
  const raw = readJson<ChapterIndex>(chapterIndexPath(root, runId))
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.chapters)) return null
  return raw
}

export function writeChapterIndex(root: string, index: ChapterIndex): string {
  const file = chapterIndexPath(root, index.runId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(index, null, 2)}\n`, "utf8")
  return file
}

export function readReviewFile(root: string, runId: string): ReviewFile {
  const raw = readJson<ReviewFile>(reviewFilePath(root, runId))
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.findings)) {
    return { schemaVersion: 1, runId, updatedAt: nowIso(), findings: [] }
  }
  return raw
}

function writeReviewFile(root: string, review: ReviewFile): string {
  const file = reviewFilePath(root, review.runId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(review, null, 2)}\n`, "utf8")
  return file
}

export function readRenderedDocs(root: string): Record<string, string> | null {
  const docs: Record<string, string> = {}
  for (const name of DESIGN_DOC_FILES) {
    const file = path.join(root, "design-docs", name)
    if (!fs.existsSync(file)) return null
    docs[name] = fs.readFileSync(file, "utf8")
  }
  return docs
}

/**
 * 生成章节索引。已有批准记录时：
 * - 锚定哈希未变 -> 保持 approved；
 * - 锚定哈希变化 -> stale，并保留旧快照用于计算该章 diff。
 * 所有状态都由本函数按契约重算，agent 不能直接把章节改成 approved。
 */
export function buildChapterIndex(
  runId: string,
  contract: Contract,
  docs: Record<string, string> | null,
  previous: ChapterIndex | null,
  contractSha256: string | null,
): ChapterIndex {
  const previousByKey = new Map((previous?.chapters ?? []).map((chapter) => [chapter.key, chapter]))
  const now = nowIso()
  const chapters: ChapterRecord[] = []

  for (const spec of chapterSpecsFor(contract)) {
    const key = chapterKey(spec.doc, spec.chapter)
    const snapshot = snapshotOf(spec, contract)
    const anchorHash = hashSnapshot(snapshot)
    const prev = previousByKey.get(key)
    const record: ChapterRecord = {
      key,
      doc: spec.doc,
      chapter: spec.chapter,
      mode: spec.mode,
      anchor: anchorOf(spec),
      status: "draft",
      contentSha: contentShaOf(spec, docs),
      anchorHash,
      approvedHash: prev?.approvedHash ?? null,
      approvedSnapshot: prev?.approvedSnapshot ?? null,
      approvedAt: prev?.approvedAt ?? null,
      approvedBy: prev?.approvedBy ?? null,
      approvalSource: prev?.approvalSource ?? null,
      approvalChecks: prev?.approvalChecks ?? null,
      approvalRationale: prev?.approvalRationale ?? null,
      approvalDurationMs: prev?.approvalDurationMs ?? null,
      stale: null,
      autoReview:
        prev?.autoReview ?? {
          attempts: 0,
          maxAttempts: AUTO_REVIEW_MAX_ATTEMPTS,
          lastAt: null,
          lastResult: null,
          escalatedAt: null,
          escalationReason: null,
        },
      updatedAt: now,
    }

    if (prev) {
      if (prev.status === "approved" || prev.status === "stale") {
        if (record.approvedHash && record.approvedHash !== anchorHash) {
          const diff = diffSnapshots(record.approvedSnapshot, snapshot)
          record.status = "stale"
          record.stale = {
            detectedAt: now,
            previousHash: record.approvedHash,
            currentHash: anchorHash,
            diff,
            summary: diffSummary(diff),
          }
        } else {
          record.status = prev.status
          record.stale = prev.status === "stale" ? prev.stale : null
        }
      } else {
        record.status = prev.status
      }
    }
    chapters.push(record)
  }

  return { schemaVersion: 1, runId, generatedAt: now, contractSha256, chapters }
}

export type SubmitFindingInput = {
  doc: string
  chapter: string
  anchor?: ChapterAnchor
  severity: ReviewSeverity
  comment: string
}

export type SubmitResult = {
  added: ReviewFinding[]
  open: number
  chapters: Array<{ key: string; status: ChapterStatus }>
}

/** submit：把评审意见按章落成 finding；可由人或评审子代理提出，但无人可自行关闭。 */
export function submitFindings(
  root: string,
  runId: string,
  input: { reviewer?: string; findings: SubmitFindingInput[] },
): SubmitResult {
  if (!input.findings || input.findings.length === 0) {
    throw new ReviewError(CODES.STATE_INVALID, "submit 至少需要一条 finding")
  }
  const index = readChapterIndex(root, runId)
  if (!index) {
    throw new ReviewError(CODES.DESIGN_REVIEW_INDEX, `缺少章节索引 ${DOCS_CHAPTERS_FILE}，请先执行 dw_docs action=render`)
  }
  const chapterByKey = new Map(index.chapters.map((chapter) => [chapter.key, chapter]))
  const review = readReviewFile(root, runId)
  const createdBy = input.reviewer?.trim() || "human"
  let seq = review.findings.reduce((max, finding) => Math.max(max, Number(finding.id.replace(/^F/, "")) || 0), 0)
  const added: ReviewFinding[] = []

  for (const item of input.findings) {
    const key = chapterKey(item.doc, item.chapter)
    const chapter = chapterByKey.get(key)
    if (!chapter) {
      throw new ReviewError(CODES.DESIGN_REVIEW_CHAPTER, `章不存在：${key}；可用章：${[...chapterByKey.keys()].join(", ")}`)
    }
    if (!item.comment?.trim()) {
      throw new ReviewError(CODES.STATE_INVALID, `章 ${key} 的 finding 缺少 comment`)
    }
    seq += 1
    const finding: ReviewFinding = {
      id: `F${String(seq).padStart(3, "0")}`,
      doc: item.doc,
      chapter: item.chapter,
      anchor: item.anchor ?? chapter.anchor,
      severity: item.severity,
      comment: item.comment.trim(),
      status: "open",
      chapterContentSha: chapter.contentSha,
      createdAt: nowIso(),
      createdBy,
    }
    review.findings.push(finding)
    added.push(finding)
    if (chapter.status === "approved" || chapter.status === "draft") chapter.status = "reviewing"
    chapter.updatedAt = nowIso()
  }

  review.updatedAt = nowIso()
  writeReviewFile(root, review)
  writeChapterIndex(root, index)
  return {
    added,
    open: review.findings.filter((finding) => finding.status === "open").length,
    chapters: index.chapters.map((chapter) => ({ key: chapter.key, status: chapter.status })),
  }
}

export type CloseResult = {
  closed: ReviewFinding[]
  approved: Array<{ key: string; approvedHash: string; source: ApprovalSource }>
  open: number
}

/**
 * close：人工介入入口。
 * - 关闭 finding 必须带 confirmedBy（agent 不得自行标已解决）；
 * - 批准章节可带 confirmedBy，记录为 manual；不传时按人工确认处理并记 approver=manual。
 * 默认无人值守路径使用 action=auto，不依赖本函数。
 */
export function closeReview(
  root: string,
  runId: string,
  input: {
    confirmedBy?: string
    findingIds?: string[]
    chapters?: string[]
    resolution?: CloseResolution
    note?: string
  },
): CloseResult {
  const confirmedBy = input.confirmedBy?.trim()
  const findingIds = input.findingIds ?? []
  const chapterKeys = input.chapters ?? []
  if (findingIds.length > 0 && !confirmedBy) {
    throw new ReviewError(CODES.STATE_INVALID, "close finding 必须带 confirmedBy（人的确认）")
  }
  if (findingIds.length === 0 && chapterKeys.length === 0) {
    throw new ReviewError(CODES.STATE_INVALID, "close 需要 findingIds 或 chapters")
  }
  const review = readReviewFile(root, runId)
  const index = readChapterIndex(root, runId)
  if (!index) {
    throw new ReviewError(CODES.DESIGN_REVIEW_INDEX, `缺少章节索引 ${DOCS_CHAPTERS_FILE}`)
  }

  const closed: ReviewFinding[] = []
  if (findingIds.length > 0) {
    if (!input.resolution) throw new ReviewError(CODES.STATE_INVALID, "close finding 必须给出 resolution")
    if (input.resolution === "no-change" && !input.note?.trim()) {
      throw new ReviewError(CODES.STATE_INVALID, "resolution=no-change 必须在 note 说明理由")
    }
    for (const id of findingIds) {
      const finding = review.findings.find((item) => item.id === id)
      if (!finding) throw new ReviewError(CODES.DESIGN_REVIEW_FINDING, `finding 不存在：${id}`)
      if (finding.status === "closed") continue
      finding.status = "closed"
      finding.resolution = input.resolution
      finding.note = input.note?.trim() || undefined
      finding.closedAt = nowIso()
      finding.closedBy = confirmedBy ?? "manual"
      closed.push(finding)
    }
  }

  const approved: Array<{ key: string; approvedHash: string }> = []
  if (chapterKeys.length > 0) {
    const contractRead = loadContract(root, runId)
    if (!contractRead.contract) {
      throw new ReviewError(CODES.CONTRACT_SCHEMA, "契约不存在，不能批准章节")
    }
    const contractSha = sha256File(contractPath(root, runId))
    const manifest = readJson<{ contractSha256: string | null }>(
      path.join(runDir(root, runId), REPORTS_DIR, "docs_render.json"),
    )
    if (!manifest) {
      throw new ReviewError(CODES.DESIGN_REVIEW_INDEX, "缺少文档渲染清单 docs_render.json，请先重新渲染")
    }
    if (manifest.contractSha256 !== contractSha) {
      throw new ReviewError(CODES.DESIGN_REVIEW_INDEX, "文档未随当前契约重渲染，不能批准章节")
    }
    const docs = readRenderedDocs(root)
    const current = buildChapterIndex(runId, contractRead.contract, docs, null, contractSha)
    const currentByKey = new Map(current.chapters.map((chapter) => [chapter.key, chapter]))
    const chapterByKey = new Map(index.chapters.map((chapter) => [chapter.key, chapter]))

    for (const key of chapterKeys) {
      const chapter = chapterByKey.get(key)
      if (!chapter) throw new ReviewError(CODES.DESIGN_REVIEW_CHAPTER, `章不存在：${key}`)
      const open = review.findings.filter(
        (finding) =>
          finding.status === "open" &&
          chapterKey(finding.doc, finding.chapter) === key &&
          (finding.severity === "blocker" || finding.severity === "major"),
      )
      if (open.length > 0) {
        throw new ReviewError(CODES.DESIGN_REVIEW_FINDING, `章 ${key} 仍有 ${open.length} 条 open 的 blocker/major，不能批准`)
      }
      const fresh = currentByKey.get(key)
      if (!fresh) throw new ReviewError(CODES.DESIGN_REVIEW_CHAPTER, `章 ${key} 已不在当前契约范围`)
      const spec = chapterSpecsFor(contractRead.contract).find(
        (item) => chapterKey(item.doc, item.chapter) === key,
      )
      if (!spec) throw new ReviewError(CODES.DESIGN_REVIEW_CHAPTER, `章 ${key} 已不在当前契约范围`)
      const snapshot = snapshotOf(spec, contractRead.contract)
      chapter.status = "approved"
      chapter.anchor = anchorOf(spec)
      chapter.anchorHash = hashSnapshot(snapshot)
      chapter.approvedHash = chapter.anchorHash
      chapter.approvedSnapshot = snapshot
      chapter.approvedAt = nowIso()
      chapter.approvedBy = confirmedBy ?? "manual"
      chapter.approvalSource = "manual"
      chapter.approvalChecks = null
      chapter.approvalRationale = "人工确认（close chapters）"
      chapter.approvalDurationMs = null
      chapter.stale = null
      // 人工确认可以解除“自动重审超限”的升级状态，但保留历史尝试次数供审计。
      chapter.autoReview = {
        ...chapter.autoReview,
        maxAttempts: chapter.autoReview.maxAttempts || AUTO_REVIEW_MAX_ATTEMPTS,
        lastAt: nowIso(),
        lastResult: "passed",
        escalatedAt: null,
        escalationReason: null,
      }
      chapter.updatedAt = nowIso()
      approved.push({ key, approvedHash: chapter.anchorHash, source: "manual" })
    }
  }

  review.updatedAt = nowIso()
  writeReviewFile(root, review)
  writeChapterIndex(root, index)
  return {
    closed,
    approved,
    open: review.findings.filter((finding) => finding.status === "open").length,
  }
}

function check(id: string, label: string, passed: boolean, detail: string): DesignCheck {
  return { id, label, passed, detail }
}

/** 契约自相矛盾检查：命中即必须停下等人，不能靠自动重试掩盖。 */
function contractConsistencyChecks(contract: Contract, extraMetricCodes: string[] = []): DesignCheck[] {
  const checks: DesignCheck[] = []
  const tableFqns = contract.tables.map((table) => table.fqn)
  const duplicated = tableFqns.filter((fqn, index) => tableFqns.indexOf(fqn) !== index)
  checks.push(
    check(
      "CT01_TABLE_FQN_UNIQUE",
      "表 FQN 唯一",
      duplicated.length === 0,
      duplicated.length === 0 ? `${tableFqns.length} 张表 FQN 唯一` : `重复表 FQN：${[...new Set(duplicated)].join(", ")}`,
    ),
  )

  const missingGrain = contract.tables.filter((table) => table.grain.length === 0).map((table) => table.fqn)
  checks.push(
    check("CT02_GRAIN_REQUIRED", "主键/粒度非空", missingGrain.length === 0, missingGrain.length === 0 ? "全部表已声明 grain" : `缺少 grain：${missingGrain.join(", ")}`),
  )
  const missingPartition = contract.tables.filter((table) => table.partition_spec.columns.length === 0).map((table) => table.fqn)
  checks.push(
    check(
      "CT03_PARTITION_REQUIRED",
      "分区列非空",
      missingPartition.length === 0,
      missingPartition.length === 0 ? "全部表已声明分区列" : `缺少分区列：${missingPartition.join(", ")}`,
    ),
  )

  const duplicateColumns: string[] = []
  const wrongColumns: string[] = []
  for (const table of contract.tables) {
    const names = table.columns.map((column) => column.fqn)
    for (const [index, fqn] of names.entries()) {
      if (names.indexOf(fqn) !== index) duplicateColumns.push(fqn)
      if (!fqn.startsWith(`${table.fqn}.`)) wrongColumns.push(fqn)
    }
  }
  checks.push(
    check(
      "CT04_COLUMN_FQN",
      "字段 FQN 唯一且归属正确",
      duplicateColumns.length === 0 && wrongColumns.length === 0,
      duplicateColumns.length === 0 && wrongColumns.length === 0
        ? "全部字段 FQN 唯一且挂在所属表下"
        : `重复：${[...new Set(duplicateColumns)].join(", ") || "无"}；归属错误：${wrongColumns.join(", ") || "无"}`,
    ),
  )

  const declaredMetrics = new Set([
    ...(contract.metrics ?? []).map((metric) => metric.metric_code),
    ...extraMetricCodes,
  ])
  const contractTableByFqn = new Map(contract.tables.map((table) => [table.fqn, table]))
  const badMetricTable: string[] = []
  const badMetricColumns: string[] = []
  for (const metric of contract.metrics ?? []) {
    const table = contractTableByFqn.get(metric.output_table)
    if (!table) {
      badMetricTable.push(metric.metric_code)
      continue
    }
    const columns = new Set(table.columns.map((column) => column.fqn))
    for (const column of metric.output_columns) if (!columns.has(column)) badMetricColumns.push(`${metric.metric_code}:${column}`)
  }
  checks.push(
    check(
      "CT05_METRIC_OUTPUT",
      "指标绑定指向存在的表/字段",
      badMetricTable.length === 0 && badMetricColumns.length === 0,
      badMetricTable.length === 0 && badMetricColumns.length === 0
        ? `${declaredMetrics.size} 个指标绑定有效`
        : `输出表不存在：${badMetricTable.join(", ") || "无"}；输出列不存在：${badMetricColumns.join(", ") || "无"}`,
    ),
  )

  const undeclared = contract.tables.flatMap((table) =>
    table.columns.flatMap((column) =>
      (column.metric_codes ?? []).filter((code) => !declaredMetrics.has(code)),
    ),
  )
  checks.push(
    check(
      "CT06_METRIC_DECLARED",
      "字段引用的指标已声明",
      undeclared.length === 0,
      undeclared.length === 0 ? "字段引用的指标均可解析" : `未声明指标：${[...new Set(undeclared)].join(", ")}`,
    ),
  )
  return checks
}

function renderFreshnessChecks(root: string, runId: string): DesignCheck[] {
  const manifest = readJson<{
    contractSha256: string | null
    metricsSha256: string | null
    reqSpecSha256: string | null
  }>(path.join(runDir(root, runId), REPORTS_DIR, "docs_render.json"))
  const contractSha = sha256File(contractPath(root, runId))
  const metricsSha = sha256File(metricsPath(root, runId))
  const reqSpecSha = sha256File(reqSpecPath(root, runId))
  if (!manifest) {
    return [check("DC00_RENDER_MANIFEST", "渲染清单存在", false, "缺少 docs_render.json，需要重新渲染")]
  }
  const stale: string[] = []
  if (manifest.contractSha256 !== contractSha) stale.push("contract")
  if (manifest.metricsSha256 !== metricsSha) stale.push("metrics")
  if (manifest.reqSpecSha256 !== reqSpecSha) stale.push("req_spec")
  return [
    check(
      "DC00_RENDER_MANIFEST",
      "文档由当前契约/规格渲染",
      stale.length === 0,
      stale.length === 0 ? "渲染清单与契约、metrics、req_spec 一致" : `需重新渲染：${stale.join(", ")}`,
    ),
  ]
}

function documentCoverageChecks(contract: Contract, docs: Record<string, string> | null): DesignCheck[] {
  if (!docs) {
    return [check("DC01_DOCS_PRESENT", "设计文档齐全", false, "设计文档未完整渲染")]
  }
  const trace = docs[TRACE_DOC] ?? ""
  const design = docs[DESIGN_DOC] ?? ""
  const dictionary = docs[DICTIONARY_DOC] ?? ""
  const checks: DesignCheck[] = []

  const missingTrace = (contract.metrics ?? []).filter(
    (metric) => !trace.includes(metric.metric_code) || !trace.includes(metric.output_table),
  )
  checks.push(
    check(
      "DC02_TRACE_CONSISTENT",
      "00 追溯矩阵与指标绑定一致",
      missingTrace.length === 0,
      missingTrace.length === 0
        ? `${(contract.metrics ?? []).length} 个指标在 00 中可追溯`
        : `00 缺少指标/产出表：${missingTrace.map((metric) => metric.metric_code).join(", ")}`,
    ),
  )

  const missingDesign = contract.tables.filter((table) => !design.includes(table.fqn)).map((table) => table.fqn)
  checks.push(
    check(
      "DC03_DESIGN_COVERS_TABLES",
      "01 覆盖全部契约表",
      missingDesign.length === 0,
      missingDesign.length === 0 ? `${contract.tables.length} 张表均出现在 01` : `01 缺少表：${missingDesign.join(", ")}`,
    ),
  )

  const missingTables: string[] = []
  const missingFields: string[] = []
  for (const table of contract.tables) {
    if (!dictionary.includes(`## ${table.fqn}`)) missingTables.push(table.fqn)
    for (const column of table.columns) if (!dictionary.includes(column.fqn)) missingFields.push(column.fqn)
  }
  checks.push(
    check(
      "DC05_DICTIONARY_COVERAGE",
      "03 数据字典覆盖表与字段",
      missingTables.length === 0 && missingFields.length === 0,
      missingTables.length === 0 && missingFields.length === 0
        ? `${contract.tables.length} 张表、${contract.tables.reduce((sum, table) => sum + table.columns.length, 0)} 个字段均在 03`
        : `缺表：${missingTables.join(", ") || "无"}；缺字段：${missingFields.join(", ") || "无"}`,
    ),
  )
  return checks
}

function chapterEntityChecks(spec: ChapterSpec, contract: Contract, findings: ReviewFinding[]): DesignCheck[] {
  const key = chapterKey(spec.doc, spec.chapter)
  const anchor = anchorOf(spec)
  const contractTableByFqn = new Map(contract.tables.map((table) => [table.fqn, table]))
  const fieldFqns = new Set(contract.tables.flatMap((table) => table.columns.map((column) => column.fqn)))
  const metricCodes = new Set([
    ...(contract.metrics ?? []).map((metric) => metric.metric_code),
    ...contract.tables.flatMap(metricCodesOf),
  ])
  const missingTables = anchor.tables.filter((fqn) => !contractTableByFqn.has(fqn))
  const missingFields = anchor.fields.filter((fqn) => !fieldFqns.has(fqn))
  const missingMetrics = anchor.metrics.filter((code) => !metricCodes.has(code))
  const openBlocking = findings.filter(
    (finding) =>
      finding.status === "open" &&
      chapterKey(finding.doc, finding.chapter) === key &&
      (finding.severity === "blocker" || finding.severity === "major"),
  )
  const needsMetrics = spec.mode === "table" && spec.tables.some((table) => metricCodesOf(table).length > 0)
  return [
    check("CH01_TABLES_EXIST", "锚定表存在", missingTables.length === 0, missingTables.length === 0 ? `${anchor.tables.length} 张表可解析` : `不存在：${missingTables.join(", ")}`),
    check("CH02_FIELDS_EXIST", "锚定字段存在", missingFields.length === 0, missingFields.length === 0 ? `${anchor.fields.length} 个字段可解析` : `不存在：${missingFields.join(", ")}`),
    check("CH03_METRICS_EXIST", "锚定指标存在", missingMetrics.length === 0, missingMetrics.length === 0 ? `${anchor.metrics.length} 个指标可解析` : `不存在：${missingMetrics.join(", ")}`),
    check("CH04_REQUIRED_ANCHOR", "必填锚定非空", anchor.tables.length > 0 && (spec.mode !== "table" || anchor.fields.length > 0), anchor.tables.length > 0 ? "锚定表/字段非空" : "章节未锚定任何表"),
    check(
      "CH05_METRIC_BINDING",
      "指标绑定章锚定指标",
      !needsMetrics || anchor.metrics.length > 0,
      !needsMetrics ? "本章不含指标绑定" : anchor.metrics.length > 0 ? `${anchor.metrics.length} 个指标已锚定` : "含指标绑定的表未锚定指标",
    ),
    check(
      "CH06_NO_OPEN_BLOCKER",
      "无 open 的 blocker/major",
      openBlocking.length === 0,
      openBlocking.length === 0 ? "无阻塞意见" : openBlocking.map((finding) => `${finding.id}[${finding.severity}] ${finding.comment}`).join("；"),
    ),
  ]
}

export type AutoReviewChapterResult = {
  key: string
  status: ChapterStatus
  approved: boolean
  approvalSource: ApprovalSource | null
  escalated: boolean
  attempts: number
  maxAttempts: number
  checks: DesignCheck[]
  reason: string | null
}

export type AutoReviewResult = {
  runId: string
  startedAt: string
  durationMs: number
  maxAttempts: number
  globalChecks: DesignCheck[]
  chapters: AutoReviewChapterResult[]
  approved: string[]
  failed: string[]
  escalated: string[]
  /** 因章节内容变化而自动作废的旧意见数（留痕为 auto-recheck，不算人工关闭）。 */
  supersededFindings: number
  /** true 表示命中必须停下等人的条件（契约自相矛盾/关键实体缺失等）。 */
  stoppedForHuman: boolean
  stopReason: string | null
}

/**
 * 无人值守自动审查：确定性检查通过即自动批准章节，不等待人工确认。
 * - 只有检查全通过才置 approved；模型子代理的 finding 也只能作为阻塞输入。
 * - blocker/major 或文档不一致 -> 记一次失败，交由上游修正后重跑。
 * - 同一章失败达到上限 -> 升级为需人决策，自动流程不再自行批准。
 * - 契约自相矛盾/关键实体缺失 -> 立即停下，不消耗重试次数。
 */
export function autoReviewChapters(
  root: string,
  runId: string,
  options: { maxAttempts?: number; chapters?: string[] } = {},
): AutoReviewResult {
  const startedAt = nowIso()
  const started = Date.now()
  const maxAttempts = options.maxAttempts ?? AUTO_REVIEW_MAX_ATTEMPTS
  const contractRead = loadContract(root, runId)
  if (!contractRead.contract) {
    return {
      runId,
      startedAt,
      durationMs: Date.now() - started,
      maxAttempts,
      globalChecks: [],
      chapters: [],
      approved: [],
      failed: [],
      escalated: [],
      supersededFindings: 0,
      stoppedForHuman: true,
      stopReason: "契约不存在，无法自动审查",
    }
  }
  const contract = contractRead.contract
  const index = readChapterIndex(root, runId)
  if (!index) {
    return {
      runId,
      startedAt,
      durationMs: Date.now() - started,
      maxAttempts,
      globalChecks: [],
      chapters: [],
      approved: [],
      failed: [],
      escalated: [],
      supersededFindings: 0,
      stoppedForHuman: true,
      stopReason: `缺少章节索引 ${DOCS_CHAPTERS_FILE}，请先执行 dw_docs action=render`,
    }
  }

  const metricsRead = readMetricsFile(metricsPath(root, runId))
  const metricCodes = metricsRead.metrics?.metrics.map((metric) => metric.metric_code) ?? []
  const contractChecks = contractConsistencyChecks(contract, metricCodes)
  const contractFailed = contractChecks.filter((item) => !item.passed)
  if (contractFailed.length > 0) {
    const result: AutoReviewResult = {
      runId,
      startedAt,
      durationMs: Date.now() - started,
      maxAttempts,
      globalChecks: contractChecks,
      chapters: index.chapters.map((chapter) => ({
        key: chapter.key,
        status: chapter.status,
        approved: chapter.status === "approved",
        approvalSource: chapter.approvalSource,
        escalated: Boolean(chapter.autoReview.escalatedAt),
        attempts: chapter.autoReview.attempts,
        maxAttempts,
        checks: [],
        reason: "契约自相矛盾，已停止自动审查，需人工决策",
      })),
      approved: [],
      failed: [],
      escalated: [],
      supersededFindings: 0,
      stoppedForHuman: true,
      stopReason: contractFailed.map((item) => `${item.id} ${item.label}：${item.detail}`).join("；"),
    }
    return result
  }

  const docs = readRenderedDocs(root)
  const review = readReviewFile(root, runId)
  const globalChecks = [
    ...contractChecks,
    ...renderFreshnessChecks(root, runId),
    ...documentCoverageChecks(contract, docs),
  ]
  const specByKey = new Map(chapterSpecsFor(contract).map((spec) => [chapterKey(spec.doc, spec.chapter), spec]))
  const targetKeys = options.chapters?.length ? new Set(options.chapters) : null
  const now = nowIso()
  const chapters: AutoReviewChapterResult[] = []
  const approved: string[] = []
  const failed: string[] = []
  const escalated: string[] = []
  let findingsSuperseded = 0

  for (const chapter of index.chapters) {
    const spec = specByKey.get(chapter.key)
    if (!spec) continue
    if (targetKeys && !targetKeys.has(chapter.key)) {
      chapters.push({
        key: chapter.key,
        status: chapter.status,
        approved: chapter.status === "approved",
        approvalSource: chapter.approvalSource,
        escalated: Boolean(chapter.autoReview.escalatedAt),
        attempts: chapter.autoReview.attempts,
        maxAttempts,
        checks: [],
        reason: "不在本次自动审查范围",
      })
      continue
    }
    // 人工结论优先：自动流程不把已人工批准的章改回 auto，也不撤销人工决定。
    if (chapter.status === "approved" && chapter.approvalSource === "manual") {
      chapters.push({
        key: chapter.key,
        status: chapter.status,
        approved: true,
        approvalSource: "manual",
        escalated: false,
        attempts: chapter.autoReview.attempts,
        maxAttempts,
        checks: chapter.approvalChecks ?? [],
        reason: "已由人工确认，自动审查不覆盖人工结论",
      })
      continue
    }
    // 章节内容在重渲染后已变化 -> 旧意见自动作废并触发重新审查（留痕，不冒充人工关闭）。
    for (const finding of review.findings) {
      if (
        finding.status === "open" &&
        chapterKey(finding.doc, finding.chapter) === chapter.key &&
        finding.chapterContentSha &&
        chapter.contentSha &&
        finding.chapterContentSha !== chapter.contentSha
      ) {
        finding.status = "closed"
        finding.resolution = "render"
        finding.note = "自动复审：章节内容已随渲染变化，原意见作废并重新审查"
        finding.closedAt = now
        finding.closedBy = "auto-recheck"
        finding.supersededByAuto = true
        findingsSuperseded += 1
      }
    }

    if (chapter.autoReview.escalatedAt) {
      escalated.push(chapter.key)
      chapters.push({
        key: chapter.key,
        status: chapter.status,
        approved: false,
        approvalSource: chapter.approvalSource,
        escalated: true,
        attempts: chapter.autoReview.attempts,
        maxAttempts,
        checks: [],
        reason: chapter.autoReview.escalationReason ?? "自动重审超限，需人工决策",
      })
      continue
    }

    const checks = [...globalChecks, ...chapterEntityChecks(spec, contract, review.findings)]
    const failedChecks = checks.filter((item) => !item.passed)
    const alreadyApproved = chapter.status === "approved" && chapter.approvedHash === hashSnapshot(snapshotOf(spec, contract))

    if (failedChecks.length === 0) {
      const snapshot = snapshotOf(spec, contract)
      const anchorHash = hashSnapshot(snapshot)
      chapter.status = "approved"
      chapter.anchor = anchorOf(spec)
      chapter.anchorHash = anchorHash
      chapter.approvedHash = anchorHash
      chapter.approvedSnapshot = snapshot
      chapter.approvedAt = now
      chapter.approvedBy = "auto"
      chapter.approvalSource = "auto"
      chapter.approvalChecks = checks
      chapter.approvalRationale = alreadyApproved
        ? "自动复审通过：确定性检查全部通过，锚定结构未变化"
        : `自动审查通过：确定性检查 ${checks.length} 项全部通过，无 open 的 blocker/major`
      chapter.approvalDurationMs = Date.now() - started
      chapter.stale = null
      chapter.autoReview = {
        attempts: alreadyApproved ? chapter.autoReview.attempts : 0,
        maxAttempts,
        lastAt: now,
        lastResult: "passed",
        escalatedAt: null,
        escalationReason: null,
      }
      chapter.updatedAt = now
      approved.push(chapter.key)
      chapters.push({
        key: chapter.key,
        status: chapter.status,
        approved: true,
        approvalSource: "auto",
        escalated: false,
        attempts: chapter.autoReview.attempts,
        maxAttempts,
        checks,
        reason: chapter.approvalRationale,
      })
      continue
    }

    const attempts = chapter.autoReview.attempts + 1
    const reason = failedChecks.map((item) => `${item.id} ${item.label}：${item.detail}`).join("；")
    if (attempts >= maxAttempts) {
      chapter.status = chapter.status === "approved" ? "reviewing" : chapter.status
      chapter.autoReview = {
        attempts,
        maxAttempts,
        lastAt: now,
        lastResult: "escalated",
        escalatedAt: now,
        escalationReason: `自动重审 ${attempts} 次未通过，需人工决策：${reason}`,
      }
      chapter.updatedAt = now
      escalated.push(chapter.key)
      chapters.push({
        key: chapter.key,
        status: chapter.status,
        approved: false,
        approvalSource: chapter.approvalSource,
        escalated: true,
        attempts,
        maxAttempts,
        checks,
        reason: chapter.autoReview.escalationReason,
      })
      continue
    }

    chapter.status = chapter.status === "approved" ? "reviewing" : chapter.status
    chapter.autoReview = {
      attempts,
      maxAttempts,
      lastAt: now,
      lastResult: "failed",
      escalatedAt: null,
      escalationReason: null,
    }
    chapter.updatedAt = now
    failed.push(chapter.key)
    chapters.push({
      key: chapter.key,
      status: chapter.status,
      approved: false,
      approvalSource: chapter.approvalSource,
      escalated: false,
      attempts,
      maxAttempts,
      checks,
      reason,
    })
  }

  if (findingsSuperseded > 0) {
    review.updatedAt = now
    writeReviewFile(root, review)
  }
  writeChapterIndex(root, index)
  return {
    runId,
    startedAt,
    durationMs: Date.now() - started,
    maxAttempts,
    globalChecks,
    chapters,
    approved,
    failed,
    escalated,
    supersededFindings: findingsSuperseded,
    stoppedForHuman: false,
    stopReason: null,
  }
}

export type DesignGateResult = {
  passed: boolean
  findings: Finding[]
  chapters: {
    total: number
    approved: number
    reviewing: number
    draft: number
    stale: number
    escalated: number
  }
  openFindings: number
}

/**
 * G3.5 放行条件：
 * - 没有 open 的 blocker/major；
 * - 所有参与评审的章都是 approved；
 * - 没有 stale 章。
 * 契约变化但还没重渲染时，也按当前契约重算锚定哈希，仍会判 stale。
 */
export function evaluateDesignGate(root: string, runId: string): DesignGateResult {
  const findings: Finding[] = []
  const counts = { total: 0, approved: 0, reviewing: 0, draft: 0, stale: 0, escalated: 0 }
  const contractRead = loadContract(root, runId)
  if (!contractRead.contract) {
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_INDEX,
      rule: "设计评审",
      msg: "契约不存在，无法确认设计章节",
    })
    return { passed: false, findings, chapters: counts, openFindings: 0 }
  }
  const index = readChapterIndex(root, runId)
  if (!index) {
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_INDEX,
      rule: "设计评审",
      msg: `缺少章节索引 ${DOCS_CHAPTERS_FILE}，请先执行 dw_docs action=render`,
    })
    return { passed: false, findings, chapters: counts, openFindings: 0 }
  }

  const metricsRead = readMetricsFile(metricsPath(root, runId))
  const metricCodes = metricsRead.metrics?.metrics.map((metric) => metric.metric_code) ?? []
  for (const item of contractConsistencyChecks(contractRead.contract, metricCodes).filter((entry) => !entry.passed)) {
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_INDEX,
      rule: "设计评审",
      msg: `契约自相矛盾需人工决策：${item.id} ${item.label}：${item.detail}`,
    })
  }
  const docs = readRenderedDocs(root)
  if (!docs) {
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_INDEX,
      rule: "设计评审",
      msg: "设计文档未完整渲染，无法逐章评审；请先执行 dw_docs action=render",
    })
  }
  const current = buildChapterIndex(runId, contractRead.contract, docs, null, sha256File(contractPath(root, runId)))
  const storedByKey = new Map(index.chapters.map((chapter) => [chapter.key, chapter]))
  const participating = new Set(current.chapters.map((chapter) => chapter.key))

  for (const fresh of current.chapters) {
    counts.total += 1
    const stored = storedByKey.get(fresh.key)
    if (!stored) {
      counts.draft += 1
      findings.push({
        level: "blocker",
        code: CODES.DESIGN_REVIEW_CHAPTER,
        rule: "设计评审",
        msg: `章 ${fresh.key} 尚未评审（draft）`,
      })
      continue
    }
    if (stored.autoReview?.escalatedAt) {
      counts.escalated += 1
      findings.push({
        level: "blocker",
        code: CODES.DESIGN_REVIEW_CHAPTER,
        rule: "设计评审",
        msg: `章 ${fresh.key} 自动重审超限，需人工决策：${stored.autoReview.escalationReason ?? "多次自动审查未通过"}`,
      })
      continue
    }
    const stale = stored.status === "stale" || (stored.status === "approved" && stored.approvedHash !== fresh.anchorHash)
    if (stale) {
      counts.stale += 1
      const diff = diffSnapshots(stored.approvedSnapshot, snapshotOfSpec(fresh.key, contractRead.contract))
      findings.push({
        level: "blocker",
        code: CODES.DESIGN_REVIEW_CHAPTER,
        rule: "设计评审",
        msg: `章 ${fresh.key} 因契约结构性变更已 stale，需重审：${diffSummary(diff).join("；") || "锚定结构变化"}`,
      })
      continue
    }
    if (stored.status === "approved") {
      counts.approved += 1
      continue
    }
    if (stored.status === "reviewing") counts.reviewing += 1
    else counts.draft += 1
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_CHAPTER,
      rule: "设计评审",
      msg: `章 ${fresh.key} 尚未批准（${stored.status}）`,
    })
  }

  const review = readReviewFile(root, runId)
  const openBlocking = review.findings.filter(
    (finding) =>
      finding.status === "open" &&
      (finding.severity === "blocker" || finding.severity === "major") &&
      participating.has(chapterKey(finding.doc, finding.chapter)),
  )
  for (const finding of openBlocking) {
    findings.push({
      level: "blocker",
      code: CODES.DESIGN_REVIEW_FINDING,
      rule: "设计评审",
      msg: `${finding.id} [${finding.severity}] ${finding.doc}#${finding.chapter}：${finding.comment}`,
    })
  }

  return {
    passed: findings.length === 0,
    findings,
    chapters: counts,
    openFindings: review.findings.filter((finding) => finding.status === "open").length,
  }
}

function snapshotOfSpec(key: string, contract: Contract): ChapterSnapshot {
  const spec = chapterSpecsFor(contract).find((item) => chapterKey(item.doc, item.chapter) === key)
  if (!spec) return { mode: "table", tables: [], metrics: [] }
  return snapshotOf(spec, contract)
}
