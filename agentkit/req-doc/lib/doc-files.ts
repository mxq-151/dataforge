/**
 * 需求文档按章文件：渲染、读取、合并、写盘。
 *
 * 最终产物只有 `requirement-docs/01_需求背景.md` … `09_待确认问题.md`：
 * - 路径不含业务名称；
 * - 不生成 index.json / 交付映射 / 审查报告；
 * - 章节身份由文件名与固定标题决定，不再扫描整篇 `##` 标题。
 */
import fs from "node:fs"
import path from "node:path"
import {
  CHAPTERS,
  REQUIREMENT_DOCS_DIR,
  chapterDef,
  chapterFileName,
  chapterFilePath,
  legacyDocPath,
  requirementDocsDir,
  writeTextAtomic,
  type ChapterId,
} from "./constants"
import { mergeChapterBody, splitSections, type MergeConflict } from "./render"

const CHAPTER_FILE_RE = /^(\d{2})_(.+)\.md$/
const TITLE_SUFFIX_RE = /\s*开发需求\s*$/

export type DocIssue = { code: string; message: string }

export type ExistingDoc = {
  exists: boolean
  source: "chapters" | "legacy" | "none"
  /** 从第 1 章 H1 或旧文档 H1 读出的业务名。 */
  businessNameFromDoc: string | null
  bodies: Partial<Record<ChapterId, string>>
  chaptersPresent: ChapterId[]
  titles: string[]
  metricNames: string[]
  combinedMarkdown: string
  sizeBytes: number
  issues: DocIssue[]
}

function normalize(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n")
}

function businessNameOf(markdown: string): string | null {
  for (const line of normalize(markdown).split("\n")) {
    const match = /^#(?!#)\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const name = match[1].replace(TITLE_SUFFIX_RE, "").trim()
    return name || null
  }
  return null
}

function isH1(line: string): boolean {
  return /^#(?!#)\s+/.test(line)
}

function isH2(line: string): boolean {
  return /^##(?!#)\s+/.test(line)
}

/** 去掉章节文件的 H1 与首个 H2，只留正文。 */
export function stripChapterHeadings(markdown: string): { body: string; businessName: string | null } {
  const lines = normalize(markdown).split("\n")
  let index = 0
  while (index < lines.length && lines[index].trim() === "") index += 1
  if (index < lines.length && isH1(lines[index])) index += 1
  while (index < lines.length && lines[index].trim() === "") index += 1
  if (index < lines.length && isH2(lines[index])) index += 1
  const body = lines.slice(index).join("\n").replace(/^\n+/, "").replace(/\s+$/, "")
  return { body, businessName: businessNameOf(markdown) }
}

function chapterIdOfHeading(line: string): ChapterId | null {
  if (!isH2(line)) return null
  const text = line.replace(/^##\s+/, "").replace(/^\d+\s*[.、)．]\s*/, "").trim()
  const def = CHAPTERS.find((chapter) => text.includes(chapter.match))
  return def ? def.id : null
}

/** 从第 3 章正文解析指标名称（跳过表头与分隔行）。 */
export function metricNamesFromBody(body: string): string[] {
  const lines = normalize(body).split("\n")
  const names: string[] = []
  let tableRows = 0
  for (const line of lines) {
    if (!/^\s*\|/.test(line)) continue
    tableRows += 1
    if (tableRows <= 2) continue
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|")
    const name = cells[0]?.trim()
    if (name) names.push(name)
  }
  return names
}

export function combineChapters(businessName: string, bodies: Partial<Record<ChapterId, string>>): string {
  const parts = [`# ${businessName} 开发需求`]
  for (const chapter of CHAPTERS) {
    const body = bodies[chapter.id]
    if (body === undefined) continue
    parts.push("", `## ${chapter.id}. ${chapter.title}`, "", body.trim())
  }
  return `${parts.join("\n")}\n`
}

/** 读取现有章节文件；没有章节文件时只读回退旧单文件，供一次性迁移。 */
export function readExistingDoc(root: string, businessName: string): ExistingDoc {
  const dir = requirementDocsDir(root)
  const issues: DocIssue[] = []
  const bodies: Partial<Record<ChapterId, string>> = {}
  const titles: string[] = []
  let businessNameFromDoc: string | null = null

  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((file) => CHAPTER_FILE_RE.test(file)).sort()
    : []

  if (files.length) {
    for (const file of files) {
      const match = CHAPTER_FILE_RE.exec(file)
      const id = Number(match?.[1]) as ChapterId
      const def = CHAPTERS.find((chapter) => chapter.id === id)
      if (!def) {
        issues.push({ code: "E16_CHAPTER_FILE_UNKNOWN", message: `未知章节文件：${file}` })
        continue
      }
      if (!(match?.[2] ?? "").includes(def.match)) {
        issues.push({
          code: "E16_CHAPTER_FILE_MISMATCH",
          message: `章节文件名与标题不一致：${file} 应为 ${chapterFileName(id)}`,
        })
      }
      const markdown = fs.readFileSync(path.join(dir, file), "utf8")
      const parsed = stripChapterHeadings(markdown)
      if (!businessNameFromDoc && parsed.businessName) businessNameFromDoc = parsed.businessName
      if (bodies[id] !== undefined) {
        issues.push({ code: "E16_CHAPTER_FILE_DUPLICATED", message: `同一章节存在多个文件：${id}` })
        continue
      }
      bodies[id] = parsed.body
      titles.push(`${id}. ${def.title}`)
    }

    const present = CHAPTERS.filter((chapter) => bodies[chapter.id] !== undefined).map((chapter) => chapter.id)
    const combined = combineChapters(businessNameFromDoc ?? businessName, bodies)
    return {
      exists: true,
      source: "chapters",
      businessNameFromDoc,
      bodies,
      chaptersPresent: present,
      titles,
      metricNames: metricNamesFromBody(bodies[3] ?? ""),
      combinedMarkdown: combined,
      sizeBytes: Buffer.byteLength(combined, "utf8"),
      issues,
    }
  }

  const legacy = legacyDocPath(root, businessName)
  if (fs.existsSync(legacy)) {
    const markdown = normalize(fs.readFileSync(legacy, "utf8"))
    const parsed = splitSections(markdown)
    for (const section of parsed.sections) {
      if (section.id === null) {
        issues.push({ code: "E16_LEGACY_EXTRA_SECTION", message: `旧文档含非标准章节，已留在原文件：${section.heading}` })
        continue
      }
      if (bodies[section.id] !== undefined) {
        issues.push({ code: "E16_LEGACY_DUPLICATED_SECTION", message: `旧文档章节重复：${section.heading}` })
        continue
      }
      bodies[section.id] = section.lines.join("\n").replace(/^\n+/, "").replace(/\s+$/, "")
      titles.push(`${section.id}. ${chapterDef(section.id).title}`)
    }
    const present = CHAPTERS.filter((chapter) => bodies[chapter.id] !== undefined).map((chapter) => chapter.id)
    return {
      exists: true,
      source: "legacy",
      businessNameFromDoc: businessNameOf(markdown) ?? businessName,
      bodies,
      chaptersPresent: present,
      titles,
      metricNames: metricNamesFromBody(bodies[3] ?? ""),
      combinedMarkdown: markdown,
      sizeBytes: Buffer.byteLength(markdown, "utf8"),
      issues,
    }
  }

  return {
    exists: false,
    source: "none",
    businessNameFromDoc: null,
    bodies,
    chaptersPresent: [],
    titles,
    metricNames: [],
    combinedMarkdown: "",
    sizeBytes: 0,
    issues,
  }
}

export function renderChapterFile(businessName: string, id: ChapterId, body: string): string {
  return `# ${businessName} 开发需求\n\n## ${id}. ${chapterDef(id).title}\n\n${body.trim()}\n`
}


/** 业务改名：章节路径与文件名固定，只改每个文件首行 H1；不会产生第二套文档。 */
export function renameDocBusinessName(root: string, businessName: string): { files: string[] } {
  const dir = requirementDocsDir(root)
  if (!fs.existsSync(dir)) return { files: [] }
  const files: string[] = []
  for (const file of fs.readdirSync(dir).filter((name) => CHAPTER_FILE_RE.test(name))) {
    const full = path.join(dir, file)
    const markdown = normalize(fs.readFileSync(full, "utf8"))
    const next = markdown.replace(/^#(?!#)\s+.*$/m, `# ${businessName} 开发需求`)
    if (next === markdown) continue
    writeTextAtomic(full, next)
    files.push(full)
  }
  return { files }
}

/** 逐章写盘；返回写入的文件与总字节数。 */
export function writeDocFiles(
  root: string,
  businessName: string,
  bodies: Partial<Record<ChapterId, string>>,
  writeText: (file: string, text: string) => void,
): { files: string[]; bytes: number } {
  fs.mkdirSync(requirementDocsDir(root), { recursive: true })
  let bytes = 0
  const files: string[] = []
  for (const chapter of CHAPTERS) {
    const body = bodies[chapter.id]
    if (body === undefined) continue
    const file = chapterFilePath(root, chapter.id)
    const content = renderChapterFile(businessName, chapter.id, body)
    writeText(file, content)
    files.push(file)
    bytes += Buffer.byteLength(content, "utf8")
  }
  return { files, bytes }
}

/** 逐章合并；冲突带上章节号，便于 finalize 阻断。 */
export function mergeChapters(
  incoming: Partial<Record<ChapterId, string>>,
  existing: Partial<Record<ChapterId, string>>,
): { bodies: Partial<Record<ChapterId, string>>; mode: "created" | "merged"; conflicts: MergeConflict[] } {
  const bodies: Partial<Record<ChapterId, string>> = {}
  const conflicts: MergeConflict[] = []
  let mergedAny = false
  for (const chapter of CHAPTERS) {
    const next = incoming[chapter.id]
    if (next === undefined) continue
    const previous = existing[chapter.id]
    const merged = mergeChapterBody(chapter.id, previous ?? "", next)
    bodies[chapter.id] = merged.body
    conflicts.push(...merged.conflicts)
    if (merged.mode === "merged") mergedAny = true
  }
  return { bodies, mode: mergedAny ? "merged" : "created", conflicts }
}

export { REQUIREMENT_DOCS_DIR }
