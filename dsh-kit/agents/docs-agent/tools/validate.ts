/**
 * docs-validate：按章切片校验。
 *
 * v2（按章切片）：先用 `## N.` 章标题把文档切成章节切片，再对每章应用自己的
 * 规则表（CHAPTER_RULES）——字段词必须出现在**对应章节内**（旧版是全文
 * includes，字段写错章节也能通过）；issue 带 chapter 定位，能直接告诉模型
 * 哪一章缺什么。第 8 章补设计侧机械校验：ODS/DWD/DWS 分层缺失判失败
 * （E_DESIGN_LAYER），来源/粒度/分区/调度要素缺失给 warning（W_DESIGN_ELEMENT）。
 */
import { z } from "zod"
import { successObjectSchema, ToolIssueSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { readTextFile } from "../../../shared/lib/util"
import { DOC_CHAPTERS } from "./build-outline"

export interface DocIssue {
  code: string
  message: string
  severity: "error" | "warning"
  /** 缺陷所在章节号（按章切片校验时提供）。 */
  chapter?: number
}

export const validateTool: ToolDefinition<{ path: string }, Record<string, unknown>> = {
  name: "docs-validate",
  description:
    "按章切片校验已写入的文档：9 章齐全；指标（第 5 章）/清洗（第 6 章）/质检（第 7 章）字段必须写在对应章节内；第 8 章必须有 ODS/DWD/DWS 分层与字段来源映射；缺清洗规则或缺分层直接判失败。条目数按对应表头表格的数据行统计，并回传 metricCodes/cleaningRuleCodes/qaRuleCodes。",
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
  }),
  execute(args, ctx) {
    const document = readTextFile(ctx.workspace, args.path)
    return validateDocument(document) as unknown as Record<string, unknown>
  },
}

/**
 * 把文档按 `## N.` 章标题切片。`## 8.1` 这类子编号不算新章（`(?!\d)` 负向
 * 断言），切片包含标题行本身；同号重复标题取第一个。
 */
export function sliceChapters(document: string): Map<number, string> {
  const re = /^##\s*(\d+)\.(?!\d)\s*/gm
  const marks: Array<{ no: number; start: number }> = []
  for (const match of document.matchAll(re)) {
    marks.push({ no: Number(match[1]), start: match.index ?? 0 })
  }
  const slices = new Map<number, string>()
  for (let index = 0; index < marks.length; index += 1) {
    if (slices.has(marks[index].no)) continue
    const end = index + 1 < marks.length ? marks[index + 1].start : document.length
    slices.set(marks[index].no, document.slice(marks[index].start, end))
  }
  return slices
}

/** 每章的内容格式规则：字段词必须出现在本章切片内；锚点词计数兼做条目数。 */
interface ChapterRule {
  no: number
  /** 本章内必须出现的字段词。 */
  fields?: string[]
  fieldCode?: string
  fieldSeverity?: "error" | "warning"
  /** 条目锚点词：本章内出现次数作为该类条目数回传。 */
  itemAnchor?: string
  itemEmptyCode?: string
  itemEmptyMessage?: string
  /** 本章内必须出现的要素词组（全部出现才通过）。 */
  elements?: Array<{ words: string[]; code: string; message: string; severity: "error" | "warning" }>
}

const CHAPTER_RULES: ChapterRule[] = [
  {
    no: 5,
    fields: [
      "指标编码",
      "指标名称",
      "业务含义",
      "所属业务域",
      "计算口径",
      "统计粒度",
      "时间维度",
      "可下钻维度",
      "过滤条件",
      "数据来源",
      "单位",
      "精度",
      "负责人",
    ],
    fieldCode: "E_METRIC_FIELD",
    fieldSeverity: "error",
    itemAnchor: "指标编码",
    itemEmptyCode: "E_METRIC_EMPTY",
    itemEmptyMessage: "第 5 章指标定义为空",
  },
  {
    no: 6,
    fields: ["阶段", "动作", "目标", "规则表达式", "异常处理", "优先级", "生效版本"],
    fieldCode: "E_CLEANING_FIELD",
    fieldSeverity: "error",
    itemAnchor: "规则编码",
    itemEmptyCode: "E_CLEANING_EMPTY",
    itemEmptyMessage: "第 6 章缺少数据清洗规则",
  },
  {
    no: 7,
    fields: ["规则类型", "目标", "严重级别", "处理方式", "负责人"],
    fieldCode: "E_QA_FIELD",
    fieldSeverity: "warning",
    itemAnchor: "规则类型",
  },
  {
    no: 8,
    elements: [
      { words: ["ODS", "DWD", "DWS"], code: "E_DESIGN_LAYER", message: "第 8 章缺少数仓分层（需出现 ODS/DWD/DWS）", severity: "error" },
      { words: ["来源"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见字段来源映射", severity: "warning" },
      { words: ["粒度"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见统计粒度说明", severity: "warning" },
      { words: ["分区"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见分区设计", severity: "warning" },
      { words: ["调度"], code: "W_DESIGN_ELEMENT", message: "第 8 章未见调度依赖", severity: "warning" },
    ],
  },
]

function chapterTitle(no: number): string {
  return DOC_CHAPTERS.find((chapter) => chapter.no === no)?.title ?? String(no)
}

function countOccurrences(text: string, word: string): number {
  if (!word) return 0
  return text.split(word).length - 1
}

/**
 * 统计表头包含 anchor 的 Markdown 表格的数据行首列。
 *
 * 旧实现用 `countOccurrences` 数锚点词，单张表只有表头出现一次，
 * 于是 11 条规则被误报成 1 条，审查会据此误判“规则缺失”。这里改为按行计数。
 */
function tableRows(slice: string, anchor: string): string[] {
  const lines = slice.split(/\r?\n/)
  const rows: string[] = []
  let headerMatched: boolean | null = null
  let rowsInTable: string[] = []
  const flush = (): void => {
    if (headerMatched) rows.push(...rowsInTable)
    headerMatched = null
    rowsInTable = []
  }
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) {
      flush()
      continue
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim())
    if (headerMatched === null) {
      headerMatched = cells.some((cell) => cell.includes(anchor))
      continue
    }
    // 相邻表格之间可能没有空行：首列再次出现锚点词时视为新表头。
    if (cells[0]?.includes(anchor)) {
      flush()
      headerMatched = true
      continue
    }
    // 分隔行：| --- | :---: |
    if (cells.every((cell) => cell === "" || /^:?-{2,}:?$/.test(cell))) continue
    if (headerMatched && cells[0]) rowsInTable.push(cells[0])
  }
  flush()
  return rows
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
  const slices = sliceChapters(document)
  let chapterCount = 0
  for (const chapter of DOC_CHAPTERS) {
    const pattern = new RegExp(`^##\\s*${chapter.no}\\.\\s*${escapeRegExp(chapter.title)}`, "m")
    if (pattern.test(document)) {
      chapterCount += 1
    } else {
      issues.push({
        chapter: chapter.no,
        code: `E_CHAPTER_${chapter.no}`,
        message: `缺少第 ${chapter.no} 章「${chapter.title}」或标题被修改`,
        severity: "error",
      })
    }
  }

  let metricCount = 0
  let cleaningRuleCount = 0
  let qaRuleCount = 0
  let metricCodes: string[] = []
  let cleaningRuleCodes: string[] = []
  let qaRuleCodes: string[] = []
  for (const rule of CHAPTER_RULES) {
    const slice = slices.get(rule.no)
    // 缺章已由 E_CHAPTER_N 报错；没有切片就不重复报字段缺失。
    if (slice === undefined) continue
    if (rule.itemAnchor) {
      // 同一章节可能同时有“定义表”和“血缘/落位核验表”，按唯一编码计数，
      // 避免同一指标/规则被重复统计成两条。
      const rows = tableRows(slice, rule.itemAnchor)
      const codes = [...new Set(rows.filter(Boolean))]
      const count = codes.length > 0 ? codes.length : countOccurrences(slice, rule.itemAnchor)
      if (rule.no === 5) {
        metricCount = count
        metricCodes = codes
      }
      if (rule.no === 6) {
        cleaningRuleCount = count
        cleaningRuleCodes = codes
      }
      if (rule.no === 7) {
        qaRuleCount = count
        qaRuleCodes = codes
      }
      if (rule.itemEmptyCode && count === 0) {
        issues.push({ chapter: rule.no, code: rule.itemEmptyCode, message: rule.itemEmptyMessage, severity: "error" })
      }
    }
    for (const field of rule.fields ?? []) {
      if (!slice.includes(field)) {
        issues.push({
          chapter: rule.no,
          code: rule.fieldCode ?? "E_FIELD_MISSING",
          message: `第 ${rule.no} 章「${chapterTitle(rule.no)}」缺少字段：${field}`,
          severity: rule.fieldSeverity ?? "error",
        })
      }
    }
    for (const element of rule.elements ?? []) {
      const missing = element.words.filter((word) => !slice.includes(word))
      if (missing.length > 0) {
        issues.push({
          chapter: rule.no,
          code: element.code,
          message:
            element.message + (element.words.length > 1 && missing.length < element.words.length ? `（缺 ${missing.join("/")}）` : ""),
          severity: element.severity,
        })
      }
    }
  }

  // 指标编码/名称是稳定标识：临时标记会让增量更新时产生“改名”，直接判失败。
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

  const hasError = issues.some((issue) => issue.severity === "error")
  return {
    ok: !hasError,
    issues,
    chapterCount,
    metricCount,
    cleaningRuleCount,
    qaRuleCount,
    metricCodes,
    cleaningRuleCodes,
    qaRuleCodes,
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
