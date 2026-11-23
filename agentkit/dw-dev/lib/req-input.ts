/**
 * G1 需求输入：兼容「旧单文件 _开发需求.md」与「requirement-docs/ 章节目录」。
 *
 * 目录布局约定（req-doc 唯一真源）：
 * - `requirement-docs/01_需求背景.md` … `09_待确认问题.md`；
 * - 业务名从首章 H1 读取；
 * - 交付映射不在最终目录，由 `<procsRoot>/req-doc/handoff.json` 指向。
 */
import fs from "node:fs"
import path from "node:path"
import { blocker, warning, type Finding } from "./schema"
import { resolveDeliveryPath, resolveHandoffDelivery } from "./delivery"

const CHAPTER_FILE_RE = /^(\d{2})_(.+)\.md$/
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
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const match = /^#(?!#)\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    return match[1].replace(/\s*开发需求\s*$/, "").trim() || null
  }
  return null
}

function isRequirementDocsDir(root: string, reqPath: string): boolean {
  const normalized = normalize(reqPath)
  if (normalized.endsWith("requirement-docs")) return true
  try {
    const absolute = path.isAbsolute(normalized) ? normalized : path.join(root, normalized)
    return fs.statSync(absolute).isDirectory() && path.basename(absolute) === "requirement-docs"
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

  if (isRequirementDocsDir(root, reqPath)) {
    const absolute = path.isAbsolute(reqPath) ? reqPath : path.join(root, normalize(reqPath))
    const findings: Finding[] = []
    const files = fs.existsSync(absolute)
      ? fs.readdirSync(absolute).filter((file) => CHAPTER_FILE_RE.test(file)).sort()
      : []
    if (files.length === 0) {
      findings.push(
        blocker(
          "C01_REQ_CHAPTER_MISSING",
          "requirement-docs/",
          "需求目录下没有章节文件；请先跑 req-doc 的 finalize-doc 生成 01~09 章",
        ),
      )
      return { ...none, path: reqPath, exists: fs.existsSync(absolute), isDirectory: true, findings }
    }

    const chapters: ReqChapter[] = []
    for (const file of files) {
      const id = Number(CHAPTER_FILE_RE.exec(file)?.[1])
      const markdown = fs.readFileSync(path.join(absolute, file), "utf8")
      chapters.push({ id, file: `requirement-docs/${file}`, markdown })
    }
    const present = new Set(chapters.map((chapter) => chapter.id))
    for (const id of REQUIRED_CHAPTERS) {
      if (!present.has(id)) {
        findings.push(
          blocker("C01_REQ_CHAPTER_MISSING", `第 ${id} 章`, `requirement-docs/ 缺少第 ${id} 章文件，G1 不能按残缺输入开跑`),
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
          "未找到 req-doc handoff 指针或其中没有 deliveryPath：G1 只能按文档自由抽取，短名/域码可能不足",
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
