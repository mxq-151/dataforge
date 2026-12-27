/** markdown 文档 → 模块/块树解析（00 §5.1 块模型；边界标记定位，非正则解析内容）。
 *
 * 模块：普通文档为二级标题 `## <moduleId> <标题>`（REQ M0..M4 / DW N0..N6）；
 * merged-v2 设计文档按章节三级标题 `### n.m <标题>` 视为模块（1.1..1.7 / 2.1..2.8）。
 * 块：table-row（表格数据行）、fence（```df-entity EntityType entityId 围栏，
 * 含 info 行）、prose（空行定界段落）。行号 1 基闭区间。
 */
import { isMergedDesignDoc } from "@dataforge/contracts"
import type { Block, ModuleOutline } from "../../shared/model"
import { fingerprint } from "./fingerprint"

export interface ParsedDoc {
  artifact: string
  modules: ModuleOutline[]
  blocks: Block[]
}

const FENCE_INFO = /^```df-entity\s+(\S+)\s+(\S+)\s*$/

export function parseDoc(artifact: string, content: string): ParsedDoc {
  const lines = content.split("\n")
  const blocks: Block[] = []
  const modules: ModuleOutline[] = []
  const mergedDesign = isMergedDesignDoc(content)

  let currentModule: ModuleOutline | undefined
  let counters = new Map<string, number>()

  const flushModule = (endLine: number) => {
    if (currentModule) {
      currentModule.lineEnd = endLine
      modules.push(currentModule)
    }
  }

  let i = 0 // 0 基游标；行号 = i + 1

  while (i < lines.length) {
    const lineNo = i + 1
    const line = lines[i] ?? ""

    // merged-v2 设计文档：### n.m 标题 → 新模块
    if (mergedDesign) {
      const section = /^###\s+(\d+\.\d+)\s*(.*)$/.exec(line)
      if (section) {
        flushModule(lineNo - 1)
        currentModule = {
          moduleId: section[1]!,
          title: (section[2] ?? "").trim(),
          lineStart: lineNo,
          lineEnd: lineNo,
          blocks: [],
        }
        counters = new Map()
        i += 1
        continue
      }
      // 部分标题 `## 1. 分析需求` / `## 2. 数仓设计`：结束上一章节，不单独成模块。
      if (/^##\s/.test(line)) {
        flushModule(lineNo - 1)
        currentModule = undefined
        counters = new Map()
        i += 1
        continue
      }
    } else {
      // 二级标题 → 新模块
      const heading = /^##\s+(\S+)\s*(.*)$/.exec(line)
      if (heading) {
        flushModule(lineNo - 1)
        currentModule = {
          moduleId: heading[1]!,
          title: (heading[2] ?? "").trim(),
          lineStart: lineNo,
          lineEnd: lineNo,
          blocks: [],
        }
        counters = new Map()
        i += 1
        continue
      }
    }

    // fence 起始
    const fenceOpen = FENCE_INFO.exec(line)
    if (fenceOpen) {
      const entityType = fenceOpen[1]!
      const entityId = fenceOpen[2]!
      // 找闭合 ```
      let close = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        if ((lines[j] ?? "").trim() === "```") {
          close = j
          break
        }
      }
      if (close === -1) {
        // 未闭合：作为 prose 处理到文件尾（watcher.block.broken 由上层判定）
        const block: Block = {
          blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "fence", counters),
          artifact,
          module: currentModule?.moduleId ?? "M0",
          type: "prose",
          lineStart: lineNo,
          lineEnd: lines.length,
          contentHash: fingerprint(lines.slice(i).join("\n")),
        }
        blocks.push(block)
        currentModule?.blocks.push(pick(block))
        i = lines.length
        break
      }
      const block: Block = {
        blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "fence", counters),
        artifact,
        module: currentModule?.moduleId ?? "M0",
        type: "fence",
        lineStart: lineNo,
        lineEnd: close + 1,
        contentHash: fingerprint(lines.slice(i, close + 1).join("\n")),
        entityType,
        entityId,
      }
      blocks.push(block)
      currentModule?.blocks.push(pick(block))
      i = close + 1
      continue
    }

    // 表格数据行：| 开头且非分隔行
    if (/^\s*\|/.test(line) && !/^\s*\|[\s:|-]+\|?\s*$/.test(line)) {
      // 表格连续区段：表头+分隔+数据行；数据行各成 table-row 块
      // 向前回看找表头（用于跳过分隔行），数据行逐行成块
      let j = i
      while (j < lines.length && /^\s*\|/.test(lines[j] ?? "")) {
        const rowLine = lines[j] ?? ""
        const isSeparator = /^\s*\|[\s:|-]+\|?\s*$/.test(rowLine)
        if (!isSeparator) {
          // 首个非分隔行视为表头行：并入表头 prose 块不单独成块；
          // 后续数据行成 table-row
          const isHeader = j === i
          if (!isHeader) {
            const block: Block = {
              blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "row", counters),
              artifact,
              module: currentModule?.moduleId ?? "M0",
              type: "table-row",
              lineStart: j + 1,
              lineEnd: j + 1,
              contentHash: fingerprint(rowLine),
              ...entityFromTableRow(rowLine),
            }
            blocks.push(block)
            currentModule?.blocks.push(pick(block))
          } else {
            // 表头行也生成块以便行级寻址（type=table-row，entityId 列同样读取）
            const block: Block = {
              blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "row", counters),
              artifact,
              module: currentModule?.moduleId ?? "M0",
              type: "table-row",
              lineStart: j + 1,
              lineEnd: j + 1,
              contentHash: fingerprint(rowLine),
              ...entityFromTableRow(rowLine),
            }
            blocks.push(block)
            currentModule?.blocks.push(pick(block))
          }
        }
        j += 1
      }
      i = j
      continue
    }

    // 普通代码围栏（非 df-entity info 行）：整体作为 prose 块消费，保证游标推进
    if (/^```/.test(line)) {
      let close = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        if ((lines[j] ?? "").trim() === "```") {
          close = j
          break
        }
      }
      const end = close === -1 ? lines.length : close + 1
      const block: Block = {
        blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "prose", counters),
        artifact,
        module: currentModule?.moduleId ?? "M0",
        type: "prose",
        lineStart: lineNo,
        lineEnd: end,
        contentHash: fingerprint(lines.slice(i, end).join("\n")),
      }
      blocks.push(block)
      currentModule?.blocks.push(pick(block))
      i = end
      continue
    }

    // prose：空行定界
    if (line.trim() !== "") {
      const headingPattern = mergedDesign ? /^#{2,3}\s/ : /^##\s/
      let j = i
      while (j < lines.length && (lines[j] ?? "").trim() !== "" && !/^```/.test(lines[j] ?? "") && !headingPattern.test(lines[j] ?? "") && !/^\s*\|/.test(lines[j] ?? "")) {
        j += 1
      }
      const block: Block = {
        blockId: nextBlockId(artifact, currentModule?.moduleId ?? "M0", "prose", counters),
        artifact,
        module: currentModule?.moduleId ?? "M0",
        type: "prose",
        lineStart: i + 1,
        lineEnd: j,
        contentHash: fingerprint(lines.slice(i, j).join("\n")),
      }
      blocks.push(block)
      currentModule?.blocks.push(pick(block))
      i = j
      continue
    }

    i += 1
  }

  flushModule(lines.length)
  return { artifact, modules, blocks }
}

function pick(block: Block): ModuleOutline["blocks"][number] {
  return {
    blockId: block.blockId,
    type: block.type,
    lineStart: block.lineStart,
    lineEnd: block.lineEnd,
    entityId: block.entityId,
    entityType: block.entityType,
  }
}

function nextBlockId(artifact: string, module: string, kind: string, counters: Map<string, number>): string {
  const key = `${module}#${kind}`
  const n = (counters.get(key) ?? 0) + 1
  counters.set(key, n)
  return `${artifact}#${module}#${kind}-${n}`
}

/** 表格行的 entityId 列读取（00 §5.1：表格行块从 entityId 列读取）。 */
function entityFromTableRow(line: string): { entityId?: string; entityType?: string } {
  const cells = line.split("|").map((c) => c.trim()).filter((c, idx, arr) => !(idx === 0 && c === "") && !(idx === arr.length - 1 && c === ""))
  if (cells.length === 0) return {}
  // 约定：首列为 entityId
  const first = cells[0]!
  if (first.toLowerCase() === "entityid") return {}
  if (/^[a-zA-Z][\w:./-]*$/.test(first) && first.length > 2) {
    return { entityId: first }
  }
  return {}
}
