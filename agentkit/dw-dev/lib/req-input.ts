/**
 * G1 需求输入：兼容「每域合成文档」「旧版按域章节目录」与「旧单文件 _开发需求.md」。
 *
 * 目录布局约定（req-doc 唯一真源）：
 * - `requirement-docs/{domain}/{domain}_开发需求.md`（01~09 章以 `## N. 标题` 内嵌）；
 * - `reqPath` 可以是域目录（推荐）、域内合成文档，或 `requirement-docs` 根目录（仅单域可直接解析）；
 * - 旧版 `requirement-docs/{domain}/01_需求背景.md` … 仅作只读兼容；
 * - 业务名从「> 业务名称：」元数据行读取，旧文档回退 H1；
 * - 交付映射不在最终目录，由 `<procsRoot>/req-doc/handoff.json` 按域指向。
 */
import fs from "node:fs"
import path from "node:path"
import { blocker, warning, type Finding } from "./schema"
import { resolveDeliveryPath, resolveHandoffDelivery } from "./delivery"

const CHAPTER_FILE_RE = /^(\d{2})_(.+)\.md$/
const DOC_FILE_RE = /_开发需求\.md$/
const BUSINESS_META_RE = /^>\s*业务名称\s*[：:]\s*(.*)$/
const REQUIRED_CHAPTERS = [1, 2, 3, 4, 5, 6, 7, 8, 9]

export type ReqChapter = { id: number; file: string; markdown: string }

export type ReqInput = {
  path: string | null
  exists: boolean
  isDirectory: boolean
  businessName: string | null
  markdown: string
  chapters: ReqChapter[]
  deliveryPath: string | null
  findings: Finding[]
}

function normalize(reqPath: string): string {
  return reqPath.replace(/\\/g, "/").replace(/\/+$/, "")
}

function absoluteOf(root: string, reqPath: string): string {
  return path.isAbsolute(reqPath) ? reqPath : path.join(root, normalize(reqPath))
}

function businessNameOf(markdown: string): string | null {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  for (const line of lines) {
    const meta = BUSINESS_META_RE.exec(line.trim())
    if (meta) {
      const name = meta[1].replace(/\s*开发需求\s*$/, "").trim()
      if (name) return name
    }
  }
  for (const line of lines) {
    const match = /^#(?!#)\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    return match[1].replace(/\s*开发需求\s*$/, "").trim() || null
  }
  return null
}

/** 把合成文档按 `## N. 标题` 拆成章节视图，供缺章校验与下游按章检索。 */
function splitChapters(markdown: string, fileLabel: string): ReqChapter[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const chapters: ReqChapter[] = []
  let current: { id: number; lines: string[] } | null = null
  for (const line of lines) {
    const heading = /^##(?!#)\s+(\d+)\s*[.、)．]\s*(.+)$/.exec(line)
    if (heading) {
      if (current) {
        chapters.push({ id: current.id, file: `${fileLabel}#${current.id}`, markdown: current.lines.join("\n") })
      }
      const id = Number(heading[1])
      current = id >= 1 && id <= 9 ? { id, lines: [line] } : null
      continue
    }
    if (current) current.lines.push(line)
  }
  if (current) {
    chapters.push({ id: current.id, file: `${fileLabel}#${current.id}`, markdown: current.lines.join("\n") })
  }
  return chapters
}

function missingChapterFindings(chapters: ReqChapter[], label: string): Finding[] {
  const findings: Finding[] = []
  const present = new Set(chapters.map((chapter) => chapter.id))
  for (const id of REQUIRED_CHAPTERS) {
    if (!present.has(id)) {
      findings.push(blocker("C01_REQ_CHAPTER_MISSING", `第 ${id} 章`, `${label} 缺少第 ${id} 章，G1 不能按残缺输入开跑`))
    }
  }
  return findings
}

/** 读取一份合成文档；chapters 只是章节视图，正文仍以整篇 markdown 为准。 */
function readCombinedDoc(
  root: string,
  reqPath: string,
  label: string,
  dirRel: string,
  absoluteFile: string,
  findings: Finding[],
  isDirectory: boolean,
): ReqInput {
  const markdown = fs.readFileSync(absoluteFile, "utf8")
  const chapters = splitChapters(markdown, `${label}/${path.basename(absoluteFile)}`)
  findings.push(...missingChapterFindings(chapters, label))
  const deliveryPath = resolveHandoffDelivery(root, dirRel)
  if (!deliveryPath) {
    findings.push(
      warning(
        "C11_DELIVERY_COVERAGE",
        "交付映射",
        "未找到该主题域的 req-doc handoff 交付映射（多域时请把 reqPath 指到 requirement-docs/{domain}）：G1 只能按文档自由抽取，短名/域码可能不足",
      ),
    )
  }
  return {
    path: reqPath,
    exists: true,
    isDirectory,
    businessName: businessNameOf(markdown),
    markdown,
    chapters,
    deliveryPath,
    findings,
  }
}

/** 旧版按域章节文件：只读兼容，等下一次 req-doc finalize 迁移。 */
function readLegacyChapterDir(root: string, reqPath: string, label: string, absoluteDir: string, findings: Finding[]): ReqInput {
  const files = fs.readdirSync(absoluteDir).filter((file) => CHAPTER_FILE_RE.test(file)).sort()
  if (files.length === 0) {
    findings.push(
      blocker(
        "C01_REQ_CHAPTER_MISSING",
        reqPath,
        "需求目录下没有合成文档（{domain}_开发需求.md）或旧版章节文件；请先跑 req-doc 的 finalize-doc",
      ),
    )
    return { ...emptyInput(reqPath), exists: true, isDirectory: true, findings }
  }
  const chapters: ReqChapter[] = []
  for (const file of files) {
    const id = Number(CHAPTER_FILE_RE.exec(file)?.[1])
    chapters.push({ id, file: `${label}/${file}`, markdown: fs.readFileSync(path.join(absoluteDir, file), "utf8") })
  }
  findings.push(...missingChapterFindings(chapters, label))
  const markdown = chapters.map((chapter) => chapter.markdown).join("\n")
  const deliveryPath = resolveHandoffDelivery(root, label)
  if (!deliveryPath) {
    findings.push(
      warning(
        "C11_DELIVERY_COVERAGE",
        "交付映射",
        "未找到该主题域的 req-doc handoff 交付映射（多域时请把 reqPath 指到 requirement-docs/{domain}）：G1 只能按文档自由抽取，短名/域码可能不足",
      ),
    )
  }
  return {
    path: reqPath,
    exists: true,
    isDirectory: true,
    businessName: businessNameOf(chapters[0]?.markdown ?? ""),
    markdown,
    chapters,
    deliveryPath,
    findings,
  }
}

function docFilesIn(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => DOC_FILE_RE.test(file) && !CHAPTER_FILE_RE.test(file))
    .sort()
}

function emptyInput(reqPath: string | null): ReqInput {
  return {
    path: reqPath,
    exists: false,
    isDirectory: false,
    businessName: null,
    markdown: "",
    chapters: [],
    deliveryPath: null,
    findings: [],
  }
}

export function readReqInput(root: string, reqPath: string | undefined | null): ReqInput {
  if (!reqPath) return emptyInput(null)

  const normalized = normalize(reqPath)
  const segments = normalized.split("/")
  const base = segments[segments.length - 1] ?? ""
  const parent = segments[segments.length - 2] ?? ""
  const grandparent = segments[segments.length - 3] ?? ""
  const absolute = absoluteOf(root, reqPath)
  let stat: fs.Stats | null = null
  try {
    stat = fs.statSync(absolute)
  } catch {
    return emptyInput(reqPath)
  }

  const findings: Finding[] = []

  // 直接给域内合成文档：等价于给域目录，交付映射按父目录解析。
  if (stat.isFile() && DOC_FILE_RE.test(base) && grandparent === "requirement-docs") {
    const dirRel = segments.slice(0, -1).join("/")
    return readCombinedDoc(root, reqPath, dirRel, dirRel, absolute, findings, false)
  }

  // requirement-docs 根：新布局只在单域时可直接解析，多域必须指定域目录。
  if (stat.isDirectory() && base === "requirement-docs") {
    const domainDirs = fs
      .readdirSync(absolute)
      .filter((name) => {
        const full = path.join(absolute, name)
        try {
          return fs.statSync(full).isDirectory() && docFilesIn(full).length > 0
        } catch {
          return false
        }
      })
      .sort()
    if (domainDirs.length === 1) {
      const domain = domainDirs[0]
      const docs = docFilesIn(path.join(absolute, domain))
      return readCombinedDoc(root, reqPath, `${normalized}/${domain}`, `${normalized}/${domain}`, path.join(absolute, domain, docs[0]), findings, true)
    }
    if (domainDirs.length > 1) {
      return {
        ...emptyInput(reqPath),
        exists: true,
        isDirectory: true,
        findings: [
          blocker(
            "C01_REQ_CHAPTER_MISSING",
            reqPath,
            `requirement-docs 根目录含多个主题域（${domainDirs.join("、")}）；请把 reqPath 指到 requirement-docs/{domain}`,
          ),
        ],
      }
    }
    return readLegacyChapterDir(root, reqPath, normalized, absolute, findings)
  }

  // 域目录：优先合成文档，其次旧版章节文件。
  if (stat.isDirectory() && parent === "requirement-docs") {
    const docs = docFilesIn(absolute)
    if (docs.length === 0) return readLegacyChapterDir(root, reqPath, normalized, absolute, findings)
    return readCombinedDoc(root, reqPath, normalized, normalized, path.join(absolute, docs[0]), findings, true)
  }

  // 旧单文件（docs/{业务}_开发需求.md 或任意 markdown）：保持原行为。
  const markdown = fs.readFileSync(absolute, "utf8")
  return {
    path: reqPath,
    exists: true,
    isDirectory: false,
    businessName: businessNameOf(markdown),
    markdown,
    chapters: [],
    deliveryPath: resolveDeliveryPath(reqPath),
    findings: [],
  }
}
