/**
 * code-agent 需求台账（FR-4）。
 *
 * 第 5～8 章按真实 Markdown 表头解析，保留完整 fields、内容指纹和来源位置。
 * 稳定 ID 不依赖行序：指标/清洗/质检使用稳定编码；设计项优先使用目标表，
 * 其次使用设计编码/名称，完全没有自然键时才使用内容摘要（内容变化会安全地
 * 表现为 removed + added，而不是复用一个易变的 D001）。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  normalizeCode,
  parseRequirementDocument,
  type EntryRow,
  type LabeledEntry,
} from "../../../../theia-ext/src/common/requirement-document"
import { latestDistinctVersion } from "../../../shared/lib/doc-history"
import { readTextFile, sha256 } from "../../../shared/lib/util"

export type RequirementType = "metric" | "cleaning" | "quality" | "design" | "delivery"
export type ImplementationStatus = "implemented" | "partial" | "pending" | "stale" | "failed" | "blocked"
export type RequirementChangeStatus = "added" | "changed" | "removed" | "unchanged"

export interface RequirementSourceLocation {
  chapter: number
  /** 从 1 开始；列表项为编码所在行，表格行为数据行。 */
  line: number
  table?: string
}

export interface LedgerRequirement {
  id: string
  type: RequirementType
  name?: string
  chapter: number
  content: string
  fields: Record<string, string>
  /** 同一编码/目标表跨多行时的完整行级字段，不被最后一行覆盖。 */
  fieldRows: Array<Record<string, string>>
  contentHash: string
  sourceLocation: RequirementSourceLocation
  changeStatus: RequirementChangeStatus
  /** 当前文档中显式标记删除，或相对上一版已消失。 */
  removed?: boolean
  table?: string
  status: ImplementationStatus
  implementationFiles: string[]
  evidenceRefs: string[]
}

export interface LedgerParseIssue {
  code: string
  chapter?: number
  line?: number
  message: string
}

export interface LedgerChangeCounts {
  added: number
  changed: number
  removed: number
  unchanged: number
}

export interface DocLedger {
  docHash: string
  requirements: LedgerRequirement[]
  /** 上一版存在、当前版已删除的项；不进入当前 counts。 */
  removed: LedgerRequirement[]
  counts: Record<RequirementType, number>
  changeCounts: Record<RequirementType, LedgerChangeCounts>
  complete: boolean
  missingChapters: number[]
  emptyChapters: number[]
  parseIssues: LedgerParseIssue[]
  warnings: string[]
  previousDocHash?: string
}

export interface LedgerMetricChanges {
  added: string[]
  changed: string[]
  removed: string[]
  unchanged: string[]
  deleted?: string[]
  adjusted?: string[]
}

export interface ParseDocLedgerOptions {
  previousContent?: string | null
  previousDocHash?: string
  metricChanges?: LedgerMetricChanges | null
  /** 内部用于解析历史稿；历史稿缺章不影响当前稿完整性。 */
  ignoreCompleteness?: boolean
}

interface DraftEntry {
  type: RequirementType
  chapter: number
  fields: Record<string, string>
  line: number
  table?: string
}

interface MergedDraft extends DraftEntry {
  fieldRows: Array<Record<string, string>>
}

const CHAPTER_TYPES: Record<number, RequirementType> = {
  5: "metric",
  6: "cleaning",
  7: "quality",
  8: "design",
}

function lineAt(text: string, offset: number): number {
  return text.slice(0, Math.max(0, offset)).split(/\r?\n/).length
}

function firstValue(fields: Record<string, string>, aliases: string[]): string {
  for (const alias of aliases) {
    if (fields[alias]) return fields[alias]
  }
  for (const [key, value] of Object.entries(fields)) {
    if (aliases.some((alias) => key.replace(/\s+/g, "").toLowerCase().includes(alias.toLowerCase()))) return value
  }
  return ""
}

const LEGACY_FIELD_ALIASES: Record<string, string[]> = {
  caliber: ["计算口径", "业务口径", "口径"],
  meaning: ["业务含义", "业务定义"],
  domain: ["所属业务域", "业务域"],
  grain: ["统计粒度", "粒度"],
  time: ["时间维度", "时间字段", "时间口径"],
  drill: ["可下钻维度", "下钻维度"],
  filter: ["过滤条件", "过滤"],
  source: ["数据来源", "来源", "来源表"],
  unit: ["单位"],
  precision: ["精度/格式", "精度", "格式"],
  owner: ["负责人"],
  expression: ["规则表达式", "表达式", "计算口径", "过滤条件"],
}

function fieldAliasesForLegacy(key: string): string[] {
  return LEGACY_FIELD_ALIASES[key] ?? []
}

function ledgerFields(entry: EntryRow | LabeledEntry): Record<string, string> {
  const rawFields: Record<string, string> = {}
  if ("row" in entry) {
    entry.row.header.forEach((label, index) => {
      const value = entry.row.cells[index]?.value?.trim() ?? ""
      if (label && value) rawFields[label] = value
    })
  }
  const fields: Record<string, string> = {
    ...rawFields,
    ...("extraFields" in entry ? entry.extraFields : {}),
    code: entry.code,
  }
  // 规范键仅在没有对应原始表头时补充，避免改变旧 fields 的精确形状。
  for (const [key, value] of Object.entries(entry.fields)) {
    const aliases = fieldAliasesForLegacy(key)
    if (aliases.some(alias => fields[alias])) continue
    fields[key] = value
  }
  // 兼容旧 coverage/slice 读取键；新代码应直接使用 sourceTable/targetTable。
  if (fields.sourceTable && !fields.source) fields.source = fields.sourceTable
  if (fields.targetTable && !fields.table) fields.table = fields.targetTable
  if (fields.target && !fields.targetField) fields.targetField = fields.target
  if (fields.targetField && !fields.target) fields.target = fields.targetField
  if (fields.sourceField && !fields.source) fields.source = fields.sourceField
  if (fields.fieldMapping && !fields.sourceField) {
    const mapping = fields.fieldMapping
    const parts = mapping.split(/→|->/)
    if (parts.length >= 2) {
      fields.sourceField = parts[0].trim().split(".").pop() ?? ""
      fields.targetField = parts[1].trim().split(".").pop() ?? ""
    }
  }
  return fields
}

function parseChapterDrafts(
  chapterNo: number,
  model: ReturnType<typeof parseRequirementDocument>,
  issues: LedgerParseIssue[],
): DraftEntry[] {
  const type = CHAPTER_TYPES[chapterNo]
  if (!type) return []
  const drafts: DraftEntry[] = []
  for (const issue of model.issues.filter(item => item.source.chapter === chapterNo)) {
    issues.push({
      code: issue.code === "E_TABLE_CODE_INVALID"
        ? "E_LEDGER_ROW_CODE_INVALID"
        : "E_LEDGER_ROW_CODE_MISSING",
      chapter: chapterNo,
      line: issue.source.line,
      message: issue.message,
    })
  }
  for (const entry of model.entries.filter(item => item.chapter === chapterNo)) {
    const fields = ledgerFields(entry)
    const tableName = fields.table ?? fields.targetTable
    if (!entry.code && !tableName) continue
    drafts.push({
      type,
      chapter: chapterNo,
      fields,
      line: entry.source.line ?? entry.table.headerLine,
      ...(tableName ? { table: tableName } : {}),
    })
  }
  for (const item of model.labeledEntries.filter(entry => entry.chapter === chapterNo)) {
    const fields = ledgerFields(item)
    const tableName = firstValue(fields, ["table", "targetTable", "目标表", "目标表名", "表名", "表设计", "名称"])
    drafts.push({
      type,
      chapter: chapterNo,
      fields,
      line: item.source.line ?? 1,
      ...(tableName ? { table: tableName } : {}),
    })
  }
  return drafts
}

function mergeDrafts(drafts: DraftEntry[]): MergedDraft[] {
  const byKey = new Map<string, MergedDraft>()
  for (const draft of drafts) {
    const code = normalizeCode(draft.fields.code)
    const table = normalizeTableName(draft.table ?? firstValue(draft.fields, ["table"]))
    const key = draft.type === "design"
      ? designNaturalKey(draft.fields, table)
      : `${draft.type}:${(code || table || stableDigest(JSON.stringify(draft.fields))).toUpperCase()}`
    const current = byKey.get(key)
    if (!current) {
      byKey.set(key, { ...draft, fields: { ...draft.fields }, fieldRows: [{ ...draft.fields }] })
      continue
    }
    current.fieldRows.push({ ...draft.fields })
    for (const [field, value] of Object.entries(draft.fields)) {
      if (!value || isPlaceholder(value)) continue
      if (!current.fields[field] || isPlaceholder(current.fields[field])) current.fields[field] = value
    }
    if (!current.table && draft.table) current.table = draft.table
    current.line = Math.min(current.line, draft.line)
  }
  return [...byKey.values()]
}

function normalizeTableName(value: string | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/[`"'[\]]/g, "")
    .replace(/[，。；,;]+$/, "")
}

function stableSlug(value: string): string {
  const normalized = normalizeTableName(value).toLowerCase()
  const slug = normalized
    .replace(/[^\p{L}\p{N}_.-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96)
  return slug || stableDigest(normalized).slice(7, 19)
}

function stableDigest(value: string): string {
  return `sha256:${crypto.createHash("sha256").update(value).digest("hex")}`
}

function designNaturalKey(fields: Record<string, string>, table?: string): string {
  const name = firstValue(fields, ["name", "设计项", "实体名称", "模型名称", "名称"])
  const code = normalizeCode(fields.code)
  const natural = table || name || (code && !/^D\d{3,}$/i.test(code) ? code : "")
  return natural ? `design:${stableSlug(natural)}` : `design:row-${stableDigest(stableFields(fields)).slice(7, 19)}`
}

function requirementId(draft: DraftEntry): string {
  if (draft.type === "design") {
    const natural = designNaturalKey(draft.fields, draft.table)
    // 同表不同字段行属于同一设计项；无表名/名称的行才使用内容摘要 ID。
    return natural
  }
  const code = normalizeCode(draft.fields.code)
  if (code) return code.toUpperCase()
  const table = normalizeTableName(draft.table)
  if (table) return `${draft.type}:${stableSlug(table)}`
  return `${draft.type}:${draft.chapter}:row-${stableDigest(stableFields(draft.fields)).slice(7, 19)}`
}

function stableFields(fields: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
  )
}

function contentHashOf(fields: Record<string, string>, fieldRows?: Array<Record<string, string>>): string {
  if (fieldRows && fieldRows.length > 1) {
    const rows = fieldRows.map((row) => stableFields(row)).sort((left, right) => left.localeCompare(right))
    return stableDigest(JSON.stringify(rows))
  }
  return stableDigest(stableFields(fields))
}

function statusFromFields(fields: Record<string, string>): boolean {
  const status = firstValue(fields, ["状态", "变更状态", "需求状态"])
  return /(?:删除|废弃|下线)/.test(status) && !/(?:未删除|保留|恢复)/.test(status)
}

function changeForMetric(
  id: string,
  fallback: RequirementChangeStatus,
  changes?: LedgerMetricChanges | null,
): RequirementChangeStatus {
  if (!changes) return fallback
  const code = id.toUpperCase()
  if (changes.removed?.some((item) => item.toUpperCase() === code)) return "removed"
  if (changes.deleted?.some((item) => item.toUpperCase() === code)) return "removed"
  if (changes.added?.some((item) => item.toUpperCase() === code)) return "added"
  if (changes.changed?.some((item) => item.toUpperCase() === code)) return "changed"
  if (changes.unchanged?.some((item) => item.toUpperCase() === code)) return "unchanged"
  return fallback
}

function emptyCounts(): Record<RequirementType, number> {
  return { metric: 0, cleaning: 0, quality: 0, design: 0, delivery: 0 }
}

function emptyChangeCounts(): Record<RequirementType, LedgerChangeCounts> {
  return {
    metric: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    cleaning: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    quality: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    design: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    delivery: { added: 0, changed: 0, removed: 0, unchanged: 0 },
  }
}

interface Snapshot {
  requirements: LedgerRequirement[]
  byId: Map<string, LedgerRequirement>
  missingChapters: number[]
  emptyChapters: number[]
  parseIssues: LedgerParseIssue[]
  warnings: string[]
}

function parseSnapshot(
  document: string,
  docHash: string,
  options: ParseDocLedgerOptions,
): Snapshot {
  const sharedModel = parseRequirementDocument(document)
  const chapters = sharedModel.parsed.chaptersByNo
  const warnings: string[] = []
  const parseIssues: LedgerParseIssue[] = []
  const missingChapters: number[] = []
  const emptyChapters: number[] = []
  const drafts: DraftEntry[] = []

  for (const [chapterNo, type] of Object.entries(CHAPTER_TYPES).map(([no, kind]) => [Number(no), kind] as const)) {
    const chapter = chapters.get(chapterNo)
    if (!chapter) {
      missingChapters.push(chapterNo)
      const message = `缺少第 ${chapterNo} 章，无法建立完整 ${type} 台账`
      warnings.push(message)
      parseIssues.push({ code: "E_LEDGER_CHAPTER_MISSING", chapter: chapterNo, message })
      continue
    }
    const parsed = parseChapterDrafts(chapterNo, sharedModel, parseIssues)
    if (parsed.length === 0) {
      emptyChapters.push(chapterNo)
      const message = `第 ${chapterNo} 章没有可解析的 ${type} 条目，不能解释为零工作`
      warnings.push(message)
      parseIssues.push({ code: "E_LEDGER_CHAPTER_EMPTY", chapter: chapterNo, message })
    }
    drafts.push(...parsed)
  }

  const merged = mergeDrafts(drafts)
  const requirements: LedgerRequirement[] = merged.map((draft) => {
    const id = requirementId(draft)
    const fields = draft.fields
    const name = firstValue(fields, ["name", "指标名称", "规则名称", "设计项", "实体名称", "名称"]) || undefined
    return {
      id,
      type: draft.type,
      name,
      chapter: draft.chapter,
      content: stableFields(fields),
      fields,
      fieldRows: draft.fieldRows,
      contentHash: contentHashOf(fields, draft.fieldRows.length > 1 ? draft.fieldRows : undefined),
      sourceLocation: {
        chapter: draft.chapter,
        line: draft.line,
        ...(draft.table ? { table: draft.table } : {}),
      },
      changeStatus: statusFromFields(fields) ? "removed" : "added",
      ...(statusFromFields(fields) ? { removed: true } : {}),
      ...(draft.table ? { table: normalizeTableName(draft.table) } : {}),
      status: "pending",
      implementationFiles: [],
      evidenceRefs: [],
    }
  })

  // 第 8 章显式交付路径仅作辅助证据，不参与第 5～8 章必需覆盖选择。
  const designText = chapters.get(8)?.text ?? ""
  const deliveryPaths = new Set<string>()
  for (const match of designText.matchAll(/(?:ddls|sqls|python|spark-app|flink-app|plans)\/[^\s`"'|)]+/g)) {
    deliveryPaths.add(match[0].replace(/[，。；,.;]+$/, ""))
  }
  for (const deliveryPath of deliveryPaths) {
    const fields = { path: deliveryPath }
    requirements.push({
      id: `delivery:${stableSlug(deliveryPath)}`,
      type: "delivery",
      name: deliveryPath,
      chapter: 8,
      content: deliveryPath,
      fields,
      fieldRows: [fields],
      contentHash: contentHashOf(fields),
      sourceLocation: { chapter: 8, line: lineAt(designText, designText.indexOf(deliveryPath)) },
      changeStatus: "added",
      status: "pending",
      implementationFiles: [],
      evidenceRefs: [],
    })
  }

  return {
    requirements,
    byId: new Map(requirements.map((item) => [item.id, item])),
    missingChapters,
    emptyChapters,
    parseIssues,
    warnings,
  }
}

export function parseDocLedger(
  document: string,
  docHash: string,
  options: ParseDocLedgerOptions = {},
): DocLedger {
  const current = parseSnapshot(document, docHash, options)
  const hasPrevious = typeof options.previousContent === "string" && options.previousContent.length > 0
  const previous = hasPrevious
    ? parseSnapshot(options.previousContent as string, options.previousDocHash ?? "previous", {
        ignoreCompleteness: true,
      })
    : null

  const requirements = current.requirements.map((item) => {
    const previousItem = previous?.byId.get(item.id)
    let changeStatus: RequirementChangeStatus = item.removed
      ? "removed"
      : !previousItem
        ? "added"
        : previousItem.contentHash === item.contentHash
          ? "unchanged"
          : "changed"
    if (item.type === "metric") changeStatus = changeForMetric(item.id, changeStatus, options.metricChanges)
    return { ...item, changeStatus, ...(changeStatus === "removed" ? { removed: true } : {}) }
  })

  const currentIds = new Set(requirements.map((item) => item.id))
  const removed: LedgerRequirement[] = []
  if (previous) {
    for (const previousItem of previous.requirements) {
      if (previousItem.type === "delivery" || currentIds.has(previousItem.id)) continue
      const removedItem: LedgerRequirement = {
        ...previousItem,
        changeStatus: "removed",
        removed: true,
        status: "stale",
        evidenceRefs: [],
        implementationFiles: [],
      }
      removed.push(removedItem)
    }
  }
  // metricChanges.removed 可能包含上一版也未解析到的编码；补一条稳定删除记录。
  for (const code of options.metricChanges?.removed ?? []) {
    const id = code.toUpperCase()
    if (currentIds.has(id) || removed.some((item) => item.id === id)) continue
    removed.push({
      id,
      type: "metric",
      chapter: 5,
      content: code,
      fields: { code },
      fieldRows: [{ code }],
      contentHash: contentHashOf({ code }),
      sourceLocation: { chapter: 5, line: 1 },
      changeStatus: "removed",
      removed: true,
      status: "stale",
      implementationFiles: [],
      evidenceRefs: [],
    })
  }

  const counts = emptyCounts()
  const changeCounts = emptyChangeCounts()
  for (const item of requirements) {
    counts[item.type] += 1
    changeCounts[item.type][item.changeStatus] += 1
  }
  for (const item of removed) changeCounts[item.type].removed += 1

  const complete = options.ignoreCompleteness === true ||
    current.missingChapters.length === 0 &&
    current.emptyChapters.length === 0 &&
    current.parseIssues.length === 0 &&
    requirements.some((item) => item.type !== "delivery")

  return {
    docHash,
    requirements,
    removed,
    counts,
    changeCounts,
    complete,
    missingChapters: current.missingChapters,
    emptyChapters: current.emptyChapters,
    parseIssues: current.parseIssues,
    warnings: current.warnings,
    ...(options.previousDocHash ? { previousDocHash: options.previousDocHash } : {}),
  }
}

/** 从工作区重读当前稿并寻找上一历史稿；hash 不符或文档不可读返回 null。 */
export function readDocLedger(
  workspace: string,
  docPath: string,
  expectedDocHash?: string,
  options: Omit<ParseDocLedgerOptions, "previousContent" | "previousDocHash"> & { useHistory?: boolean } = {},
): DocLedger | null {
  try {
    const document = readTextFile(workspace, docPath)
    const actualHash = sha256(document)
    if (expectedDocHash && normalizeHash(expectedDocHash) !== normalizeHash(actualHash)) return null
    let previousContent: string | null = null
    let previousDocHash: string | undefined
    if (options.useHistory !== false) {
      const previous = latestDistinctVersion({ workspace, docPath, hash: actualHash, baseline: "delivered" })
      if (previous) {
        previousContent = previous.content
        previousDocHash = previous.hash
      }
    }
    return parseDocLedger(document, expectedDocHash ?? actualHash, {
      ...options,
      previousContent,
      previousDocHash,
    })
  } catch {
    return null
  }
}

export function normalizeHash(value: string): string {
  return value.startsWith("sha256:") ? value.slice(7) : value
}

export function hashFile(file: string): string | null {
  try {
    return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`
  } catch {
    return null
  }
}

export function requiredRequirements(ledger: DocLedger | undefined): LedgerRequirement[] {
  if (!ledger || ledger.complete === false) return []
  return ledger.requirements.filter(
    (item) => item.type !== "delivery" && item.changeStatus !== "removed" &&
      (item.changeStatus === "added" || item.changeStatus === "changed"),
  )
}

export interface CoverageMappingLike {
  requirementId: string
  plannedFiles?: string[]
  implementationSymbols?: string[]
}

/**
 * 合并实现证据。files 为当前 facts/receipts 中的文件 hash；
 * anchoredIds 由 requirement-coverage 扫描实际代码后给出。文件名只保留为
 * 辅助候选信号，不能单独把需求标记为 implemented。
 */
export function deriveImplementationStatus(
  ledger: DocLedger,
  input: {
    workspace: string
    files?: Array<{ path: string; hash?: string }>
    plannedMetrics?: string[]
    plannedTables?: string[]
    checkPassed?: boolean
    planPassed?: boolean
    currentDocHash?: string
    coverage?: CoverageMappingLike[]
    anchoredIds?: ReadonlySet<string>
  },
): DocLedger {
  const files = input.files ?? []
  const fileByPath = new Map(files.map((file) => [file.path.replace(/^\.\//, ""), file]))
  const plannedMetrics = new Set((input.plannedMetrics ?? []).map((id) => id.toUpperCase()))
  const plannedTables = new Set(input.plannedTables ?? [])
  const coverageById = new Map((input.coverage ?? []).map((item) => [item.requirementId, item]))
  const docChanged = Boolean(input.currentDocHash && input.currentDocHash !== ledger.docHash)
  const requirements = ledger.requirements.map((item) => {
    const mapping = coverageById.get(item.id)
    const auxiliary = [...fileByPath.keys()].filter((filePath) => {
      const token = item.id.toLowerCase()
      return filePath.toLowerCase().includes(token) || (item.name && filePath.includes(item.name))
    })
    const candidates = mapping?.plannedFiles?.length
      ? mapping.plannedFiles.map((file) => file.replace(/^\.\//, ""))
      : auxiliary
    const implementationFiles = [...new Set(candidates)]
    const evidenceRefs: string[] = []
    if (input.checkPassed) evidenceRefs.push("code-check:passed")
    if (input.planPassed) evidenceRefs.push("code-plan-validate:passed")
    const hashMatches = implementationFiles.every((filePath) => {
      const file = fileByPath.get(filePath)
      if (!file?.hash) return false
      const current = hashFile(path.resolve(input.workspace, filePath))
      return current !== null && normalizeHash(current) === normalizeHash(file.hash)
    })
    const planned = item.type === "metric"
      ? plannedMetrics.has(item.id.toUpperCase())
      : item.type === "design"
        ? plannedTables.has(item.table ?? item.name ?? item.fields.table ?? "")
        : true
    const anchored = input.anchoredIds?.has(item.id) === true
    let status: ImplementationStatus = "pending"
    if (docChanged) status = "stale"
    else if (implementationFiles.length > 0 && !hashMatches) status = "stale"
    else if (implementationFiles.length > 0 && input.checkPassed && hashMatches && anchored) status = "implemented"
    else if (implementationFiles.length > 0 || planned) status = "partial"
    return { ...item, status, implementationFiles, evidenceRefs }
  })
  return { ...ledger, requirements }
}

export function ledgerSummary(ledger: DocLedger): Record<string, unknown> {
  const byStatus: Record<string, number> = {}
  for (const item of ledger.requirements) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1
  return {
    docHash: ledger.docHash,
    counts: ledger.counts,
    changeCounts: ledger.changeCounts,
    byStatus,
    complete: ledger.complete,
    missingChapters: ledger.missingChapters,
    emptyChapters: ledger.emptyChapters,
    parseIssues: ledger.parseIssues,
    warnings: ledger.warnings,
    requirements: ledger.requirements.map((item) => ({
      id: item.id,
      type: item.type,
      name: item.name,
      chapter: item.chapter,
      fields: item.fields,
      fieldRows: item.fieldRows,
      contentHash: item.contentHash,
      sourceLocation: item.sourceLocation,
      changeStatus: item.changeStatus,
      table: item.table,
      status: item.status,
      implementationFiles: item.implementationFiles,
      evidenceRefs: item.evidenceRefs,
    })),
  }
}

export function ledgerScopeHash(ledger: DocLedger, files: Array<{ path: string; hash?: string }>, workspace = process.cwd()): string {
  const hash = crypto.createHash("sha256")
  hash.update(ledger.docHash)
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`|${file.path}|${file.hash ?? ""}`)
    if (!file.hash) {
      const current = hashFile(path.resolve(workspace, file.path))
      if (current) hash.update(current)
    }
  }
  return `sha256:${hash.digest("hex")}`
}

/**
 * 当前工作区代码范围指纹：不信任 facts 中的 hash，逐文件重算。
 * 任一必需文件缺失/不可读返回 null（调用方必须拒绝放行，而不是跳过该文件）。
 */
export function workspaceScopeHash(
  docHash: string,
  files: string[],
  workspace: string,
  options: { allowMissing?: boolean } = {},
): { scopeHash: string; fileHashes: Record<string, string> } | null {
  if (typeof docHash !== "string" || !docHash || !workspace) return null
  const root = path.resolve(workspace)
  const hash = crypto.createHash("sha256")
  hash.update(docHash)
  const fileHashes: Record<string, string> = {}
  for (const file of [...new Set(files)].map((item) => item.replace(/^\.\//, "")).sort()) {
    if (!file || path.isAbsolute(file)) return null
    const absolute = path.resolve(root, file)
    const relative = path.relative(root, absolute)
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null
    const current = hashFile(absolute)
    if (!current && !options.allowMissing) return null
    const digest = current ?? "missing"
    fileHashes[file] = digest
    hash.update(`|${file}|${digest}`)
  }
  return { scopeHash: `sha256:${hash.digest("hex")}`, fileHashes }
}

/** planning 阶段文件可能尚未生成：把计划契约纳入非空初始 scopeHash。 */
export function plannedScopeHash(docHash: string, files: string[], plan: unknown): string | null {
  if (typeof docHash !== "string" || !docHash) return null
  const hash = crypto.createHash("sha256")
  hash.update(docHash)
  hash.update(`|plan|${JSON.stringify(plan ?? {})}`)
  for (const file of [...new Set(files)].map((item) => item.replace(/^\.\//, "")).sort()) {
    if (!file || path.isAbsolute(file)) return null
    hash.update(`|planned:${file}`)
  }
  return `sha256:${hash.digest("hex")}`
}

/** 台账不完整返回 null；否则返回仍需实现的新增/变更项数量。 */
export function pendingRequirementCount(ledger: DocLedger | undefined): number | null {
  if (!ledger || !Array.isArray(ledger.requirements) || ledger.complete === false) return null
  return requiredRequirements(ledger).filter((item) => item.status !== "implemented").length
}

/** 第 8 章声明的目标表，供 code-plan 收敛 designTables。 */
export function declaredDesignTables(ledger: DocLedger | undefined): string[] {
  if (!ledger) return []
  return [...new Set(
    ledger.requirements
      .filter((item) => item.type === "design")
      .flatMap((item) => [item.table, item.fields.table, item.fields["目标表"], item.fields["表名"], item.fields["表设计"], item.name])
      .filter((value): value is string => Boolean(value))
      .map(normalizeTableName)
      .filter(Boolean),
  )].sort()
}
