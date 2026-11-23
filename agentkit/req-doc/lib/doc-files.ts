/**
 * 需求文档：渲染、读取、合并、写盘。
 *
 * 最终产物按主题域分目录：`requirement-docs/{domain}/{domain}_开发需求.md`：
 * - 目录名来自数据划分（topic/domainCode/表注释聚类），不是业务名称；
 * - 每个域一份合成文档，01~09 章以 `## N. 标题` 内嵌其中，不再是独立文件；
 * - 旧版按章文件仅保留读取/迁移兼容，由 finalize 移入 run 的 outputs/legacy-chapters；
 * - 业务名只是元数据，写在 H1 下的「> 业务名称：」行，改名不动目录；
 * - 不生成 index.json / 交付映射 / 审查报告。
 */
import fs from "node:fs"
import path from "node:path"
import {
  CHAPTERS,
  DOC_SUFFIX,
  REQUIREMENT_DOCS_DIR,
  chapterDef,
  chapterFileName,
  domainDocDir,
  domainDocFileName,
  domainDocPath,
  legacyDocPath,
  requirementDocsDir,
  safeDomainDirName,
  writeTextAtomic,
  type ChapterId,
} from "./constants"
import { mergeChapterBody, splitSections, type MergeConflict } from "./render"

const CHAPTER_FILE_RE = /^(\d{2})_(.+)\.md$/
const TITLE_SUFFIX_RE = /\s*开发需求\s*$/
const BUSINESS_META_RE = /^>\s*业务名称\s*[：:]\s*(.*)$/m

export type DocIssue = { code: string; message: string }

export type ExistingDoc = {
  exists: boolean
  source: "single" | "chapters" | "legacy" | "none"
  /** 读取所用的域目录；未指定域时为实际命中的目录。 */
  domain: string | null
  /** 从「> 业务名称：」元数据行或旧文档 H1 读出的业务名。 */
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
  const lines = normalize(markdown).split("\n")
  for (const line of lines) {
    const meta = BUSINESS_META_RE.exec(line.trim())
    if (!meta) continue
    const name = meta[1].replace(TITLE_SUFFIX_RE, "").trim()
    if (name) return name
  }
  for (const line of lines) {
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

/** 去掉章节文件的 H1、业务名元数据行与首个 H2，只留正文。 */
export function stripChapterHeadings(markdown: string): { body: string; businessName: string | null } {
  const lines = normalize(markdown).split("\n")
  let index = 0
  while (index < lines.length && lines[index].trim() === "") index += 1
  if (index < lines.length && isH1(lines[index])) index += 1
  while (index < lines.length && lines[index].trim() === "") index += 1
  if (index < lines.length && BUSINESS_META_RE.test(lines[index].trim())) index += 1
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

export function combineChapters(
  domain: string,
  businessName: string,
  bodies: Partial<Record<ChapterId, string>>,
): string {
  const parts = [`# ${domain} 开发需求`, "", `> 业务名称：${businessName.trim() || domain}`]
  for (const chapter of CHAPTERS) {
    const body = bodies[chapter.id]
    if (body === undefined) continue
    parts.push("", `## ${chapter.id}. ${chapter.title}`, "", body.trim())
  }
  return `${parts.join("\n")}\n`
}

/** requirement-docs/ 下已存在的域目录（含合成文档或旧版章节文件的子目录）。 */
export function listDomainDirs(root: string): string[] {
  const dir = requirementDocsDir(root)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => {
      const full = path.join(dir, name)
      try {
        if (!fs.statSync(full).isDirectory()) return false
        return fs
          .readdirSync(full)
          .some((file) => file.endsWith("_开发需求.md") || CHAPTER_FILE_RE.test(file))
      } catch {
        return false
      }
    })
    .sort()
}

function readChapterDir(dir: string): {
  bodies: Partial<Record<ChapterId, string>>
  titles: string[]
  businessNameFromDoc: string | null
  issues: DocIssue[]
} {
  const bodies: Partial<Record<ChapterId, string>> = {}
  const titles: string[] = []
  const issues: DocIssue[] = []
  let businessNameFromDoc: string | null = null
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((file) => CHAPTER_FILE_RE.test(file)).sort() : []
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
  return { bodies, titles, businessNameFromDoc, issues }
}

/** 解析合成文档：按 `## N. 标题` 拆回 9 章正文；旧版单文件与新版域文档共用。 */
function parseCombined(
  markdown: string,
  codePrefix: "E16_DOC" | "E16_LEGACY",
): { bodies: Partial<Record<ChapterId, string>>; titles: string[]; issues: DocIssue[] } {
  const parsed = splitSections(markdown)
  const bodies: Partial<Record<ChapterId, string>> = {}
  const titles: string[] = []
  const issues: DocIssue[] = []
  for (const section of parsed.sections) {
    if (section.id === null) {
      issues.push({ code: `${codePrefix}_EXTRA_SECTION`, message: `合成文档含非标准章节：${section.heading}` })
      continue
    }
    if (bodies[section.id] !== undefined) {
      issues.push({ code: `${codePrefix}_DUPLICATED_SECTION`, message: `合成文档章节重复：${section.heading}` })
      continue
    }
    bodies[section.id] = section.lines.join("\n").replace(/^\n+/, "").replace(/\s+$/, "")
    titles.push(`${section.id}. ${chapterDef(section.id).title}`)
  }
  return { bodies, titles, issues }
}

/**
 * 读取现有文档。
 * - 传 domain：优先读该域合成文档，其次读旧版章节文件；
 * - 不传 domain：优先第一个域目录，没有域目录时读旧的扁平 9 章；
 * - 都没有时回退旧单文件 `docs/<业务名>_开发需求.md`（只读迁移入口）。
 */
export function readExistingDoc(root: string, businessName: string, domain?: string): ExistingDoc {
  const issues: DocIssue[] = []
  const domainDirs = listDomainDirs(root)
  const resolvedDomain = domain
    ? safeDomainDirName(domain)
    : domainDirs[0] ?? null
  const dir = resolvedDomain ? domainDocDir(root, resolvedDomain) : requirementDocsDir(root)

  const singleFile = resolvedDomain ? domainDocPath(root, resolvedDomain) : null
  if (singleFile && fs.existsSync(singleFile)) {
    const markdown = normalize(fs.readFileSync(singleFile, "utf8"))
    const parsed = parseCombined(markdown, "E16_DOC")
    issues.push(...parsed.issues)
    const present = CHAPTERS.filter((chapter) => parsed.bodies[chapter.id] !== undefined).map((chapter) => chapter.id)
    return {
      exists: true,
      source: "single",
      domain: resolvedDomain,
      businessNameFromDoc: businessNameOf(markdown) ?? businessName,
      bodies: parsed.bodies,
      chaptersPresent: present,
      titles: parsed.titles,
      metricNames: metricNamesFromBody(parsed.bodies[3] ?? ""),
      combinedMarkdown: markdown,
      sizeBytes: Buffer.byteLength(markdown, "utf8"),
      issues,
    }
  }

  const chapterFiles = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((file) => CHAPTER_FILE_RE.test(file))
    : []

  if (chapterFiles.length) {
    const parsed = readChapterDir(dir)
    issues.push(...parsed.issues)
    const present = CHAPTERS.filter((chapter) => parsed.bodies[chapter.id] !== undefined).map((chapter) => chapter.id)
    const combined = combineChapters(resolvedDomain ?? businessName, parsed.businessNameFromDoc ?? businessName, parsed.bodies)
    return {
      exists: true,
      source: "chapters",
      domain: resolvedDomain,
      businessNameFromDoc: parsed.businessNameFromDoc,
      bodies: parsed.bodies,
      chaptersPresent: present,
      titles: parsed.titles,
      metricNames: metricNamesFromBody(parsed.bodies[3] ?? ""),
      combinedMarkdown: combined,
      sizeBytes: Buffer.byteLength(combined, "utf8"),
      issues,
    }
  }

  const legacy = legacyDocPath(root, businessName)
  if (fs.existsSync(legacy)) {
    const markdown = normalize(fs.readFileSync(legacy, "utf8"))
    const parsed = parseCombined(markdown, "E16_LEGACY")
    issues.push(...parsed.issues)
    const present = CHAPTERS.filter((chapter) => parsed.bodies[chapter.id] !== undefined).map((chapter) => chapter.id)
    return {
      exists: true,
      source: "legacy",
      domain: null,
      businessNameFromDoc: businessNameOf(markdown) ?? businessName,
      bodies: parsed.bodies,
      chaptersPresent: present,
      titles: parsed.titles,
      metricNames: metricNamesFromBody(parsed.bodies[3] ?? ""),
      combinedMarkdown: markdown,
      sizeBytes: Buffer.byteLength(markdown, "utf8"),
      issues,
    }
  }

  return {
    exists: false,
    source: "none",
    domain: resolvedDomain,
    businessNameFromDoc: null,
    bodies: {},
    chaptersPresent: [],
    titles: [],
    metricNames: [],
    combinedMarkdown: "",
    sizeBytes: 0,
    issues,
  }
}

/**
 * 业务改名：各域目录与文件名固定，只改「> 业务名称：」元数据行；不会生成第二套目录。
 * 兼容旧版章节文件与新版合成文档；旧单文件（docs/<旧名>_开发需求.md）等到 finalize 迁移时重写。
 */
export function renameDocBusinessName(root: string, businessName: string): { files: string[] } {
  const files: string[] = []
  const dirs = listDomainDirs(root).map((name) => path.join(requirementDocsDir(root), name))
  const flat = requirementDocsDir(root)
  if (
    fs.existsSync(flat) &&
    fs.readdirSync(flat).some((name) => CHAPTER_FILE_RE.test(name) || name.endsWith(DOC_SUFFIX))
  ) {
    dirs.push(flat)
  }
  for (const dir of dirs) {
    for (const file of fs.readdirSync(dir).filter((name) => CHAPTER_FILE_RE.test(name) || name.endsWith(DOC_SUFFIX))) {
      const full = path.join(dir, file)
      const markdown = normalize(fs.readFileSync(full, "utf8"))
      const next = BUSINESS_META_RE.test(markdown)
        ? markdown.replace(BUSINESS_META_RE, `> 业务名称：${businessName}`)
        : markdown.replace(/^(#(?!#)\s+.*)$/m, `$1\n\n> 业务名称：${businessName}`)
      if (next === markdown) continue
      writeTextAtomic(full, next)
      files.push(full)
    }
  }
  return { files }
}

/** 每个主题域写一份合成文档；返回写入的文件与总字节数。 */
export function writeDocFiles(
  root: string,
  domain: string,
  businessName: string,
  bodies: Partial<Record<ChapterId, string>>,
  writeText: (file: string, text: string) => void,
): { files: string[]; bytes: number } {
  fs.mkdirSync(domainDocDir(root, domain), { recursive: true })
  const content = combineChapters(domain, businessName, bodies)
  const file = domainDocPath(root, domain)
  writeText(file, content)
  return { files: [file], bytes: Buffer.byteLength(content, "utf8") }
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
