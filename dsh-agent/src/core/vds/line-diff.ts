/** 行级 LCS diff（watcher 用户手改 → patch 序列用）。 */
import type { Patch } from "../../shared/model"
import { fingerprint } from "./fingerprint"

export interface LineDiffOp {
  type: "same" | "del" | "ins"
  /** del/same：旧文本行号（1 基）；ins：插入位置（旧文本 1 基，= 其前一行号 + 1）。 */
  line: number
  lines: string[]
}

/** 经典 LCS 行 diff（文档规模小，O(n·m) 足够）。 */
export function diffLines(oldText: string, newText: string): LineDiffOp[] {
  const a = oldText.split("\n")
  const b = newText.split("\n")
  const n = a.length
  const m = b.length
  // lcs[i][j] = a[i..] 与 b[j..] 的公共前缀长度
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }

  const ops: LineDiffOp[] = []
  const push = (type: LineDiffOp["type"], line: number, content: string) => {
    const last = ops[ops.length - 1]
    if (last && last.type === type && last.line + (type === "ins" ? 0 : last.lines.length) === line) {
      last.lines.push(content)
    } else {
      ops.push({ type, line, lines: [content] })
    }
  }

  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push("same", i + 1, a[i]!)
      i += 1
      j += 1
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      push("del", i + 1, a[i]!)
      i += 1
    } else {
      push("ins", i + 1, b[j]!)
      j += 1
    }
  }
  while (i < n) {
    push("del", i + 1, a[i]!)
    i += 1
  }
  while (j < m) {
    push("ins", i + 1, b[j]!)
    j += 1
  }
  return ops
}

/** 将 diff op 序列转换为 patch 列表（坐标为旧文本空间，供版本链重放）。 */
export function diffToPatches(oldText: string, ops: LineDiffOp[]): Patch[] {
  const oldLines = oldText.split("\n")
  const patches: Patch[] = []

  const appendPatch = (patch: Patch) => {
    const last = patches[patches.length - 1]
    // 相邻区间合并（del 后紧跟 ins → replace）
    if (last && last.op === "delete" && patch.op === "insert" && patch.lineStart === last.lineEnd + 1) {
      last.op = "replace"
      last.newContent = patch.newContent
      return
    }
    patches.push(patch)
  }

  for (let k = 0; k < ops.length; k += 1) {
    const op = ops[k]!
    if (op.type === "same") continue
    if (op.type === "del") {
      const lineStart = op.line
      const lineEnd = op.line + op.lines.length - 1
      appendPatch({
        blockId: "",
        op: "delete",
        lineStart,
        lineEnd,
        oldFingerprint: fingerprint(oldLines[lineStart - 1] ?? ""),
        contextBefore: oldLines[lineStart - 2],
        contextAfter: oldLines[lineEnd],
      })
    } else {
      const lineStart = op.line
      appendPatch({
        blockId: "",
        op: "insert",
        lineStart,
        lineEnd: lineStart - 1,
        contextBefore: oldLines[lineStart - 2],
        contextAfter: oldLines[lineStart - 1],
        newContent: op.lines,
      })
    }
  }
  return patches
}
