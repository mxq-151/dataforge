/**
 * docs-validate：校验 9 章、指标 12 项、清洗规则与质检规则字段。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { readTextFile } from "../../shared/lib/util"
import { DOC_CHAPTERS } from "./build-outline"

export interface DocIssue {
  code: string
  message: string
  severity: "error" | "warning"
}

export const validateTool: ToolDefinition<{ path: string }, Record<string, unknown>> = {
  name: "docs-validate",
  description:
    "校验已写入的文档：9 章齐全；指标定义含 12 项；清洗规则与质检规则必填字段齐全；缺清洗规则直接判失败。",
  inputSchema: z.object({ path: z.string().min(1) }),
  outputSchema: z.any(),
  execute(args, ctx) {
    const document = readTextFile(ctx.workspace, args.path)
    return validateDocument(document) as unknown as Record<string, unknown>
  },
}

export function validateDocument(document: string): {
  ok: boolean
  issues: DocIssue[]
  chapterCount: number
  metricCount: number
  cleaningRuleCount: number
  qaRuleCount: number
} {
  const issues: DocIssue[] = []
  let chapterCount = 0
  for (const chapter of DOC_CHAPTERS) {
    const pattern = new RegExp(`^##\\s*${chapter.no}\\.\\s*${escapeRegExp(chapter.title)}`, "m")
    if (pattern.test(document)) {
      chapterCount += 1
    } else {
      issues.push({
        code: `E_CHAPTER_${chapter.no}`,
        message: `缺少第 ${chapter.no} 章「${chapter.title}」或标题被修改`,
        severity: "error",
      })
    }
  }

  const metricCount = countMetricBlocks(document)
  if (metricCount === 0) {
    issues.push({ code: "E_METRIC_EMPTY", message: "指标定义为空", severity: "error" })
  } else {
    for (const field of [
      "指标编码",
      "指标名称",
      "业务含义",
      "所属业务域",
      "计算口径",
      "统计粒度",
      "时间维度",
      "过滤条件",
      "数据来源",
      "单位",
      "精度",
      "负责人",
    ]) {
      if (!document.includes(field)) {
        issues.push({ code: "E_METRIC_FIELD", message: `指标定义缺少字段：${field}`, severity: "error" })
      }
    }
  }

  const cleaningRuleCount = countBlocks(document, /(规则编码|规则编码\s*[：:])/g)
  if (cleaningRuleCount === 0) {
    issues.push({ code: "E_CLEANING_EMPTY", message: "缺少数据清洗规则", severity: "error" })
  }
  for (const field of ["阶段", "动作", "目标", "规则表达式", "异常处理", "优先级", "生效版本"]) {
    if (cleaningRuleCount > 0 && !document.includes(field)) {
      issues.push({ code: "E_CLEANING_FIELD", message: `清洗规则缺少字段：${field}`, severity: "error" })
    }
  }

  const qaRuleCount = countBlocks(document, /(质检规则|规则类型)/g)
  for (const field of ["规则类型", "目标", "严重级别", "处理方式", "负责人"]) {
    if (qaRuleCount > 0 && !document.includes(field)) {
      issues.push({ code: "E_QA_FIELD", message: `质检规则缺少字段：${field}`, severity: "warning" })
    }
  }

  const hasError = issues.some((issue) => issue.severity === "error")
  return {
    ok: !hasError,
    issues,
    chapterCount,
    metricCount,
    cleaningRuleCount,
    qaRuleCount,
  }
}

function countMetricBlocks(document: string): number {
  const matches = document.match(/指标编码/g)
  return matches ? matches.length : 0
}

function countBlocks(document: string, pattern: RegExp): number {
  const matches = document.match(pattern)
  return matches ? matches.length : 0
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
