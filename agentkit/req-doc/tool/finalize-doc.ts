/**
 * S3：按主题域渲染 + 按章写盘 + MD 校验（R16）。
 *
 * 最终产物是 `requirement-docs/{domain}/01_需求背景.md` … `09_待确认问题.md`：
 * - 域来自 S0.5 的 data-inventory（topic/domainCode/表注释聚类），不是业务名称；
 * - 一次 finalize 为每个域各写一套完整 9 章，域之间互不污染；
 * - 业务名只在元数据与章节「> 业务名称：」行，改名不动目录；
 * - 交付映射按域写到 run 的 outputs，handoff 指针按域定位；
 * - 增量合并按域目录进行，冲突阻断且不覆盖已有内容。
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
  domainDeliveryOutputPath,
  domainMapRunPath,
  loadSections,
  nowIso,
  readJson,
  requirementDocsDir,
  reqHandoffPath,
  reviewReportRunPath,
  ruleOf,
  runDir,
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
import { bestDomainFor, groupInventoryDomains, type DomainGroup } from "../lib/domains"
import type { InventoryFile } from "../lib/inventory"

type LogicReport = { issues: { code: string; severity: string; chapter: number; message: string }[] }
type ReviewReport = { findings: { id: string; severity: string; status: string; chapter: number; claim: string }[] }
type Blocking = { code: string; message: string; domain?: string }

function sameBusinessName(a: string | null, b: string): boolean {
  if (!a) return true
  return a.trim() === b.trim()
}

function domainGroupsOf(root: string): DomainGroup[] {
  const inventory = readJson<InventoryFile>(workPath(root, "data-inventory.json"))
  const tables = inventory?.tables?.length ? inventory.tables : inventory?.candidates ?? []
  return groupInventoryDomains(tables)
}

/** 把指标/交付对象分到域：命中关键词的归本域，跨域共享的进每个域。 */
function scopeSections(
  sections: Partial<Record<ChapterId, any>>,
  domain: DomainGroup,
  domains: DomainGroup[],
): { sections: Partial<Record<ChapterId, any>>; metricsSource: "own" | "shared"; objectsSource: "own" | "shared" } {
  const allMetrics: any[] = Array.isArray(sections[3]) ? (sections[3] as any[]) : []
  const metricText = (metric: any) =>
    [metric?.domain, metric?.delivery?.domainCode, metric?.name, metric?.scenario, metric?.definition]
      .filter(Boolean)
      .join(" ")
  const ownMetrics = allMetrics.filter((metric) => bestDomainFor(metricText(metric), domains)?.code === domain.code)
  const sharedMetrics = allMetrics.filter((metric) => bestDomainFor(metricText(metric), domains) === null)
  const metrics = ownMetrics.length ? [...ownMetrics, ...sharedMetrics] : allMetrics

  const chapter4 = sections[4] ?? {}
  const allObjects: any[] = Array.isArray(chapter4.deliveryObjects) ? chapter4.deliveryObjects : []
  const objectText = (item: any) => [item?.name, item?.domainCode, item?.shortName].filter(Boolean).join(" ")
  const ownObjects = allObjects.filter((item) => bestDomainFor(objectText(item), domains)?.code === domain.code)
  const sharedObjects = allObjects.filter((item) => bestDomainFor(objectText(item), domains) === null)
  const objects = ownObjects.length ? [...ownObjects, ...sharedObjects] : allObjects

  return {
    sections: {
      ...sections,
      3: metrics,
      4: { ...chapter4, deliveryObjects: objects },
    },
    metricsSource: ownMetrics.length ? "own" : "shared",
    objectsSource: ownObjects.length ? "own" : "shared",
  }
}

/** 旧扁平 9 章目录：成功写盘后移到 run 的 outputs/legacy-flat，保留内容但不与域目录并存。 */
function moveFlatLayout(root: string): string[] {
  const flatDir = requirementDocsDir(root)
  if (!fs.existsSync(flatDir)) return []
  const runId = activeRunId(root)
  if (!runId) return []
  const files = fs.readdirSync(flatDir).filter((name) => /^\d{2}_.+\.md$/.test(name))
  if (files.length === 0) return []
  const target = path.join(runDir(root, runId), "outputs", "legacy-flat")
  fs.mkdirSync(target, { recursive: true })
  const moved: string[] = []
  for (const file of files) {
    fs.renameSync(path.join(flatDir, file), path.join(target, file))
    moved.push(file)
  }
  return moved
}

export default tool({
  description:
    "S3 收口（R16）：按 data-inventory 划分的主题域，把 sec1~sec9 分别渲染到 requirement-docs/{domain}/ 下的 9 个章节文件；"
    + "每个域一套完整 9 章，域之间互不覆盖。跑 Markdown 校验 R01–R07/R10/R15，检查 A/B 与 C 类结论，按域按章增量合并后原子写盘。"
    + "业务名只写入元数据与「> 业务名称：」行，不参与目录；任一门禁不过则不写盘并返回阻断原因。",
  args: {
    businessName: z.string().min(1).describe("业务名称（仅元数据与章节标注，不参与目录命名）"),
    confirmed: z
      .boolean()
      .optional()
      .describe("仅在用户明确坚持「就用这个名字」时传 true，跳过业务名称校验；不要自行传 true"),
    dryRun: z.boolean().optional().describe("仅渲染与校验，不写盘"),
  },
  async execute(args, context) {
    const root = context.directory
    const rule = ruleOf("R16")
    const blocking: Blocking[] = []

    const existingDoc = readExistingDoc(root, args.businessName)
    const layoutIssues = existingDoc.issues.filter((issue) => issue.code.startsWith("E16_CHAPTER_FILE_"))
    if (layoutIssues.length) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: layoutIssues[0].code,
        blocking: layoutIssues.slice(0, 5),
        wrote: false,
        message: "需求域目录下现有章节文件不符合命名约定：先修正或移除冲突文件，再重新调用 finalize-doc。",
      })
    }

    // 业务名只影响标题标注：已有文档允许改名，统一由写盘时重写元数据行，不产生第二套目录。
    if (!existingDoc.exists || !sameBusinessName(existingDoc.businessNameFromDoc, args.businessName)) {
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

    const domains = domainGroupsOf(root)
    const planned: Array<{
      domain: DomainGroup
      bodies: Partial<Record<ChapterId, string>>
      markdown: string
      bytes: number
      mode: "created" | "merged"
      conflicts: unknown[]
      delivery: ReturnType<typeof buildDeliveryMap>
      metricsSource: "own" | "shared"
      objectsSource: "own" | "shared"
      metricCount: number
    }> = []

    for (const domain of domains) {
      const scoped = scopeSections(sections, domain, domains)
      const incoming: Partial<Record<ChapterId, string>> = {}
      for (const chapter of CHAPTERS) {
        incoming[chapter.id] = renderChapterBody(chapter.id, scoped.sections[chapter.id] as any)
      }
      const existing = readExistingDoc(root, args.businessName, domain.name)
      const merged = mergeChapters(incoming, existing.bodies)
      const markdown = combineChapters(domain.name, args.businessName, merged.bodies)

      const delivery = buildDeliveryMap(args.businessName, scoped.sections, nowIso())
      if (delivery.map) {
        const map = delivery.map as unknown as Record<string, unknown>
        map.domainName = domain.name
        map.domainCode = domain.code
        map.sourceDoc = `requirement-docs/${domain.name}/`
      }
      if (delivery.issues.length) {
        blocking.push({
          code: ruleOf("R19").code,
          domain: domain.name,
          message: `【${domain.name}】交付映射不完整（${delivery.issues.length} 项）：${delivery.issues
            .slice(0, 6)
            .map((item) => `第${item.chapter}章 ${item.message}`)
            .join(" / ")}`,
        })
      }

      const mdIssues = validateMarkdown(markdown)
      if (hasError(mdIssues)) {
        blocking.push({
          code: "E16_MD_INVALID",
          domain: domain.name,
          message: `【${domain.name}】Markdown 校验未通过：${compactIssues(mdIssues).join(" / ")}`,
        })
      }
      if (merged.conflicts.length) {
        blocking.push({
          code: "E16_MERGE_CONFLICT",
          domain: domain.name,
          message: `【${domain.name}】与现有章节文件冲突 ${merged.conflicts.length} 处（不覆盖已有内容）：${merged.conflicts
            .slice(0, 5)
            .map((conflict) => `第${conflict.chapter}章/${conflict.key}`)
            .join(",")}`,
        })
      }

      planned.push({
        domain,
        bodies: merged.bodies,
        markdown,
        bytes: Buffer.byteLength(markdown, "utf8"),
        mode: merged.mode,
        conflicts: merged.conflicts,
        delivery,
        metricsSource: scoped.metricsSource,
        objectsSource: scoped.objectsSource,
        metricCount: Array.isArray(scoped.sections[3]) ? (scoped.sections[3] as any[]).length : 0,
      })
    }

    if (blocking.length) {
      return JSON.stringify({
        ok: false,
        rule: rule.id,
        code: rule.code,
        blocking,
        domainCount: domains.length,
        domains: domains.map((domain) => ({ name: domain.name, code: domain.code, tableCount: domain.tables.length })),
        wrote: false,
        message: "未写盘。按 blocking 逐条修正后重新调用 finalize-doc。",
      })
    }

    const totalBytes = planned.reduce((sum, item) => sum + item.bytes, 0)
    const summary = planned.map((item) => ({
      name: item.domain.name,
      code: item.domain.code,
      dir: `requirement-docs/${item.domain.name}/`,
      tableCount: item.domain.tables.length,
      ...(item.domain.weak ? { weak: true, weakReason: item.domain.weakReason } : {}),
      ...(item.domain.mergedFrom?.length ? { mergedFrom: item.domain.mergedFrom } : {}),
      tables: item.domain.tables.map((table) => ({
        ref: table.ref,
        basis: table.basis,
        reason: table.reason,
        ...(table.sourceDomain ? { sourceDomain: table.sourceDomain } : {}),
      })),
      chapters: CHAPTERS.filter((chapter) => item.bodies[chapter.id] !== undefined).map((chapter) => ({
        id: chapter.id,
        title: chapter.title,
        file: `requirement-docs/${item.domain.name}/${chapterFileName(chapter.id)}`,
      })),
      delivery: item.delivery.map ? `outputs/domains/${item.domain.name}/delivery-map.json` : null,
      metrics: item.metricCount,
      metricsSource: item.metricsSource,
      objectsSource: item.objectsSource,
      mode: item.mode,
      bytes: item.bytes,
    }))

    if (args.dryRun) {
      return JSON.stringify({
        ok: true,
        dryRun: true,
        businessName: args.businessName,
        domainCount: domains.length,
        domains: summary,
        bytes: totalBytes,
        wrote: false,
      })
    }

    // 先全部算完再写盘：任一域失败都不会留下半套目录。
    const written: string[] = []
    for (const item of planned) {
      const result = writeDocFiles(root, item.domain.name, args.businessName, item.bodies, writeTextAtomic)
      written.push(...result.files)
    }

    // 写盘后逐域回读再校验，防止合并过程引入结构破坏。
    for (const item of planned) {
      const verifiedDoc = readExistingDoc(root, args.businessName, item.domain.name)
      const verified = validateMarkdown(verifiedDoc.combinedMarkdown)
      if (hasError(verified)) {
        return JSON.stringify({
          ok: false,
          rule: rule.id,
          code: rule.code,
          blocking: [{
            code: "E16_POSTCHECK_FAILED",
            domain: item.domain.name,
            message: `【${item.domain.name}】落盘后回读校验失败：${compactIssues(verified).join(" / ")}`,
          }],
          wrote: true,
          target: "requirement-docs/",
        })
      }
    }

    // 交付映射与域清单都在 run 内，不进入最终业务目录。
    const domainMaps = planned.map((item) => {
      const file = domainDeliveryOutputPath(root, item.domain.name)
      if (item.delivery.map) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        writeJsonAtomic(file, item.delivery.map)
      }
      return {
        name: item.domain.name,
        code: item.domain.code,
        dir: `requirement-docs/${item.domain.name}`,
        deliveryPath: item.delivery.map ? file : null,
        reviewPath: reviewReportRunPath(root),
        tableCount: item.domain.tables.length,
        ...(item.domain.weak ? { weak: true, weakReason: item.domain.weakReason } : {}),
        ...(item.domain.mergedFrom?.length ? { mergedFrom: item.domain.mergedFrom } : {}),
        tables: item.domain.tables,
      }
    })

    const mapFile = domainMapRunPath(root)
    fs.mkdirSync(path.dirname(mapFile), { recursive: true })
    writeJsonAtomic(mapFile, {
      version: 1,
      runId: activeRunId(root),
      businessName: args.businessName,
      generatedAt: nowIso(),
      domains: domainMaps,
    })

    const handoffFile = reqHandoffPath(root)
    fs.mkdirSync(path.dirname(handoffFile), { recursive: true })
    writeJsonAtomic(handoffFile, {
      version: 2,
      runId: activeRunId(root),
      businessName: args.businessName,
      docDir: "requirement-docs",
      domainMapPath: mapFile,
      // 兼容单域旧消费方；多域时必须按 domain.dir 定位。
      deliveryPath: domainMaps.length === 1 ? domainMaps[0].deliveryPath : null,
      domains: domainMaps.map((item) => ({
        name: item.name,
        code: item.code,
        dir: item.dir,
        deliveryPath: item.deliveryPath,
        reviewPath: item.reviewPath,
        tableCount: item.tableCount,
        ...(item.weak ? { weak: true, weakReason: item.weakReason } : {}),
        ...(item.mergedFrom?.length ? { mergedFrom: item.mergedFrom } : {}),
      })),
      finalizedAt: nowIso(),
    })

    const legacyFlatMoved = moveFlatLayout(root)
    const firstDomain = summary[0]

    const contextFile = workPath(root, "context.json")
    updateJson<any>(contextFile, (current) => ({
      ...(current ?? {}),
      businessName: args.businessName,
      finalizedAt: nowIso(),
      docDir: "requirement-docs",
      targetFile: "requirement-docs/",
      domains: summary.map((item) => ({
        name: item.name,
        code: item.code,
        dir: item.dir,
        tableCount: item.tableCount,
        metrics: item.metrics,
        ...(item.weak ? { weak: true } : {}),
      })),
      domainCount: domains.length,
      docBytes: totalBytes,
      metricCount: summary.reduce((sum, item) => sum + item.metrics, 0),
      deliveryFile: summary.length === 1 ? planned[0].delivery.map ? domainMaps[0].deliveryPath : null : null,
    }))
    refreshRunState(root, {
      finalize: { ok: true, blocking: 0, file: "requirement-docs/" },
      decision: {
        by: "orchestrator",
        type: "doc.finalize",
        summary: `定稿 ${args.businessName}，${domains.length} 个主题域`,
        refs: ["requirement-docs/", mapFile, ...domainMaps.flatMap((item) => (item.deliveryPath ? [item.deliveryPath] : []))],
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
      businessName: args.businessName,
      domainCount: domains.length,
      domains: summary,
      target: "requirement-docs/",
      chapters: firstDomain?.chapters ?? [],
      delivery: summary.length === 1 ? domainMaps[0]?.deliveryPath ?? null : null,
      deliveries: domainMaps.map((item) => item.deliveryPath),
      domainMap: mapFile,
      reviewReport: reviewReportRunPath(root),
      handoff: handoffFile,
      migratedFrom: existingDoc.source === "legacy" ? path.join(DOCS_DIR, `${args.businessName}_开发需求.md`) : null,
      legacyFlatMoved,
      bytes: totalBytes,
      wrote: true,
      retention,
      message:
        `已按 ${domains.length} 个主题域分别写入 requirement-docs/{domain}/，每域 9 章；业务名仅写入元数据与章节标注。`
        + (legacyFlatMoved.length ? ` 旧的扁平章节已移到 run 的 outputs/legacy-flat（${legacyFlatMoved.length} 个文件）。` : ""),
    })
  },
})
