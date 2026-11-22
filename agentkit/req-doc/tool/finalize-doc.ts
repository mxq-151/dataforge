/**
 * S3：渲染 + MD 校验 + 写盘（R16）。
 * 已存在目标文档时走 mergeDocs 增量合并，不覆盖已有内容；合并冲突直接阻断。
 * 本工具用 node:fs 原子写盘，不经过 write 工具，因此 guard 拦截的是「绕过本工具的写入」。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import {
  CHAPTERS,
  deliveryPath,
  docPath,
  loadSections,
  nowIso,
  readJson,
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
import { mergeDocs, renderDocument } from "../lib/render"

type LogicReport = { issues: { code: string; severity: string; chapter: number; message: string }[] }
type ReviewReport = { findings: { id: string; severity: string; status: string; chapter: number; claim: string }[] }

export default tool({
  description:
    "S3 收口（R16）：把 run 目录下的 sec1~sec9 渲染为需求文档，跑 Markdown 校验 R01–R07/R10/R15，检查 A/B 与 C 类结论，增量合并后原子写盘。任一门禁不过则不写盘并返回阻断原因。",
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

    const target = docPath(root, args.businessName)
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : ""

    // 兜底闸：即使 S0 被绕过，也不允许用一句对话当业务名新建文档（否则落盘的就是垃圾文件）。
    if (!existing) {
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

    const markdown = renderDocument(args.businessName, sections)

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

    const merged = mergeDocs(existing, markdown)
    if (merged.conflicts.length) {
      blocking.push({
        code: "E16_MERGE_CONFLICT",
        message: `与目标文档冲突 ${merged.conflicts.length} 处（不覆盖已有内容）：${merged.conflicts
          .slice(0, 5)
          .map((conflict) => `第${conflict.chapter}章/${conflict.key}`)
          .join(",")}`,
      })
    }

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
        bytes: Buffer.byteLength(merged.content, "utf8"),
        mdIssues: compactIssues(mdIssues),
        wrote: false,
      })
    }

    // 写盘后回读再校验一次，防止合并过程引入结构破坏
    writeTextAtomic(target, merged.content)
    const verified = validateMarkdown(fs.readFileSync(target, "utf8"))
    if (hasError(verified)) {
      blocking.push({
        code: "E16_POSTCHECK_FAILED",
        message: `落盘后回读校验失败：${compactIssues(verified).join(" / ")}`,
      })
      return JSON.stringify({ ok: false, rule: rule.id, code: rule.code, blocking, wrote: true, target })
    }

    // 交付映射与正文同批落盘：下游 dw-dev 用同名 _交付映射.json 机械消费。
    const deliveryFile = deliveryPath(root, args.businessName)
    if (delivery.map) writeJsonAtomic(deliveryFile, delivery.map)

    const contextFile = workPath(root, "context.json")
    updateJson<any>(contextFile, (current) => ({
      ...(current ?? {}),
      businessName: args.businessName,
      finalizedAt: nowIso(),
      docBytes: Buffer.byteLength(merged.content, "utf8"),
      metricCount: Array.isArray(sections[3 as ChapterId]) ? (sections[3 as ChapterId] as any[]).length : 0,
      deliveryFile: delivery.map ? `docs/${args.businessName}_交付映射.json` : null,
    }))
    refreshRunState(root, {
      finalize: { ok: true, blocking: 0, file: target },
      decision: {
        by: "orchestrator",
        type: "doc.finalize",
        summary: `定稿 ${args.businessName}（${merged.mode}）`,
        refs: [target, ...(delivery.map ? [deliveryFile] : [])],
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
      target: `${"docs"}/${args.businessName}_开发需求.md`,
      delivery: delivery.map ? `docs/${args.businessName}_交付映射.json` : null,
      bytes: Buffer.byteLength(merged.content, "utf8"),
      wrote: true,
      retention,
      message: merged.mode === "created" ? "文档已创建。" : "文档已增量合并，已有内容未被覆盖。",
    })
  },
})
