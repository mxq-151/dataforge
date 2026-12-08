/**
 * docs-validate：固定大纲、真实条目和交付单一事实源校验。
 *
 * 结构规则：
 * - 必须恰好为 1..9 章，编号、标题、顺序完全匹配；重复章、额外数字章均为 error；
 * - `## 8.1` 等子编号属于第 8 章，不是新章；
 * - 第 5/6/7 章按表头定位编码与业务列，同一编码跨定义表/核验表的字段会合并，
 *   只有编码或说明文字不能替代完整定义；
 * - 计数与编码数组来自同一组非空稳定编码，解析不到就是 0，不再用锚点出现次数兜底。
 */
import { z } from "zod"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { readTextFile, sha256 } from "../../../shared/lib/util"
import { DOC_CHAPTERS } from "./build-outline"
import { preflightRequirementModel } from "../lib/requirement-preflight"
import { loadVerifiedRequirementModel } from "../../../shared/requirement-model/store"
import {
  findColumn,
  isPlaceholder,
  normalizeCode,
  parseMarkdownTables,
  parseRequirementDocument,
  sliceChapters as sliceSharedChapters,
  fieldsForKind,
  type FieldDefinition as SharedFieldDefinition,
  type RequirementDocumentModel,
} from "../../../../theia-ext/src/common/requirement-document"

export interface DocIssue {
  code: string
  message: string
  severity: "error" | "warning"
  chapter?: number
}

export { contractVocabularyOf } from "../../../shared/lib/server-contract"

type FieldSpec = SharedFieldDefinition

const CHAPTER_FIELDS: Record<number, FieldSpec[]> = {
  5: fieldsForKind("metric"),
  6: fieldsForKind("cleaning"),
  7: fieldsForKind("quality"),
}

function requiredInChapter(field: FieldSpec, chapterNo: number): boolean {
  if (chapterNo === 7 && (field.key === "handling" || field.key === "owner")) return false
  return field.requiredInDefinition
}

/** 第 6 章旧“目标”字段与拆分后的目标表/目标字段是同一必填语义组。 */
function fieldValue(values: Record<string, string>, key: string): string {
  if (key !== "target") return values[key] ?? ""
  return values.target ?? values.targetTable ?? values.targetFields ?? ""
}

function validationFields(chapterNo: number): FieldSpec[] {
  return CHAPTER_FIELDS[chapterNo].filter((field) =>
    field.requiredInDefinition || (chapterNo === 7 && (field.key === "handling" || field.key === "owner")),
  )
}

const EMPTY_CODES: Record<number, { code: string; message: string }> = {
  5: { code: "E_METRIC_EMPTY", message: "第 5 章指标定义为空：没有解析到任何指标编码（表格数据行或「指标编码：X」标注）" },
  6: { code: "E_CLEANING_EMPTY", message: "第 6 章缺少数据清洗规则：没有解析到任何规则编码" },
  7: { code: "E_QA_EMPTY", message: "第 7 章缺少数据质检规则：没有解析到任何规则编码" },
}

export const validateTool: ToolDefinition<{ path: string }, Record<string, unknown>> = {
  name: "docs-validate",
  description:
    "按固定 9 章和真实表格校验需求文档：编号/标题/顺序必须完全匹配，禁止重复章和额外数字章；第 5/6/7 章逐编码合并并校验必填列，空表、占位值和只有字段名不能通过；质检核心字段缺失为 error。另检查发布版本泄漏、过程信息、重复问题索引、跨章表达式复制和第 8 章落点。",
  inputSchema: z.object({ path: z.string().min(1) }),
  outputSchema: successObjectSchema({
    ok: z.boolean(),
    issues: z.array(ToolIssueSchema),
    chapterCount: z.number(),
    metricCount: z.number(),
    cleaningRuleCount: z.number(),
    qaRuleCount: z.number(),
    metricCodes: z.array(z.string()),
    cleaningRuleCodes: z.array(z.string()),
    qaRuleCodes: z.array(z.string()),
    docHash: z.string(),
    vocabulary: z.record(z.string(), z.array(z.string())),
  }),
  async execute(args, ctx) {
    const document = readTextFile(ctx.workspace, args.path)
    const mechanical = validateDocument(document)
    const model = loadVerifiedRequirementModel({ workspace: ctx.workspace, docPath: args.path })
    const preflight = model.ok && model.model
      ? preflightRequirementModel(model.model)
      : null
    const modelIssues = model.ok ? [] : [{
      code: model.code ?? "E_REQUIREMENT_MODEL_INVALID",
      severity: "error" as const,
      message: model.message ?? "结构化需求模型无效",
    }]
    const recordIssues = !preflight || preflight.ok ? [] : preflight.issues.map((issue) => ({
      code: issue.code,
      severity: "error" as const,
      itemType: issue.itemType,
      itemRef: issue.itemRef,
      message: issue.message,
    }))
    const result = {
      ...mechanical,
      ok: mechanical.ok && model.ok && Boolean(preflight?.ok),
      issues: [...mechanical.issues, ...modelIssues, ...recordIssues],
      requirementModel: {
        status: model.ok ? "passed" : model.code ?? "failed",
        ...(model.modelPath ? { modelPath: model.modelPath } : {}),
      },
      recordMapping: {
        status: preflight?.ok ? "passed" : "failed",
        issues: recordIssues,
      },
    } as unknown as Record<string, unknown>
    let vocabulary: Record<string, string[]> = {}
    const contractWarnings: string[] = []
    try {
      const { loadServerContract, contractVocabularyOf } = await import("../../../shared/lib/server-contract")
      const { publishVersionOf } = await import("../../../shared/lib/context")
      const contract = await loadServerContract(publishVersionOf(ctx))
      vocabulary = contractVocabularyOf(contract)
      if (Object.keys(vocabulary).length === 0) contractWarnings.push("服务端词表为空，枚举值未完成预校验")
      contractWarnings.push(...contract.warnings)
    } catch (error) {
      contractWarnings.push(`服务端契约不可用：${error instanceof Error ? error.message : String(error)}`)
    }
    return {
      ...result,
      docHash: sha256(document),
      vocabulary,
      contractValidation: {
        status: Object.keys(vocabulary).length > 0 ? "available" : "unavailable",
        warnings: [...new Set(contractWarnings)],
      },
    }
  },
}

interface ChapterMark {
  no: number
  title: string
  start: number
}

function chapterMarks(document: string): ChapterMark[] {
  const marks: ChapterMark[] = []
  const re = /^##[ \t]*(\d+)\.(?!\d)[ \t]*([^\n]*)$/gm
  for (const match of document.matchAll(re)) {
    marks.push({ no: Number(match[1]), title: match[2].trim(), start: match.index ?? 0 })
  }
  return marks
}

/** 按 `## N.` 切章；同号重复时保留第一份用于内容诊断，结构错误仍会单独上报。 */
export function sliceChapters(document: string): Map<number, string> {
  return sliceSharedChapters(document)
}

interface ParsedEntries {
  codes: string[]
  fieldsByCode: Map<string, Record<string, string>>
  rowCount: number
  codeColumnMissingRows: number
  /** 定义表中逐行缺失的必填列；跨行合并不能抹去某一数据行的空值。 */
  rowMissing: Map<string, Set<string>>
}

function aliasesForLabeled(fields: FieldSpec[]): Record<string, string[]> {
  return Object.fromEntries(fields.filter((field) => field.key !== "code").map((field) => [field.key, field.aliases]))
}

/**
 * 合并同一编码在多张表/标注列表中的字段。引用表只提供编码，不会覆盖定义表中
 * 的完整值；后出现的非占位值可补齐先前缺失列。
 */
export function parseChapterEntries(
  chapter: string | undefined,
  chapterNo: number,
  model?: RequirementDocumentModel,
): ParsedEntries {
  const fields = CHAPTER_FIELDS[chapterNo]
  if (!chapter || !fields) {
    return { codes: [], fieldsByCode: new Map(), rowCount: 0, codeColumnMissingRows: 0, rowMissing: new Map() }
  }
  const shared = model ?? parseRequirementDocument(chapter)
  const kind = chapterNo === 5 ? "metric" : chapterNo === 6 ? "cleaning" : "quality"
  const chapterModel = shared.parsed.chaptersByNo.get(chapterNo) ??
    shared.parsed.chapters.find(item => item.text === chapter)
  const chapterEntries = shared.entries.filter(entry =>
    entry.kind === kind && (!chapterModel || entry.chapter === chapterNo),
  )
  const labeledEntries = shared.labeledEntries.filter(entry => entry.kind === kind)
  const fieldsByCode = new Map<string, Record<string, string>>()
  const codes = new Set<string>()
  const rowMissing = new Map<string, Set<string>>()
  let rowCount = 0
  let codeColumnMissingRows = 0

  const merge = (code: string, values: Record<string, string>): void => {
    const normalized = normalizeCode(code)
    if (!normalized) return
    codes.add(normalized)
    const current = fieldsByCode.get(normalized) ?? {}
    for (const [key, value] of Object.entries(values)) {
      if (!value || isPlaceholder(value)) continue
      if (!current[key] || isPlaceholder(current[key])) current[key] = value
    }
    current.code = normalized
    fieldsByCode.set(normalized, current)
  }

  for (const entry of chapterEntries) {
    rowCount += 1
    const code = entry.code
    if (!code) {
      if (entry.classification.role === "definition") codeColumnMissingRows += 1
      continue
    }
    merge(code, entry.fields)
    if (entry.classification.role !== "definition") continue
    for (const field of validationFields(chapterNo).filter(item => item.key !== "code")) {
      if (field.key === "target" && (entry.fields.targetTable || entry.fields.targetFields)) {
        // 目标表/目标字段列已经提供目标语义；只检查实际存在的列是否为空。
        const targetColumns = [entry.classification.columns.targetTable, entry.classification.columns.targetFields]
          .filter((column): column is number => column !== undefined)
        const emptyDeclaredTarget = targetColumns.some(column => {
          const value = entry.row.cells[column]?.value ?? ""
          return !value || isPlaceholder(value)
        })
        if (!entry.classification.columns.target && emptyDeclaredTarget) {
          const missing = rowMissing.get(code) ?? new Set<string>()
          missing.add(field.label)
          rowMissing.set(code, missing)
        }
        continue
      }
      const column = entry.classification.columns[field.key]
      if (column === undefined) continue
      const value = entry.row.cells[column]?.value ?? ""
      if (requiredInChapter(field, chapterNo) && (!value || isPlaceholder(value))) {
        const missing = rowMissing.get(code) ?? new Set<string>()
        missing.add(field.label)
        rowMissing.set(code, missing)
      }
    }
  }

  for (const item of labeledEntries) merge(item.code, item.fields)
  codeColumnMissingRows = shared.issues.filter(issue =>
    issue.code === "E_TABLE_CODE_MISSING" &&
    (!chapterModel || issue.source.chapter === chapterNo),
  ).length
  return { codes: [...codes], fieldsByCode, rowCount, codeColumnMissingRows, rowMissing }
}

function validateChapterFields(
  chapterNo: number,
  chapter: string,
  entries: ParsedEntries,
  issues: DocIssue[],
): void {
  const fields = CHAPTER_FIELDS[chapterNo]
  if (!fields) return
  const fieldCode = `E_${chapterNo === 5 ? "METRIC" : chapterNo === 6 ? "CLEANING" : "QA"}_FIELD`
  const tables = parseMarkdownTables(chapter)
  for (const field of validationFields(chapterNo)) {
    if (field.key === "code") continue
    const inTable = tables.some((table) => findColumn(table.header, field.aliases) >= 0)
    const inLabeled = new RegExp(`(?:${field.aliases.map(escapeRegExp).join("|")})\\s*[：:]`).test(chapter)
    if (!inTable && !inLabeled && !chapter.includes(field.label)) {
      const required = requiredInChapter(field, chapterNo)
      issues.push({
        chapter: chapterNo,
        code: fieldCode,
        message: `第 ${chapterNo} 章缺少字段：${field.label}`,
        severity: required || chapterNo !== 7 ? "error" : "warning",
      })
    }
  }

  if (entries.codeColumnMissingRows > 0) {
    issues.push({
      chapter: chapterNo,
      code: "E_ROW_CODE_MISSING",
      message: `第 ${chapterNo} 章有 ${entries.codeColumnMissingRows} 行条目缺少有效稳定编码；表头/说明文字不能作为条目`,
      severity: "error",
    })
  }

  for (const [code, values] of entries.fieldsByCode) {
    const missing = new Set<string>(entries.rowMissing.get(code) ?? [])
    for (const field of validationFields(chapterNo).filter((field) => requiredInChapter(field, chapterNo) && field.key !== "code")) {
      const value = fieldValue(values, field.key)
      if (!value || isPlaceholder(value)) missing.add(field.label)
    }
    if (missing.size > 0) {
      issues.push({
        chapter: chapterNo,
        code: "E_ROW_FIELD_MISSING",
        message: `第 ${chapterNo} 章条目「${code}」缺少必填内容（含重复编码定义行的空单元格）：${[...missing].join("、")}`,
        severity: "error",
      })
    }
    if (chapterNo === 7) {
      const optionalMissing = fields.filter((field) => !requiredInChapter(field, chapterNo) && !values[field.key])
      if (optionalMissing.length > 0) {
        issues.push({
          chapter: chapterNo,
          code: "W_QA_ROW_FIELD",
          message: `第 7 章质检规则「${code}」建议补充：${optionalMissing.map((field) => field.label).join("、")}`,
          severity: "warning",
        })
      }
    }
  }
}

const PROCESS_INFO_RE =
  /\b(?:docs-discover-context|docs-ontology-relations|docs-ontology-infer|docs-read|docs-write|docs-validate|ddl-write)\s*\(|truncated\s*[=＝]\s*true|已收窄|nextOffset/i
const VERSION_INFO_RE = /\b(?:publishVersion|publicVersion|stateRevision|currentPublishVersion)\b|(?:\bpublish(?:\s+version)?\s*#?\s*v?\d+|(?:固定|当前)?发布版本(?:号)?\s*[:：#=]?\s*v?\d+)/i

function expressionKeys(text: string): string[] {
  const values = new Set<string>()
  const consider = (raw: string): void => {
    const line = raw.trim().replace(/^[-*|`\s]+|[|`\s]+$/g, "").replace(/\s+/g, " ")
    if (line.length < 40 || !/[=()<>]|IN\s*\(|IS\s+NOT\s+NULL/i.test(line)) return
    values.add(line)
  }
  for (const table of parseMarkdownTables(text)) {
    for (const row of table.rows) for (const cell of row.cells) consider(cell.value)
  }
  for (const line of text.split(/\r?\n/)) consider(line)
  return [...values]
}

function lintRedundancy(document: string, slices: Map<number, string>, entries: Record<number, ParsedEntries>): DocIssue[] {
  const issues: DocIssue[] = []
  const versionTokens = new Set<string>()
  for (const match of document.matchAll(new RegExp(VERSION_INFO_RE.source, "gi"))) versionTokens.add(match[0])
  if (versionTokens.size > 0) {
    const chapter = [...slices.entries()].find(([, body]) => VERSION_INFO_RE.test(body))?.[0]
    issues.push({
      chapter,
      code: "E_PROCESS_VERSION",
      message: `交付正文不得包含发布版本号等内部标识：${[...versionTokens].join("、")}；版本钉定属于运行事实，不进入文档`,
      severity: "error",
    })
  }

  if (PROCESS_INFO_RE.test(document)) {
    const chapter = [...slices.entries()].find(([, body]) => PROCESS_INFO_RE.test(body))?.[0]
    issues.push({
      chapter,
      code: "W_PROCESS_INFO",
      message: "交付正文包含工具调用过程/检索截断等运行信息；这些属于运行事实与审计记录，请从交付正文移除",
      severity: "warning",
    })
  }

  const exprChapters = new Map<string, Set<number>>()
  for (const [no, body] of slices) {
    for (const key of expressionKeys(body)) {
      const set = exprChapters.get(key) ?? new Set<number>()
      set.add(no)
      exprChapters.set(key, set)
    }
  }
  const duplicated = [...exprChapters.entries()].filter(([, chapters]) => chapters.size >= 3)
  if (duplicated.length > 0) {
    issues.push({
      code: "W_CROSS_CHAPTER_DUP",
      message: `同一完整表达式在 ${duplicated.length} 处跨至少 3 章重复出现；口径/阈值应以第 5/6/7 章定义章为唯一来源，其他章节改为引用编码或落点`,
      severity: "warning",
    })
  }

  const qChapters = new Map<string, Set<number>>()
  for (const [no, body] of slices) {
    for (const table of parseMarkdownTables(body)) {
      const questionColumn = findColumn(table.header, ["问题编号", "编号", "Q编号"])
      if (questionColumn < 0) continue
      for (const row of table.rows) {
        const code = normalizeCode(row.cells[questionColumn]?.value).toUpperCase()
        if (!/^Q\d{1,3}$/.test(code)) continue
        const set = qChapters.get(code) ?? new Set<number>()
        set.add(no)
        qChapters.set(code, set)
      }
    }
  }
  const dupQ = [...qChapters.entries()].filter(([, chapters]) => chapters.size >= 2).map(([code]) => code)
  if (dupQ.length > 0) {
    issues.push({
      code: "W_DUP_QUESTION_INDEX",
      message: `待确认问题 ${dupQ.slice(0, 8).join("、")} 在多个章节重复维护索引；问题只应在第 1 章索引一次，其他章节用编号引用`,
      severity: "warning",
    })
  }

  const design = slices.get(8) ?? ""
  if (design) {
    const missing: string[] = []
    for (const chapterNo of [5, 6, 7]) {
      for (const code of entries[chapterNo]?.codes ?? []) {
        if (!design.includes(code)) missing.push(code)
      }
    }
    if (missing.length > 0) {
      issues.push({
        chapter: 8,
        code: "W_DESIGN_REQUIREMENT_LANDING",
        message: `第 8 章未引用以下指标/规则编码，无法核对落位：${[...new Set(missing)].slice(0, 12).join("、")}${missing.length > 12 ? ` 等 ${missing.length} 项` : ""}；请补充目标表/阶段/落点，不要复制完整口径或表达式`,
        severity: "warning",
      })
    }
  }

  return issues
}

export function validateDocument(document: string): {
  ok: boolean
  issues: DocIssue[]
  chapterCount: number
  metricCount: number
  cleaningRuleCount: number
  qaRuleCount: number
  metricCodes: string[]
  cleaningRuleCodes: string[]
  qaRuleCodes: string[]
} {
  const issues: DocIssue[] = []
  const marks = chapterMarks(document)
  const counts = new Map<number, number>()
  for (const mark of marks) counts.set(mark.no, (counts.get(mark.no) ?? 0) + 1)
  let chapterCount = 0

  DOC_CHAPTERS.forEach((chapter, index) => {
    const expectedAt = marks[index]
    const occurrences = counts.get(chapter.no) ?? 0
    if (occurrences === 0) {
      issues.push({
        chapter: chapter.no,
        code: `E_CHAPTER_${chapter.no}`,
        message: `缺少第 ${chapter.no} 章「${chapter.title}」或标题编号无法识别`,
        severity: "error",
      })
    } else {
      const matchingTitle = marks.some((mark) => mark.no === chapter.no && mark.title === chapter.title)
      if (matchingTitle) chapterCount += 1
      else {
        issues.push({
          chapter: chapter.no,
          code: `E_CHAPTER_${chapter.no}`,
          message: `第 ${chapter.no} 章标题必须逐字为「${chapter.title}」`,
          severity: "error",
        })
      }
    }
    if (occurrences > 1) {
      issues.push({
        chapter: chapter.no,
        code: "E_CHAPTER_DUP",
        message: `第 ${chapter.no} 章出现 ${occurrences} 次；同一章只允许出现一次，请合并内容`,
        severity: "error",
      })
    }
    if (expectedAt && (expectedAt.no !== chapter.no || expectedAt.title !== chapter.title)) {
      issues.push({
        chapter: chapter.no,
        code: "E_CHAPTER_ORDER",
        message: `章节顺序不符：第 ${index + 1} 个二级数字章应为「${chapter.no}. ${chapter.title}」，实际为「${expectedAt.no}. ${expectedAt.title}」`,
        severity: "error",
      })
    }
  })

  for (const [no, count] of counts) {
    if (DOC_CHAPTERS.some((chapter) => chapter.no === no)) continue
    issues.push({
      chapter: no,
      code: "E_CHAPTER_EXTRA",
      message: `出现编号为 ${no} 的额外章节（共 ${count} 次）；交付文档只允许固定 9 章`,
      severity: "error",
    })
  }

  const slices = sliceChapters(document)
  const sharedModel = parseRequirementDocument(document)
  const entries: Record<number, ParsedEntries> = {
    5: parseChapterEntries(slices.get(5), 5, sharedModel),
    6: parseChapterEntries(slices.get(6), 6, sharedModel),
    7: parseChapterEntries(slices.get(7), 7, sharedModel),
  }
  for (const no of [5, 6, 7]) {
    if (!slices.has(no)) continue
    validateChapterFields(no, slices.get(no) ?? "", entries[no], issues)
    if (entries[no].codes.length === 0) {
      const empty = EMPTY_CODES[no]
      issues.push({ chapter: no, code: empty.code, message: empty.message, severity: "error" })
    }
  }

  const chapter8 = slices.get(8) ?? ""
  if (chapter8) {
    const elements: Array<{ words: string[]; code: string; message: string; severity: "error" | "warning" }> = [
      { words: ["ODS", "DWD", "DWS"], code: "E_DESIGN_LAYER", message: "第 8 章缺少数仓分层（需出现 ODS/DWD/DWS）", severity: "error" },
      { words: ["来源"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见字段来源映射", severity: "warning" },
      { words: ["粒度"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见统计粒度说明", severity: "warning" },
      { words: ["分区"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见分区设计", severity: "warning" },
      { words: ["调度"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见调度依赖", severity: "warning" },
    ]
    for (const element of elements) {
      const missing = element.words.filter((word) => !chapter8.includes(word))
      if (missing.length > 0) {
        issues.push({
          chapter: 8,
          code: element.code,
          message: element.message + (element.words.length > 1 && missing.length < element.words.length ? `（缺 ${missing.join("/")}）` : ""),
          severity: element.severity,
        })
      }
    }
  }

  const chapter5Text = slices.get(5) ?? ""
  const temporaryTokens = [...new Set(chapter5Text.match(/\b(?:NEW|TMP|TEMP|TEST)_[A-Z0-9_]*/gi) ?? [])]
  if (temporaryTokens.length > 0) {
    issues.push({
      chapter: 5,
      code: "E_METRIC_CODE_TEMP",
      message: `第 5 章不得出现临时标记：${temporaryTokens.join("、")}；指标编码与名称首次定义即应使用最终值`,
      severity: "error",
    })
  }

  issues.push(...lintRedundancy(document, slices, entries))
  const hasError = issues.some((issue) => issue.severity === "error")
  return {
    ok: !hasError,
    issues,
    chapterCount,
    metricCount: entries[5].codes.length,
    cleaningRuleCount: entries[6].codes.length,
    qaRuleCount: entries[7].codes.length,
    metricCodes: entries[5].codes,
    cleaningRuleCodes: entries[6].codes,
    qaRuleCodes: entries[7].codes,
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
