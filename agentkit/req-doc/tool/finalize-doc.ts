/**
 * S3：渲染 + 按章写盘 + MD 校验（R16）。
 *
 * 最终产物只有 `requirement-docs/01_需求背景.md` … `09_待确认问题.md`：
 * - 增量合并按章文件进行，章节身份由文件路径决定，不再扫描整篇 `##` 标题；
 * - 交付映射写到 run 的 outputs，审查报告写到 reviews，两者都不进入最终业务目录；
 * - 同时写机器级 handoff 指针，供 dw-dev 在未显式给交付映射路径时定位。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  CHAPTERS,
  DOCS_DIR,
  activeRunId,
  chapterFileName,
  deliveryOutputPath,
  loadSections,
  nowIso,
  readJson,
  reqHandoffPath,
  reviewReportRunPath,
  ruleOf,
  updateJson,
  workPath,
  writeJsonAtomic,
  writeTextAtomic,
  type ChapterId,
} from "../lib/constants"
import { planRetention } from "../lib/retention"
import { refreshRunState } from "../lib/run-state"
import { checkBusinessName } from "../lib/business-name"
import { buildDeliveryMap } from "../lib/delivery"
import { compactIssues, hasError, validateMarkdown } from "../lib/md-validator"
import { renderChapterBody } from "../lib/render"
import {
  combineChapters,
  mergeChapters,
  readExistingDoc,
  writeDocFiles,
} from "../lib/doc-files"

type LogicReport = { issues: { code: string; severity: string; chapter: number; message: string }[] }
type ReviewReport = { findings: { id: string; severity: string; status: string; chapter: number; claim: string }[] }

function sameBusinessName(a: string | null, b: string): boolean {
  if (!a) return true
  return a.trim() === b.trim()
}

export default tool({
  description:
    "S3 收口（R16）：把 run 目录下的 sec1~sec9 渲染为 requirement-docs/ 下的 9 个章节文件，跑 Markdown 校验 R01–R07/R10/R15，检查 A/B 与 C 类结论，按章增量合并后原子写盘。任一门禁不过则不写盘并返回阻断原因。",
  args: {
    businessName: z.string().min(1),
    confirmed: z
      .boolean()
      .optional()
      .describe("仅在用户明确坚持「就用这个名字」时传 true，跳过业务名称校验；不要自行传 true"),
    dryRun: z.boolean().optional().describe("仅渲染与校验，不写盘"),
  },
  async execute(args, context) {
    const root = context.directory
    const rule = ruleOf("R16")
    const blocking: { code: string; message: string }[] = []

    const existingDoc = readExistingDoc(root, args.businessName)
    const layoutIssues = existingDoc.issues.filter((issue) => issue.code.startsWith("E16_CHAPTER_FILE_"))
    if (layoutIssues.length) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: layoutIssues[0].code,
        blocking: layoutIssues.slice(0, 5),
        wrote: false,
        message: "requirement-docs/ 现有章节文件不符合命名约定：先修正或移除冲突文件，再重新调用 finalize-doc。",
      })
    }

    // 同一工作区只保留一份需求文档：不允许静默覆盖另一个业务。
    if (existingDoc.exists && !sameBusinessName(existingDoc.businessNameFromDoc, args.businessName)) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: "E16_DOC_BUSINESS_CONFLICT",
        blocking: [
          {
            code: "E16_DOC_BUSINESS_CONFLICT",
            message: `requirement-docs/ 已属于「${existingDoc.businessNameFromDoc}」，与本次「${args.businessName}」不同；请确认是否替换（不会自动覆盖）。`,
          },
        ],
        wrote: false,
      })
    }

    // 兜底闸：即使 S0 被绕过，也不允许用一句对话当业务名新建文档。
    if (!existingDoc.exists) {
      const verdict = checkBusinessName(args.businessName, { confirmed: args.confirmed })
      if (!verdict.ok) {
        return JSON.stringify({
          ok: false,
          rule: rule.id,
          code: verdict.code,
          blocking: [{ code: verdict.code, message: verdict.reason }],
          hint: verdict.hint,
          wrote: false,
          message: "未写盘：传入的不是业务名称，按 hint 处理，不要重试。",
        })
      }
    }

    const sections = loadSections(root)
    const missing = CHAPTERS.filter((chapter) => sections[chapter.id] === undefined).map((chapter) => chapter.id)
    if (missing.length) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: rule.code,
        blocking: [{ code: "E16_SECTION_MISSING", message: `缺少章节结构化数据：${missing.join(",")}` }],
        wrote: false,
      })
    }

    const incoming: Partial<Record<ChapterId, string>> = {}
    for (const chapter of CHAPTERS) {
      incoming[chapter.id] = renderChapterBody(chapter.id, sections[chapter.id] as any)
    }
    const merged = mergeChapters(incoming, existingDoc.bodies)
    const markdown = combineChapters(args.businessName, merged.bodies)

    // R19：正文可以写，但交付映射不完整时不允许落盘——否则下游 G1/G3 无法机械消费。
    const delivery = buildDeliveryMap(args.businessName, sections, nowIso())
    if (delivery.issues.length) {
      blocking.push({
        code: ruleOf("R19").code,
        message: `交付映射不完整（${delivery.issues.length} 项）：${delivery.issues
          .slice(0, 8)
          .map((item) => `第${item.chapter}章 ${item.message}`)
          .join(" / ")}`,
      })
    }

    const mdIssues = validateMarkdown(markdown)
    if (hasError(mdIssues)) {
      blocking.push({ code: "E16_MD_INVALID", message: `Markdown 校验未通过：${compactIssues(mdIssues).join(" / ")}` })
    }

    const logic = readJson<LogicReport>(workPath(root, "logic-errors.json"))
    if (!logic) {
      blocking.push({ code: "E16_LOGIC_MISSING", message: "缺少 run 目录下的 logic-errors.json，请先跑 check-logic-graph" })
    } else {
      const errors = logic.issues.filter((issue) => issue.severity === "error")
      if (errors.length) {
        blocking.push({
          code: "E16_LOGIC_BLOCKED",
          message: `存在 ${errors.length} 条 error 级逻辑问题：${errors
            .slice(0, 5)
            .map((issue) => `${issue.code}@第${issue.chapter}章`)
            .join(",")}`,
        })
      }
    }

    const review = readJson<ReviewReport>(workPath(root, "review.json"))
    if (review) {
      const openBlockers = review.findings.filter((item) => item.status === "open" && item.severity === "blocker")
      if (openBlockers.length) {
        blocking.push({
          code: "E16_REVIEW_BLOCKED",
          message: `存在 ${openBlockers.length} 条未处理的 blocker 级审查结论：${openBlockers
            .slice(0, 5)
            .map((item) => item.id)
            .join(",")}`,
        })
      }
    }

    if (merged.conflicts.length) {
      blocking.push({
        code: "E16_MERGE_CONFLICT",
        message: `与现有章节文件冲突 ${merged.conflicts.length} 处（不覆盖已有内容）：${merged.conflicts
          .slice(0, 5)
          .map((conflict) => `第${conflict.chapter}章/${conflict.key}`)
          .join(",")}`,
      })
    }

    const bytes = Buffer.byteLength(markdown, "utf8")
    if (blocking.length) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: rule.code,
        blocking,
        conflicts: merged.conflicts,
        mdIssues: compactIssues(mdIssues),
        wrote: false,
        message: "未写盘。按 blocking 逐条修正后重新调用 finalize-doc。",
      })
    }

    if (args.dryRun) {
      return JSON.stringify({
        ok: true,
        dryRun: true,
        mode: merged.mode,
        bytes,
        mdIssues: compactIssues(mdIssues),
        wrote: false,
      })
    }

    writeDocFiles(root, args.businessName, merged.bodies, writeTextAtomic)

    // 写盘后回读再校验一次，防止合并过程引入结构破坏。
    const verifiedDoc = readExistingDoc(root, args.businessName)
    const verified = validateMarkdown(verifiedDoc.combinedMarkdown)
    if (hasError(verified)) {
      blocking.push({
        code: "E16_POSTCHECK_FAILED",
        message: `落盘后回读校验失败：${compactIssues(verified).join(" / ")}`,
      })
      return JSON.stringify({ ok: false, rule: rule.id, code: rule.code, blocking, wrote: true, target: "requirement-docs/" })
    }

    // 交付映射与审查报告都在 run 内，不进入最终业务目录。
    const deliveryFile = deliveryOutputPath(root)
    if (delivery.map) {
      fs.mkdirSync(path.dirname(deliveryFile), { recursive: true })
      writeJsonAtomic(deliveryFile, delivery.map)
    }
    const reviewFile = reviewReportRunPath(root)
    const handoffFile = reqHandoffPath(root)
    fs.mkdirSync(path.dirname(handoffFile), { recursive: true })
    writeJsonAtomic(handoffFile, {
      version: 1,
      runId: activeRunId(root),
      businessName: args.businessName,
      docDir: "requirement-docs",
      deliveryPath: delivery.map ? deliveryFile : null,
      reviewPath: reviewFile,
      finalizedAt: nowIso(),
    })

    const contextFile = workPath(root, "context.json")
    updateJson<any>(contextFile, (current) => ({
      ...(current ?? {}),
      businessName: args.businessName,
      finalizedAt: nowIso(),
      docDir: "requirement-docs",
      targetFile: "requirement-docs/",
      docBytes: bytes,
      metricCount: Array.isArray(sections[3 as ChapterId]) ? (sections[3 as ChapterId] as any[]).length : 0,
      deliveryFile: delivery.map ? deliveryFile : null,
    }))
    refreshRunState(root, {
      finalize: { ok: true, blocking: 0, file: "requirement-docs/" },
      decision: {
        by: "orchestrator",
        type: "doc.finalize",
        summary: `定稿 ${args.businessName}（${merged.mode}）`,
        refs: ["requirement-docs/", ...(delivery.map ? [deliveryFile] : [])],
      },
    })

    let retention: Record<string, unknown> | null = null
    try {
      const plan = planRetention(root)
      retention = {
        dryRun: true,
        deleteCount: plan.deletes.length,
        willDelete: plan.deletes.slice(0, 50),
        keptCount: plan.kept.length,
        note: "定稿后自动生成保留计划，未删除任何文件；确认后调 req-retention({ dryRun:false })。",
      }
    } catch (error) {
      retention = { dryRun: true, error: String((error as Error)?.message ?? error) }
    }

    return JSON.stringify({
      ok: true,
      mode: merged.mode,
      target: "requirement-docs/",
      chapters: CHAPTERS.filter((chapter) => merged.bodies[chapter.id] !== undefined).map((chapter) => ({
        id: chapter.id,
        title: chapter.title,
        file: `requirement-docs/${chapterFileName(chapter.id)}`,
      })),
      delivery: delivery.map ? deliveryFile : null,
      reviewReport: reviewFile,
      handoff: handoffFile,
      migratedFrom: existingDoc.source === "legacy" ? path.join(DOCS_DIR, `${args.businessName}_开发需求.md`) : null,
      bytes,
      wrote: true,
      retention,
      message: merged.mode === "created" ? "需求文档已按章创建。" : "需求文档已按章增量合并，已有内容未被覆盖。",
    })
  },
})
