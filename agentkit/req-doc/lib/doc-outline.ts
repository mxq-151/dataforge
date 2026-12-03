/**
 * 文档标题大纲校验（4.3.0）。
 *
 * req-render 按 DOC_OUTLINE 输出固定编号小节，写手只填内容；这里机械校验
 * 章标题 / 小节标题 / 顺序 / 是否混入大纲外标题，供 req-validate 与 req-finalize 双门禁使用。
 * 纯函数：同样输入必得同样输出。
 */
import { CHAPTERS, DOC_OUTLINE, type ChapterId } from "./constants"

export type OutlineFinding = {
  code: string
  severity: "error" | "warning"
  message: string
  anchors: string[]
}

function drift(message: string, anchor: string): OutlineFinding {
  return { code: "E_DOC_OUTLINE_DRIFT", severity: "error", message, anchors: [anchor] }
}

export function lintDocOutline(markdown: string): OutlineFinding[] {
  const findings: OutlineFinding[] = []
  const lines = markdown.split(/\r?\n/)
  const seenChapters = new Set<number>()
  const seenSections = new Map<number, Set<string>>()
  let current: ChapterId | null = null
  let expectedIndex = 0
  let lastChapter = 0
  let inFence = false

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^\s*####+\s+/.test(line)) {
      findings.push(drift(`文档出现大纲外的深层标题「${line.trim().slice(0, 60)}」；只允许 ## 章与 ### 固定小节`, "heading-depth"))
      continue
    }
    const chapterMatch = /^##\s+(\d+)\.\s+(.+?)\s*$/.exec(line)
    if (chapterMatch) {
      const id = Number(chapterMatch[1]) as ChapterId
      const expected = CHAPTERS.find((chapter) => chapter.id === id)
      if (!expected) {
        findings.push(drift(`文档出现未知章节「## ${chapterMatch[1]}. ${chapterMatch[2]}」`, `chapter-${chapterMatch[1]}`))
        current = null
        continue
      }
      if (seenChapters.has(id)) {
        findings.push(drift(`第 ${id} 章重复出现`, `chapter-${id}`))
      }
      if (id < lastChapter) {
        findings.push(drift(`章节顺序错乱：第 ${id} 章出现在第 ${lastChapter} 章之后`, `chapter-${id}`))
      }
      lastChapter = Math.max(lastChapter, id)
      if (chapterMatch[2].trim() !== expected.title) {
        findings.push(
          drift(`第 ${id} 章标题漂移：期望「## ${id}. ${expected.title}」，实际「${chapterMatch[2].trim()}」`, `chapter-${id}`),
        )
      }
      current = id
      expectedIndex = 0
      seenChapters.add(id)
      seenSections.set(id, new Set())
      continue
    }
    const sectionMatch = /^###\s+(.+?)\s*$/.exec(line)
    if (sectionMatch) {
      const text = sectionMatch[1].trim()
      if (!current) {
        findings.push(drift(`小节「${text}」不在任何已知章节内`, "section-orphan"))
        continue
      }
      const outline = DOC_OUTLINE[current]
      const expected = outline[expectedIndex]
      if (!expected) {
        findings.push(drift(`第 ${current} 章出现大纲外小节「### ${text}」`, `chapter-${current}`))
        continue
      }
      const wanted = `${expected.id} ${expected.title}`
      if (text !== wanted) {
        findings.push(drift(`第 ${current} 章小节标题漂移：期望「### ${wanted}」，实际「### ${text}」`, `section-${expected.id}`))
        // 按编号回定位，避免一处漂移导致后续小节全部误报。
        const byId = outline.findIndex((section) => text.startsWith(`${section.id} `))
        expectedIndex = byId >= 0 ? byId + 1 : expectedIndex + 1
      } else {
        expectedIndex += 1
      }
      seenSections.get(current)?.add(expected.id)
      continue
    }
    if (/^\s*[*+]\s+/.test(line)) {
      findings.push({
        code: "E_DOC_LIST_MARKER",
        severity: "warning",
        message: `列表符号不是「- 」：「${line.trim().slice(0, 60)}」`,
        anchors: ["list-marker"],
      })
    }
  }

  for (const chapter of CHAPTERS) {
    if (!seenChapters.has(chapter.id)) {
      findings.push(drift(`文档缺少第 ${chapter.id} 章「## ${chapter.id}. ${chapter.title}」`, `chapter-${chapter.id}`))
      continue
    }
    const seen = seenSections.get(chapter.id) ?? new Set<string>()
    for (const section of DOC_OUTLINE[chapter.id]) {
      if (!seen.has(section.id)) {
        findings.push(drift(`第 ${chapter.id} 章缺少固定小节「### ${section.id} ${section.title}」`, `section-${section.id}`))
      }
    }
  }
  return findings
}
