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
  isPlaceholder,
  normalizeCode,
  parseRequirementDocument,
  type EntryRow,
  type LabeledEntry,
} from "../../../../theia-ext/src/common/requirement-document"
import { sha256 } from "../../../shared/lib/util"
import { itemContentHash, loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"
import type {
  RequirementModel,
  RequirementModelItem,
} from "../../../../theia-ext/src/common/requirement-model"
import { loadPreviousDeliveredRequirementModel } from "./requirement-model-history"

export type RequirementType = "metric" | "cleaning" | "quality" | "design" | "acceptance" | "delivery"
export type ImplementationStatus = "implemented" | "partial" | "pending" | "stale" | "failed" | "blocked"
export type RequirementChangeStatus = "added" | "changed" | "removed" | "unchanged"

export interface RequirementSourceLocation {
  chapter: number
  /** 从 1 开始；列表项为编码所在行，表格行为数据行。 */
  line: number
  table?: string
  /** 第 8 章优先使用的结构化设计模型路径。 */
  modelPath?: string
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

export interface ParseModelLedgerOptions {
  docHash: string
  previousModel?: RequirementModel | null
  previousDocument?: string
  previousDocHash?: string
  /** 第 8 章结构化设计 JSON（已由调用方按 designModelPath 校验/读取）。 */
  designModel?: unknown
  designModelPath?: string
  /** 明确知道上一正式模型不可得；当前项保持模型/保守 added 状态。 */
  historyWarning?: string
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

const DESIGN_FIELD_ALIASES: Record<string, string[]> = {
  source: ["数据来源", "来源", "来源表"],
  sourceField: ["来源字段"],
  targetField: ["目标字段"],
  table: ["目标表", "目标表名", "表名"],
}

/** 第 8 章只读投影保留原表头与规范 key，供设计锚点和覆盖检查使用。 */
function designLedgerFields(entry: EntryRow | LabeledEntry): Record<string, string> {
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
    ...entry.fields,
    code: entry.code,
  }
  for (const [key, aliases] of Object.entries(DESIGN_FIELD_ALIASES)) {
    if (aliases.some((alias) => fields[alias])) continue
    if (entry.fields[key]) fields[key] = entry.fields[key]
  }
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

interface DesignDraft {
  fields: Record<string, string>
  line: number
  table?: string
}

function parseDesignDrafts(model: ReturnType<typeof parseRequirementDocument>, issues: LedgerParseIssue[]): DesignDraft[] {
  const drafts: DesignDraft[] = []
  for (const issue of model.issues.filter((item) => item.source.chapter === 8)) {
    issues.push({
      code: issue.code === "E_TABLE_CODE_INVALID" ? "E_LEDGER_ROW_CODE_INVALID" : "E_LEDGER_ROW_CODE_MISSING",
      chapter: 8,
      line: issue.source.line,
      message: issue.message,
    })
  }
  for (const entry of model.entries.filter((item) => item.chapter === 8)) {
    const fields = designLedgerFields(entry)
    const tableName = fields.table ?? fields.targetTable
    if (!entry.code && !tableName) continue
    drafts.push({
      fields,
      line: entry.source.line ?? entry.table.headerLine,
      ...(tableName ? { table: tableName } : {}),
    })
  }
  for (const item of model.labeledEntries.filter((entry) => entry.chapter === 8)) {
    const fields = designLedgerFields(item)
    const tableName = firstValue(fields, ["table", "targetTable", "目标表", "目标表名", "表名", "表设计", "名称"])
    drafts.push({ fields, line: item.source.line ?? 1, ...(tableName ? { table: tableName } : {}) })
  }
  return drafts
}

function normalizeTableName(value: string | undefined): string {
  return String(value ?? "")
    .trim()
    .replace(/[`"'[\]]/g, "")
    .replace(/[，。；,;]+$/, "")
}

function stableDigest(value: string): string {
  return `sha256:${crypto.createHash("sha256").update(value).digest("hex")}`
}

function stableSlug(value: string): string {
  const normalized = normalizeTableName(value).toLowerCase()
  const slug = normalized
    .replace(/[^\p{L}\p{N}_.-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96)
  return slug || stableDigest(normalized).slice(7, 19)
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

function contentHashOf(fields: Record<string, string>): string {
  return stableDigest(stableFields(fields))
}

function emptyCounts(): Record<RequirementType, number> {
  return { metric: 0, cleaning: 0, quality: 0, design: 0, acceptance: 0, delivery: 0 }
}

function emptyChangeCounts(): Record<RequirementType, LedgerChangeCounts> {
  return {
    metric: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    cleaning: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    quality: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    design: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    acceptance: { added: 0, changed: 0, removed: 0, unchanged: 0 },
    delivery: { added: 0, changed: 0, removed: 0, unchanged: 0 },
  }
}

const MODEL_COLLECTION_TYPE: Record<"indicators" | "cleaningRules" | "qualityRules" | "acceptanceItems" | "deliveryObjects", RequirementType> = {
  indicators: "metric",
  cleaningRules: "cleaning",
  qualityRules: "quality",
  acceptanceItems: "acceptance",
  deliveryObjects: "delivery",
}

const MODEL_COLLECTION_CHAPTER = {
  indicators: 5,
  cleaningRules: 6,
  qualityRules: 7,
  acceptanceItems: 9,
  deliveryObjects: 9,
} as const

const MODEL_COLLECTIONS = Object.keys(MODEL_COLLECTION_TYPE) as Array<keyof typeof MODEL_COLLECTION_TYPE>

function normalizedCode(value: string): string {
  return normalizeCode(value).toUpperCase()
}

function modelItemFields(item: RequirementModelItem): Record<string, string> {
  const fields: Record<string, string> = { ...item.fields, code: item.code }
  if (item.name && !fields.name) fields.name = item.name
  if (item.assetId) fields.assetId = item.assetId
  if (item.proposedId) fields.proposedId = item.proposedId
  if (item.docRef) fields.docRef = item.docRef
  if (fields.sourceTable && !fields.source) fields.source = fields.sourceTable
  if (fields.targetTable && !fields.table) fields.table = fields.targetTable
  if (fields.target && !fields.targetField) fields.targetField = fields.target
  if (fields.targetField && !fields.target) fields.target = fields.targetField
  if (fields.sourceFields && !fields.sourceField) fields.sourceField = fields.sourceFields
  if (fields.targetFields && !fields.targetField) fields.targetField = fields.targetFields
  return fields
}

function modelChangeStatus(
  item: RequirementModelItem,
  previous: RequirementModelItem | undefined,
  hasPreviousModel: boolean,
): RequirementChangeStatus {
  if (item.changeStatus === "removed") return "removed"
  // 没有可读的上一正式模型时，绝不能信任旧 changeStatus=unchanged。
  if (!hasPreviousModel) return "added"
  if (!previous) return "added"
  if (previous.contentHash && item.contentHash) {
    return previous.contentHash === item.contentHash ? "unchanged" : "changed"
  }
  const fingerprint = (entry: RequirementModelItem): string => entry.contentHash ?? itemContentHash(entry)
  return fingerprint(previous) === fingerprint(item) ? "unchanged" : "changed"
}

function chapterStartLines(document: string | undefined): Map<number, number> {
  const result = new Map<number, number>()
  if (!document) return result
  for (const match of document.matchAll(/^##[ \t]*(\d+)\.(?!\d)[^\n]*$/gm)) {
    const no = Number(match[1])
    if (!result.has(no)) result.set(no, lineAt(document, match.index ?? 0))
  }
  return result
}

interface DesignModelEntry {
  code: string
  name?: string
  table?: string
  fields: Record<string, string>
}

/** 只接受已知 ModelSpec 实体结构或显式 table 字段，不把任意 JSON 文本当设计来源。 */
export function designEntriesFromModelSpec(value: unknown): DesignModelEntry[] {
  if (!value || typeof value !== "object") return []
  const root = value as Record<string, unknown>
  const model = root.model && typeof root.model === "object" ? root.model as Record<string, unknown> : root
  if (!Array.isArray(model.entities)) return []
  const entries: DesignModelEntry[] = []
  for (const raw of model.entities) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const entity = raw as Record<string, unknown>
    const code = String(entity.entityCode ?? entity.code ?? "").trim()
    if (!code) continue
    const name = typeof entity.name === "string" && entity.name.trim() ? entity.name.trim() : undefined
    const table = [entity.table, entity.tableName, entity.targetTable, entity.physicalTable]
      .find((item): item is string => typeof item === "string" && item.trim().length > 0)
    const attributes = Array.isArray(entity.attributes)
      ? entity.attributes.map((attribute) => {
          if (typeof attribute === "string") return attribute
          if (attribute && typeof attribute === "object") {
            return String((attribute as Record<string, unknown>).attributeCode ?? "")
          }
          return ""
        }).filter(Boolean)
      : []
    const fields: Record<string, string> = {
      code,
      ...(name ? { name } : {}),
      ...(table ? { table: normalizeTableName(table) } : {}),
      ...(typeof entity.grain === "string" && entity.grain ? { grain: entity.grain } : {}),
      ...(Array.isArray(entity.naturalKey) ? { naturalKey: entity.naturalKey.map(String).join(",") } : {}),
      ...(attributes.length ? { attributes: attributes.join(",") } : {}),
      ...(Array.isArray(entity.representedBy) ? { representedBy: entity.representedBy.map(String).join(",") } : {}),
    }
    entries.push({ code, ...(name ? { name } : {}), ...(table ? { table: normalizeTableName(table) } : {}), fields })
  }
  return entries
}

/** 第 8 章是唯一允许保留的 Markdown 只读设计投影；不解析第 5/6/7 章。 */
function designEntriesFromChapter8(document: string | undefined): {
  entries: DesignModelEntry[]
  issues: LedgerParseIssue[]
} {
  if (!document) return { entries: [], issues: [] }
  const heading = /^##[ \t]*8\.(?!\d)[^\n]*$/m.exec(document)
  if (!heading) return { entries: [], issues: [] }
  const start = heading.index ?? 0
  const next = /^##[ \t]*9\.(?!\d)[^\n]*$/m.exec(document.slice(start + heading[0].length))
  const end = next ? start + heading[0].length + (next.index ?? 0) : document.length
  const chapterText = document.slice(start, end)
  const parsed = parseRequirementDocument(chapterText)
  const issues: LedgerParseIssue[] = []
  const drafts = parseDesignDrafts(parsed, issues)
  return {
    entries: drafts.map((draft): DesignModelEntry => ({
      code: normalizedCode(draft.fields.code) || draft.table || stableDigest(stableFields(draft.fields)).slice(7, 19),
      ...(firstValue(draft.fields, ["name", "设计项", "实体名称", "名称"])
        ? { name: firstValue(draft.fields, ["name", "设计项", "实体名称", "名称"]) }
        : {}),
      ...(draft.table ? { table: normalizeTableName(draft.table) } : {}),
      fields: draft.fields,
    })),
    issues,
  }
}

function designRequirements(
  model: RequirementModel,
  options: ParseModelLedgerOptions & { document?: string },
  chapterLines: Map<number, number>,
): { requirements: LedgerRequirement[]; issues: LedgerParseIssue[] } {
  const structured = designEntriesFromModelSpec(options.designModel)
  let entries: DesignModelEntry[]
  let issues: LedgerParseIssue[]
  if (structured.length > 0) {
    entries = structured
    issues = []
  } else {
    const chapter8 = designEntriesFromChapter8(options.document)
    entries = chapter8.entries
    issues = chapter8.issues
  }
  const previousDesign = options.previousDocument
    ? designEntriesFromChapter8(options.previousDocument).entries
    : []
  const previousById = new Map(previousDesign.map((entry) => {
    const table = entry.table ?? (entry.fields.table ? normalizeTableName(entry.fields.table) : undefined)
    const natural = table || entry.name || entry.code
    return [`design:${stableSlug(natural)}`, entry]
  }))
  const requirements = entries.map((entry) => {
    const fields: Record<string, string> = { ...entry.fields, code: entry.code }
    const table = entry.table ?? (fields.table ? normalizeTableName(fields.table) : undefined)
    const entryName = entry.name
    const natural = table || entryName || entry.code
    const id = `design:${stableSlug(natural)}`
    const hash = options.designModel !== undefined && structured.length > 0
      ? stableDigest(stableFields(fields))
      : contentHashOf(fields)
    const before = previousById.get(id)
    const previousHash = before
      ? contentHashOf(before.fields)
      : undefined
    const changeStatus: RequirementChangeStatus = !options.previousModel || !before
      ? "added"
      : previousHash === hash ? "unchanged" : "changed"
    return {
      id,
      type: "design" as const,
      ...(entryName ? { name: entryName } : {}),
      chapter: 8,
      content: stableFields(fields),
      fields,
      fieldRows: [fields],
      contentHash: hash,
      sourceLocation: {
        chapter: 8,
        line: chapterLines.get(8) ?? 1,
        ...(table ? { table } : {}),
        ...(options.designModelPath ? { modelPath: options.designModelPath } : {}),
      } as RequirementSourceLocation,
      changeStatus,
      ...(table ? { table } : {}),
      status: "pending" as const,
      implementationFiles: [],
      evidenceRefs: [],
    }
  })
  return { requirements, issues }
}

/**
 * 生产模型台账：第 5/6/7/9 章只从 RequirementModel 映射。
 * 第 8 章优先使用结构化 ModelSpec，缺失时才读取该章 Markdown 投影。
 */
export function parseModelLedger(
  model: RequirementModel,
  options: ParseModelLedgerOptions & { document?: string },
): DocLedger {
  const chapterLines = chapterStartLines(options.document)
  const previous = options.previousModel ?? null
  const hasPreviousModel = previous !== null
  const requirements: LedgerRequirement[] = []
  const warnings: string[] = []
  const parseIssues: LedgerParseIssue[] = []
  const missingChapters: number[] = []
  const emptyChapters: number[] = []

  for (const collection of MODEL_COLLECTIONS) {
    const type = MODEL_COLLECTION_TYPE[collection]
    if (collection === "acceptanceItems" || collection === "deliveryObjects") continue
    const chapter = MODEL_COLLECTION_CHAPTER[collection]
    const items = model[collection]
    if (!chapterLines.has(chapter)) missingChapters.push(chapter)
    if (items.length === 0) {
      emptyChapters.push(chapter)
      const message = `需求模型第 ${chapter} 章没有 ${type} 条目，不能解释为零工作`
      warnings.push(message)
      parseIssues.push({ code: "E_LEDGER_CHAPTER_EMPTY", chapter, message })
    }
    const previousByCode = new Map(
      (previous?.[collection] ?? []).map((item) => [normalizedCode(item.code), item]),
    )
    for (const item of items) {
      const code = item.code.trim()
      // 稳定 code 原样作为台账/coverage ID；比较时另用大写键兼容旧调用。
      const id = normalizeCode(code)
      const fields = modelItemFields(item)
      const before = previousByCode.get(normalizedCode(id))
      const changeStatus = modelChangeStatus(item, before, hasPreviousModel)
      const table = type === "cleaning" || type === "design"
        ? normalizeTableName(fields.targetTable || fields.table || "") || undefined
        : undefined
      requirements.push({
        id,
        type,
        ...(item.name || fields.name ? { name: item.name || fields.name } : {}),
        chapter,
        content: stableFields(fields),
        fields,
        fieldRows: [fields],
        contentHash: item.contentHash ?? stableDigest(stableFields(fields)),
        sourceLocation: { chapter, line: chapterLines.get(chapter) ?? 1, ...(table ? { table } : {}) },
        changeStatus,
        ...(changeStatus === "removed" ? { removed: true } : {}),
        ...(table ? { table } : {}),
        status: "pending",
        implementationFiles: [],
        evidenceRefs: [],
      })
    }
  }

  const design = designRequirements(model, options, chapterLines)
  if (!chapterLines.has(8)) missingChapters.push(8)
  if (design.requirements.length === 0) {
    emptyChapters.push(8)
    const message = "第 8 章没有结构化设计条目，不能建立完整 design 台账"
    warnings.push(message)
    parseIssues.push({ code: "E_LEDGER_CHAPTER_EMPTY", chapter: 8, message })
  }
  parseIssues.push(...design.issues)
  requirements.push(...design.requirements)

  for (const collection of ["acceptanceItems", "deliveryObjects"] as const) {
    const type = MODEL_COLLECTION_TYPE[collection]
    const chapter = 9
    const previousByCode = new Map(
      (previous?.[collection] ?? []).map((item) => [normalizedCode(item.code), item]),
    )
    for (const item of model[collection]) {
      const fields = modelItemFields(item)
      const changeStatus = modelChangeStatus(
        item,
        previousByCode.get(normalizedCode(item.code)),
        hasPreviousModel,
      )
      requirements.push({
        id: normalizeCode(item.code),
        type,
        ...(item.name || fields.name ? { name: item.name || fields.name } : {}),
        chapter,
        content: stableFields(fields),
        fields,
        fieldRows: [fields],
        contentHash: item.contentHash ?? stableDigest(stableFields(fields)),
        sourceLocation: { chapter, line: chapterLines.get(9) ?? 1 },
        changeStatus,
        ...(changeStatus === "removed" ? { removed: true } : {}),
        status: "pending",
        implementationFiles: [],
        evidenceRefs: [],
      })
    }
  }

  const currentKey = new Map<string, LedgerRequirement>()
  for (const item of requirements) currentKey.set(`${item.type}:${item.id.toUpperCase()}`, item)
  const removed: LedgerRequirement[] = []
  if (previous) {
    for (const collection of MODEL_COLLECTIONS) {
      const type = MODEL_COLLECTION_TYPE[collection]
      for (const before of previous[collection]) {
        const id = normalizeCode(before.code)
        if (currentKey.has(`${type}:${id.toUpperCase()}`)) continue
        const fields = modelItemFields(before)
        removed.push({
          id,
          type,
          ...(before.name ? { name: before.name } : {}),
          chapter: MODEL_COLLECTION_CHAPTER[collection],
          content: stableFields(fields),
          fields,
          fieldRows: [fields],
          contentHash: before.contentHash ?? stableDigest(stableFields(fields)),
          sourceLocation: { chapter: MODEL_COLLECTION_CHAPTER[collection], line: 1 },
          changeStatus: "removed",
          removed: true,
          status: "stale",
          implementationFiles: [],
          evidenceRefs: [],
        })
      }
    }
  }

  if (options.historyWarning) warnings.push(options.historyWarning)
  const counts = emptyCounts()
  const changeCounts = emptyChangeCounts()
  for (const item of requirements) {
    counts[item.type] += 1
    changeCounts[item.type][item.changeStatus] += 1
  }
  for (const item of removed) changeCounts[item.type].removed += 1
  const complete = missingChapters.length === 0 &&
    emptyChapters.length === 0 &&
    parseIssues.length === 0 &&
    requirements.some((item) => item.type !== "delivery" && item.type !== "acceptance")

  return {
    docHash: options.docHash,
    requirements,
    removed,
    counts,
    changeCounts,
    complete,
    missingChapters: [...new Set(missingChapters)].sort((a, b) => a - b),
    emptyChapters: [...new Set(emptyChapters)].sort((a, b) => a - b),
    parseIssues,
    warnings,
    ...(options.previousDocHash ? { previousDocHash: options.previousDocHash } : {}),
  }
}

/** 从模型台账生成指标缓存；不读取/正则解析 Markdown 第 5 章。 */
export function metricChangesFromLedger(ledger: DocLedger): LedgerMetricChanges {
  const changes: LedgerMetricChanges = { added: [], changed: [], removed: [], unchanged: [] }
  const deleted: string[] = []
  const adjusted: string[] = []
  for (const item of ledger.requirements.filter((entry) => entry.type === "metric")) {
    const code = item.id.toUpperCase()
    if (item.changeStatus !== "removed") changes[item.changeStatus]?.push(code)
    if (item.changeStatus === "removed" || /(?:删除|废弃|下线)/.test(item.fields.status ?? "")) {
      deleted.push(code)
      if (!changes.removed.includes(code)) changes.removed.push(code)
    }
    if (/(?:调整)/.test(item.fields.status ?? "")) adjusted.push(code)
  }
  for (const item of ledger.removed.filter((entry) => entry.type === "metric")) {
    if (!changes.removed.includes(item.id)) changes.removed.push(item.id)
  }
  changes.deleted = [...new Set(deleted)].sort()
  changes.adjusted = [...new Set(adjusted)].sort()
  for (const key of ["added", "changed", "removed", "unchanged"] as const) {
    changes[key] = [...new Set(changes[key])].sort()
  }
  return changes
}

export interface VerifiedLedgerResult {
  ledger: DocLedger | null
  code?: string
  message?: string
  issues: unknown[]
  model?: RequirementModel
  modelPath?: string
  document?: string
  documentHash?: string
}

function safeDesignModel(
  workspace: string,
  designModelPath: string | undefined,
  expectedHash?: string,
): { value?: unknown; warning?: string } {
  if (!designModelPath) return {}
  try {
    const root = path.resolve(workspace)
    const absolute = path.resolve(root, designModelPath)
    const relative = path.relative(root, absolute)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return { warning: "designModelPath 越界，第 8 章回退为只读 Markdown 投影" }
    }
    const content = fs.readFileSync(absolute, "utf8")
    if (expectedHash && normalizeHash(expectedHash) !== sha256(content)) {
      return { warning: "设计模型 hash 与 facts 不一致，第 8 章回退为只读 Markdown 投影" }
    }
    return { value: JSON.parse(content) as unknown }
  } catch (error) {
    return { warning: `设计模型不可读，第 8 章回退为只读 Markdown 投影：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 严格生产读取：模型缺失/stale/invalid 时返回错误，不构造空台账。 */
export function readVerifiedDocLedger(
  workspace: string,
  docPath: string,
  expectedDocHash?: string,
  options: {
    useHistory?: boolean
    designModelPath?: string
    designModelHash?: string
  } = {},
): VerifiedLedgerResult {
  let verified: ReturnType<typeof loadVerifiedRequirementModel>
  try {
    verified = loadVerifiedRequirementModel({ workspace, docPath, expectedDocHash })
  } catch (error) {
    return {
      ledger: null,
      code: "E_REQUIREMENT_MODEL_INVALID",
      message: error instanceof Error ? error.message : String(error),
      issues: [],
    }
  }
  if (!verified.ok || !verified.model || !verified.document) {
    return {
      ledger: null,
      code: verified.code ?? "E_REQUIREMENT_MODEL_INVALID",
      message: verified.message,
      issues: verified.issues,
      modelPath: verified.modelPath,
      ...(verified.document !== undefined ? { document: verified.document } : {}),
      ...(verified.documentHash ? { documentHash: verified.documentHash } : {}),
    }
  }
  const docHash = verified.documentHash ?? sha256(verified.document)
  const previous = options.useHistory === false
    ? { model: null }
    : loadPreviousDeliveredRequirementModel({ workspace, docPath, currentDocHash: docHash })
  const design = safeDesignModel(workspace, options.designModelPath, options.designModelHash)
  const ledger = parseModelLedger(verified.model, {
    docHash,
    document: verified.document,
    previousModel: previous.model,
    previousDocument: previous.previousDocument,
    previousDocHash: previous.previousDocHash,
    designModel: design.value,
    designModelPath: options.designModelPath,
    historyWarning: previous.warning,
  })
  if (design.warning) ledger.warnings.push(design.warning)
  return {
    ledger,
    issues: [],
    model: verified.model,
    modelPath: verified.modelPath,
    document: verified.document,
    documentHash: docHash,
  }
}

/** 兼容旧调用的严格入口：任何模型/hash 失效都返回 null，绝不回退 Markdown。 */
export function readDocLedger(
  workspace: string,
  docPath: string,
  expectedDocHash?: string,
  options: { useHistory?: boolean; designModelPath?: string; designModelHash?: string } = {},
): DocLedger | null {
  return readVerifiedDocLedger(workspace, docPath, expectedDocHash, options).ledger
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
    (item) => item.type !== "delivery" && item.type !== "acceptance" &&
      item.changeStatus !== "removed" &&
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
