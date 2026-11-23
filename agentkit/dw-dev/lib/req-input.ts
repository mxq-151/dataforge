/**
 * G1 需求输入：兼容「旧单文件 _开发需求.md」与「requirement-docs/ 按域章节目录」。
 *
 * 目录布局约定（req-doc 唯一真源）：
 * - `requirement-docs/{domain}/01_需求背景.md` … `09_待确认问题.md`；
 * - `reqPath` 可以是域目录（推荐）或 `requirement-docs` 根目录（仅单域可直接解析）；
 * - 业务名从章节的「> 业务名称：」元数据行读取，旧文档回退 H1；
 * - 交付映射不在最终目录，由 `<procsRoot>/req-doc/handoff.json` 按域指向。
 */
import fs from "node:fs"
import path from "node:path"
import { blocker, warning, type Finding } from "./schema"
import { resolveDeliveryPath, resolveHandoffDelivery } from "./delivery"

const CHAPTER_FILE_RE = /^(\d{2})_(.+)\.md$/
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

/** 需求目录：`requirement-docs` 根或它下面的一层域目录。 */
function isRequirementDocsTarget(root: string, reqPath: string): boolean {
  const normalized = normalize(reqPath)
  const segments = normalized.split("/")
  const base = segments[segments.length - 1] ?? ""
  const parent = segments[segments.length - 2] ?? ""
  if (base === "requirement-docs") return true
  if (parent !== "requirement-docs" || !base) return false
  try {
    const absolute = path.isAbsolute(normalized) ? normalized : path.join(root, normalized)
    return fs.statSync(absolute).isDirectory()
  } catch {
    return false
  }
}

export function readReqInput(root: string, reqPath: string | undefined | null): ReqInput {
  const none: ReqInput = {
    path: reqPath ?? null,
    exists: false,
    isDirectory: false,
    businessName: null,
    markdown: "",
    chapters: [],
    deliveryPath: null,
    findings: [],
  }
  if (!reqPath) return none

  if (isRequirementDocsTarget(root, reqPath)) {
    const absolute = path.isAbsolute(reqPath) ? reqPath : path.join(root, normalize(reqPath))
    const findings: Finding[] = []
    const files = fs.existsSync(absolute)
      ? fs.readdirSync(absolute).filter((file) => CHAPTER_FILE_RE.test(file)).sort()
      : []
    if (files.length === 0) {
      findings.push(
        blocker(
          "C01_REQ_CHAPTER_MISSING",
          reqPath,
          "需求目录下没有章节文件；请先跑 req-doc 的 finalize-doc 按域生成 01~09 章",
        ),
      )
      return { ...none, path: reqPath, exists: fs.existsSync(absolute), isDirectory: true, findings }
    }

    const labelDir = normalize(reqPath)
    const chapters: ReqChapter[] = []
    for (const file of files) {
      const id = Number(CHAPTER_FILE_RE.exec(file)?.[1])
      const markdown = fs.readFileSync(path.join(absolute, file), "utf8")
      chapters.push({ id, file: `${labelDir}/${file}`, markdown })
    }
    const present = new Set(chapters.map((chapter) => chapter.id))
    for (const id of REQUIRED_CHAPTERS) {
      if (!present.has(id)) {
        findings.push(
          blocker("C01_REQ_CHAPTER_MISSING", `第 ${id} 章`, `${labelDir}/ 缺少第 ${id} 章文件，G1 不能按残缺输入开跑`),
        )
      }
    }

    const markdown = chapters.map((chapter) => chapter.markdown).join("\n")
    const businessName = businessNameOf(chapters[0]?.markdown ?? "")
    const deliveryPath = resolveHandoffDelivery(root, reqPath)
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
      businessName,
      markdown,
      chapters,
      deliveryPath,
      findings,
    }
  }

  const absolute = path.isAbsolute(reqPath) ? reqPath : path.join(root, reqPath)
  if (!fs.existsSync(absolute)) return none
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
