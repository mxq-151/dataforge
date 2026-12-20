/** 代码工件 segment 解析（02 文档 §5：锚定注释分块，跨语言规范）。
 *
 * 标记：`@segment`（段定界）、`@entity:`（本段实现的本体实体/目标表）、
 * `@publish:`（开发基准发布快照）、`@quality:`（质检规则锚点，位于 sql/{engine}/quality/*.sql）。
 * 注释前缀按语言：SQL `--`、Java/Scala `//`、Python `#`。
 * 代码文件恒为单一模块 C0，blockId = `{文件路径}#C0#{段ID}`。
 */
import type { Block } from "../../shared/model"
import { fingerprint } from "./fingerprint"

export const CODE_MODULE = "C0"

export interface CodeSegment extends Block {
  segmentId: string
  /** 段内 @entity 锚定清单。 */
  entityAnchors: string[]
  /** 段级 @publish 覆盖（无则用文件级基准）。 */
  publish?: number
  rules: string[]
}

export interface ParsedCode {
  artifact: string
  /** 文件级 @publish 基准（header 段声明）。 */
  filePublish?: number
  segments: CodeSegment[]
}

export function commentPrefixOf(file: string): string {
  if (/\.(sql|ddl\.sql|hiveql|dml)$/.test(file)) return "--"
  if (/\.(java|scala|kt|ts|js)$/.test(file)) return "//"
  if (/\.(py|pyf|sh|yml|yaml)$/.test(file)) return "#"
  return "--"
}

const ANCHOR_ENTITY = /@entity:\s*(\S+)/
const ANCHOR_PUBLISH = /@publish:\s*(\d+)/
const ANCHOR_QUALITY = /@quality:\s*(.+)$/

export function parseCode(artifact: string, content: string): ParsedCode {
  const lines = content.split("\n")
  const prefix = commentPrefixOf(artifact)
  const anchorLine = new RegExp(`^\\s*${escapeRe(prefix)}\\s*@(\\w+)(?:[\\s:]\\s*(.*))?$`)

  const segments: CodeSegment[] = []
  let filePublish: number | undefined

  let current: { segmentId: string; start: number; entities: string[]; publish?: number; rules: string[] } | undefined

  const flush = (endLineExclusive: number) => {
    if (!current) return
    const slice = lines.slice(current.start - 1, endLineExclusive)
    segments.push({
      blockId: `${artifact}#${CODE_MODULE}#${current.segmentId}`,
      artifact,
      module: CODE_MODULE,
      type: "segment",
      segmentId: current.segmentId,
      lineStart: current.start,
      lineEnd: endLineExclusive,
      contentHash: fingerprint(slice.join("\n")),
      entityAnchors: current.entities,
      publish: current.publish,
      rules: current.rules,
      entityId: current.entities[0],
    })
  }

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const line = lines[i] ?? ""
    const anchor = anchorLine.exec(line)
    if (!anchor) continue
    const tag = anchor[1]!
    const value = (anchor[2] ?? "").trim()

    if (tag === "segment") {
      flush(i) // 段起点行之前的行不属于任何段（或上一段已结束）
      current = { segmentId: value || `seg-${segments.length + 1}`, start: lineNo, entities: [], rules: [] }
      continue
    }
    if (!current) continue
    if (tag === "entity" && value) current.entities.push(value)
    else if (tag === "publish" && value) {
      const pub = Number(value)
      if (Number.isFinite(pub)) {
        current.publish = pub
        if (current.segmentId === "header") filePublish = pub
      }
    } else if (tag === "quality" && value) current.rules.push(value)
  }

  flush(lines.length)
  return { artifact, filePublish, segments }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 段结构破坏判定：文件存在内容但解析不到任何 segment，或 main 段缺失。 */
export function segmentStructureBroken(parsed: ParsedCode): string | undefined {
  if (parsed.segments.length === 0) return "文件无 @segment 锚定注释，段结构缺失"
  if (!parsed.segments.some((s) => s.segmentId === "main")) return "缺少 @segment main 段"
  return undefined
}
