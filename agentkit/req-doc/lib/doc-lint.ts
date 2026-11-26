/**
 * 文档级确定性 lint（2026-11-27 新增，req-doc 3.2.2）。
 *
 * 背景：本体清单只约束「素材接地」（不编造表/列/指标），文档叙事的自洽性——
 * 编号体系、交叉引用、计数语句、步骤产出归属——此前完全依赖 doc-reviewer 的
 * LLM 阅读（req-validate 不读正文）。复盘 round1/round2 的 15 条问题：除 1.5 条
 * 素材级外全部属于叙事自洽/流程转录错误。本模块用纯规则机械捕获其中可判定的
 * 部分，全部零 LLM 成本：
 *
 * - E_XREF_SECTION（error）：§N.M.K 指向不存在的小节；
 * - E_DOC_COUNT_MISMATCH（error）：第 9 章汇总句「共 X 条/阻断 Y 条」与逐条条目数不符；
 * - E_XREF_UNDEF（warning）：编号被引用但全文无定义（P99 等统计阈值语义可能误报，注明可忽略）；
 * - E_XREF_RANGE（warning）：范围引用（P1—P6）展开后存在未定义编号；
 * - E_CHAPTER_NAMED_REF（warning）：第 N 章「XXX」的名称在第 N 章标题中找不到；
 * - E_ID_COLLISION（warning）：同一编号在 ≥2 张表的首列定义（语义可能冲突，如优先级 P1 vs 标签 P1）；
 * - E_OUTPUT_DUP（warning）：同一编号在 ≥2 个表格行被「产出」声明（排除「不含/未」否定）；
 * - E_METRIC_UNDELIVERED（warning）：§3 判「可落地」的指标未出现在 §6 任何交付对象的「支撑指标」列
 *   （定义了却无处交付；req-20261127-060540-agub 的 M-11 教训——审查员点名后仍留在定稿里）；
 * - E_RATIO_ZERO_DENOM（warning）：§3 存在除零语义句时，带分母且可落地的比例指标未全部列入
 *   （分母可为 0 的指标在除零清单缺席时，下游提案会固化未定义语义）。
 *
 * 纯函数：同样输入必得同样输出。形态校准基于 req-20261127-012402-iusu 实测文档
 * （表格首列编号定义、`S1` 场景与 `S-1` 问题同前缀异形态、`T-1` 时效语义等）。
 */

export type DocLintFinding = {
  code: string
  severity: "error" | "warning"
  message: string
  anchors: string[]
}

/** 编号 token：前缀 1-2 位大写 + 可选连字符 + 数字 + 可选小写后缀。`M4a`/`S-1`/`DQ-2`/`T-5`。 */
const TOKEN_RE = /\b([A-Z]{1,2})(-?)(\d{1,2})([a-z])?\b/g

/** 平台管线代称（G1—G14：G2 业务建模清单、G5 库表等）出现在正文属正常表述，不是文档编号体系。 */
function isDocToken(prefix: string): boolean {
  return prefix !== "G"
}

/** 范围引用：`P1—P6` / `S1—S7` / `M1—M3`（同前缀同连字符形态）。 */
const RANGE_RE = /\b([A-Z]{1,2})(-?)(\d{1,2})([a-z]?)\s*[—~－]\s*\1(?:\2)(\d{1,2})(?:\3)?\b/g

/** 小节引用：`§9.2.1`。 */
const SECTION_REF_RE = /§(\d+(?:\.\d+)*)/g

/**
 * 「编号列」单元格：整格就是一个编号（`M1`/`S-1`/`DQ-2`）。
 * 首列为长文本（如「行为类指标（M1—M3…）更新频率」）时括号内的编号是引用不是定义，
 * 不算编号列——这是 M 系列在 §3.2 指标表与 §5 时效表间误报冲突的根因。
 */
const CELL_TOKEN_RE = /^([A-Z]{1,2}-?\d{1,2}[a-z]?)$/

/** 命名引用：`第 9 章「XXX」`。 */
const NAMED_REF_RE = /第\s*(\d+)\s*章\s*[「']([^」']+)[」']/g

/** 产出声明否定词：token 前窗口内出现则不算声明。 */
const NEGATION_WORDS = ["不含", "未产出", "不再", "禁止", "除外", "排除", "非本"]

type TokenOccurrence = { lineNo: number; isDef: boolean; inTable: boolean; text: string }

type Table = {
  headerLine: number
  headerCells: string[]
  rows: { lineNo: number; cells: string[] }[]
}

export function lintDocBody(markdown: string): DocLintFinding[] {
  const findings: DocLintFinding[] = []
  const body = stripCodeFences(markdown)
  const lines = body.split(/\r?\n/)

  // ── 结构索引 ──────────────────────────────────────────────────────
  const headings = new Set<string>() // "9" / "9.2" / "9.2.1"
  const headingLinesByChapter = new Map<string, string[]>() // 章 → 该章内标题文本（含章标题）
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^#{2,4}\s+(\d+(?:\.\d+)*)\.?\s*(.*)$/.exec(lines[i])
    if (!match) continue
    headings.add(match[1])
    const chapter = match[1].split(".")[0]
    const bucket = headingLinesByChapter.get(chapter) ?? []
    bucket.push(`${match[1]} ${match[2]}`)
    headingLinesByChapter.set(chapter, bucket)
  }

  // 第 9 章行区间
  let ch9Start = -1
  let ch9End = lines.length
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##\s+9\./.test(lines[i])) ch9Start = i
    else if (ch9Start >= 0 && /^##\s+\d+\./.test(lines[i])) {
      ch9End = i
      break
    }
  }

  // ── 表格解析（首列编号 / 产出声明 / 阻断列）────────────────────────
  const tables: Table[] = []
  let current: Table | null = null
  for (let i = 0; i < lines.length; i += 1) {
    const isRow = /^\s*\|.*\|\s*$/.test(lines[i])
    if (isRow) {
      const cells = splitRow(lines[i])
      if (!current) {
        current = { headerLine: i, headerCells: cells, rows: [] }
      } else if (!/^[\s:|-]+$/.test(lines[i])) {
        current.rows.push({ lineNo: i + 1, cells })
      }
    } else if (current) {
      tables.push(current)
      current = null
    }
  }
  if (current) tables.push(current)

  const firstColumnTokens = new Map<string, Set<number>>() // token → 表序号集合
  const outputDecls = new Map<string, Set<number>>() // token → 行号集合
  const tablesByIndex = new Map<number, Table>()
  const firstColumnTokensByTable = new Map<number, Set<string>>()
  tables.forEach((table, index) => {
    tablesByIndex.set(index, table)
    const cellTokens = new Set<string>()
    for (const row of table.rows) {
      const firstCell = (row.cells[0] ?? "").trim()
      const cellMatch = CELL_TOKEN_RE.exec(firstCell)
      if (!cellMatch) continue
      const key = cellMatch[1]
      cellTokens.add(key)
      const bucket = firstColumnTokens.get(key) ?? new Set<number>()
      bucket.add(index)
      firstColumnTokens.set(key, bucket)
    }
    firstColumnTokensByTable.set(index, cellTokens)
  })
  scanOutputDecls(lines, outputDecls)

  // ── 编号出现扫描（定义/引用判定）─────────────────────────────────
  const occurrences = new Map<string, TokenOccurrence[]>()
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = TOKEN_RE.exec(line)) !== null) {
      if (!isDocToken(match[1])) continue
      const key = match[0]
      const inTable = /^\s*\|/.test(line)
      let isDef = false
      if (inTable) {
        const firstCell = splitRow(line)[0] ?? ""
        isDef = firstCell === match[0]
      } else if (/^\s*[-*]\s/.test(line)) {
        isDef = true
      } else if (line.lastIndexOf("**", match.index - 1) === match.index - 2) {
        isDef = true
      } else {
        const after = line.slice(match.index + match[0].length, match.index + match[0].length + 2)
        isDef = /^[（(：:]/.test(after)
      }
      const bucket = occurrences.get(key) ?? []
      bucket.push({ lineNo: i + 1, isDef, inTable, text: line.trim().slice(0, 80) })
      occurrences.set(key, bucket)
    }
  }

  // ── R1：引用未定义（warning）──────────────────────────────────────
  const undef: string[] = []
  for (const [key, list] of occurrences) {
    if (!list.some((item) => item.isDef)) {
      undef.push(key)
    }
  }
  if (undef.length > 0) {
    findings.push({
      code: "E_XREF_UNDEF",
      severity: "warning",
      message: `以下编号被正文引用但全文没有定义（表格首列/列表/定义句式均未出现）：${undef.join("、")}。若属统计阈值语义（如 P99）可忽略，否则应补登记或改为文字描述。`,
      anchors: undef,
    })
  }

  // ── R2：范围引用展开缺定义（warning）──────────────────────────────
  const rangeMissing: string[] = []
  RANGE_RE.lastIndex = 0
  let rangeMatch: RegExpExecArray | null
  while ((rangeMatch = RANGE_RE.exec(body)) !== null) {
    if (!isDocToken(rangeMatch[1])) continue
    const prefix = `${rangeMatch[1]}${rangeMatch[2]}`
    const start = Number(rangeMatch[3])
    const end = Number(rangeMatch[5])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 30) continue
    for (let n = start; n <= end; n += 1) {
      const key = `${prefix}${n}`
      const list = occurrences.get(key)
      if (!list || !list.some((item) => item.isDef)) {
        rangeMissing.push(`${key}（位于范围 ${rangeMatch[0]}）`)
      }
    }
  }
  if (rangeMissing.length > 0) {
    findings.push({
      code: "E_XREF_RANGE",
      severity: "warning",
      message: `范围引用展开后存在未定义编号：${rangeMissing.slice(0, 10).join("、")}${rangeMissing.length > 10 ? ` 等 ${rangeMissing.length} 个` : ""}。核对声称的范围与实际登记的编号清单。`,
      anchors: rangeMissing.slice(0, 10),
    })
  }

  // ── R3：§ 小节引用（error）────────────────────────────────────────
  SECTION_REF_RE.lastIndex = 0
  const missingSections: string[] = []
  let sectionMatch: RegExpExecArray | null
  while ((sectionMatch = SECTION_REF_RE.exec(body)) !== null) {
    const num = sectionMatch[1]
    if (!headings.has(num)) {
      missingSections.push(`${num}（第 ${lineOf(body, sectionMatch.index)} 行附近）`)
    }
  }
  if (missingSections.length > 0) {
    findings.push({
      code: "E_XREF_SECTION",
      severity: "error",
      message: `§ 小节引用指向不存在的标题：${missingSections.slice(0, 10).join("、")}。`,
      anchors: missingSections.slice(0, 10),
    })
  }

  // ── R4：第 N 章「名称」引用（warning）────────────────────────────
  NAMED_REF_RE.lastIndex = 0
  const missingNamed: string[] = []
  let namedMatch: RegExpExecArray | null
  while ((namedMatch = NAMED_REF_RE.exec(body)) !== null) {
    const chapter = namedMatch[1]
    const name = namedMatch[2].trim()
    const titleTexts = headingLinesByChapter.get(chapter) ?? []
    const found = titleTexts.some((title) => title.includes(name) || name.includes(title.split(/\s+/).slice(1).join(" ")))
    if (!found) {
      missingNamed.push(`第 ${chapter} 章「${name}」（第 ${lineOf(body, namedMatch.index)} 行）`)
    }
  }
  if (missingNamed.length > 0) {
    findings.push({
      code: "E_CHAPTER_NAMED_REF",
      severity: "warning",
      message: `按名称指向的章节引用在该章标题中找不到：${missingNamed.slice(0, 6).join("、")}。`,
      anchors: missingNamed.slice(0, 6),
    })
  }

  // ── R5：第 9 章计数语句（error）───────────────────────────────────
  if (ch9Start >= 0) {
    const ch9Text = lines.slice(ch9Start, ch9End).join("\n")
    let listItems = 0
    let blockingItems = 0
    for (let i = ch9Start; i < ch9End; i += 1) {
      const line = lines[i]
      if (/^\s*-\s/.test(line)) {
        listItems += 1
        if (line.includes("【阻断】")) blockingItems += 1
      }
    }
    let tableItems = 0
    let tableBlocking = 0
    for (const table of tables) {
      const inCh9 = table.rows.some((row) => row.lineNo > ch9Start + 1 && row.lineNo <= ch9End)
      if (!inCh9) continue
      const blockingCol = table.headerCells.findIndex((cell) => cell.trim() === "阻断")
      for (const row of table.rows) {
        if (row.lineNo <= ch9Start + 1 || row.lineNo > ch9End) continue
        const firstCell = (row.cells[0] ?? "").trim()
        if (!/^([A-Z]{1,2}-?\d{1,2}[a-z]?)$/.test(firstCell)) continue
        tableItems += 1
        if (blockingCol >= 0 && (row.cells[blockingCol] ?? "").trim() === "是") tableBlocking += 1
      }
    }
    const actualTotal = listItems + tableItems
    const actualBlocking = blockingItems + tableBlocking

    const countRe = /共\s*(\d+)\s*条[^。\n]*?阻断\s*(\d+)\s*条/g
    let countMatch: RegExpExecArray | null
    const mismatches: string[] = []
    while ((countMatch = countRe.exec(ch9Text)) !== null) {
      const claimedTotal = Number(countMatch[1])
      const claimedBlocking = Number(countMatch[2])
      if (claimedTotal !== actualTotal || claimedBlocking !== actualBlocking) {
        mismatches.push(
          `声称共 ${claimedTotal} 条/阻断 ${claimedBlocking} 条，实际逐条条目 ${actualTotal} 条（列表 ${listItems} + 表格 ${tableItems}）/阻断 ${actualBlocking} 条`,
        )
      }
    }
    if (mismatches.length > 0) {
      findings.push({
        code: "E_DOC_COUNT_MISMATCH",
        severity: "error",
        message: `第 9 章汇总句与逐条条目不符：${mismatches[0]}。`,
        anchors: ["第 9 章"],
      })
    }
  }

  // ── R6：编号跨表首列复用（warning）───────────────────────────────
  // 同一编号体系的合法复用（如交付映射表重列指标编号，集合为子集关系）不报；
  // 只有「差集非空」（各自都有对方没有的编号，如优先级 P0/P1/P2 vs 标签 P1—P6）才疑似语义冲突。
  const collisions: string[] = []
  for (const [key, tableIndexes] of firstColumnTokens) {
    if (tableIndexes.size < 2) continue
    const indexes = [...tableIndexes]
    const conflictingPair = indexes.some((a) =>
      indexes.some((b) => {
        if (a === b) return false
        const setA = [...(firstColumnTokensByTable.get(a) ?? [])]
        const setB = new Set([...(firstColumnTokensByTable.get(b) ?? [])])
        // a 表存在 b 表没有的编号 → 两个集合互相不包含 → 差集非空
        return setA.some((token) => !setB.has(token))
      }),
    )
    if (conflictingPair) {
      const positions = indexes.map((index) => `表@行${tablesByIndex.get(index)?.headerLine ?? "?" + 1}`).join("、")
      collisions.push(`${key}（${positions}）`)
    }
  }
  if (collisions.length > 0) {
    findings.push({
      code: "E_ID_COLLISION",
      severity: "warning",
      message: `同一编号在多张表格的首列复用，若语义不同（如优先级 vs 画像标签）会误导下游：${collisions.slice(0, 8).join("；")}。`,
      anchors: collisions.slice(0, 8),
    })
  }

  // ── R7：产出声明跨行重复（warning）────────────────────────────────
  const dupOutputs: string[] = []
  for (const [key, lineSet] of outputDecls) {
    if (lineSet.size >= 2) {
      dupOutputs.push(`${key}（行 ${[...lineSet].sort((a, b) => a - b).join("、")}）`)
    }
  }
  if (dupOutputs.length > 0) {
    findings.push({
      code: "E_OUTPUT_DUP",
      severity: "warning",
      message: `同一编号被多个表格行声明「产出」，下游无法判断唯一产出方：${dupOutputs.slice(0, 8).join("；")}。`,
      anchors: dupOutputs.slice(0, 8),
    })
  }

  // ── R8/R9：第 3 章指标表 × 第 6 章交付归属 ─────────────────────────
  // 定位「指标清单」表：表头含「可落地」列，且 ≥3 行首列为 M 系编号。
  const metricTable = findMetricTable(tables)
  if (metricTable) {
    const deliverableIds = metricTable.deliverableIds
    if (deliverableIds.length > 0) {
      // R8：交付归属完整性
      const deliveryTable = tables.find((table) => table.headerCells.some((cell) => cell.includes("支撑指标")))
      if (deliveryTable) {
        const supportCol = deliveryTable.headerCells.findIndex((cell) => cell.includes("支撑指标"))
        const supported = new Set<string>()
        for (const row of deliveryTable.rows) {
          for (const token of expandMetricRefs(row.cells[supportCol] ?? "")) supported.add(token)
        }
        const undelivered = deliverableIds.filter((id) => !supported.has(id))
        if (undelivered.length > 0) {
          findings.push({
            code: "E_METRIC_UNDELIVERED",
            severity: "warning",
            message: `以下指标在第 3 章判「可落地」，但第 6 章没有任何交付对象的「支撑指标」列包含它：${undelivered.join("、")}。可落地指标须有交付归属——加入某个交付对象的支撑指标，或显式声明本轮不交付并登记到第 9 章。`,
            anchors: undelivered,
          })
        }
      }
      // R9：除零语义句覆盖完整性（句不存在时不报——写手可能逐条在口径要点内说明）
      const zeroDenomLine = lines.find(
        (line) =>
          !/^\s*\|/.test(line) &&
          /分母\s*为\s*0/.test(line) &&
          extractTokens(line).some((token) => token.startsWith("M")),
      )
      if (zeroDenomLine && metricTable.ratioIds.length > 0) {
        const listed = new Set(expandMetricRefs(zeroDenomLine).filter((token) => token.startsWith("M")))
        const missing = metricTable.ratioIds.filter((id) => !listed.has(id))
        if (missing.length > 0) {
          findings.push({
            code: "E_RATIO_ZERO_DENOM",
            severity: "warning",
            message: `除零语义句（「…分母为 0…」）未覆盖全部带分母且可落地的比例指标：缺 ${missing.join("、")}。分母可为 0 的指标缺除零语义时，分母为 0 的分组无输出语义，应在除零清单补齐或逐条在口径要点说明。`,
            anchors: missing,
          })
        }
      }
    }
  }

  return findings
}

// ── 内部工具 ──────────────────────────────────────────────────────────

function stripCodeFences(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, (block) => " ".repeat(Math.min(block.length, 4000)))
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())
}

function extractTokens(text: string): string[] {
  const result: string[] = []
  TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_RE.exec(text)) !== null) {
    if (isDocToken(match[1])) result.push(match[0])
  }
  return result
}

/**
 * 「产出」声明扫描：对每个表格行内的编号 token，取其前 25 字符内**最后一个**
 * 「产出」，要求它与 token 同列（之间不跨 `|` 列边界——排除「产出时限」等表头
 * 列名的跨列污染），且 token 前 8 字符窗口无否定词（「不含 M5」「未产出 T-1」
 * 不计为声明）。
 */
function scanOutputDecls(lines: string[], outputDecls: Map<string, Set<number>>): void {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!/^\s*\|/.test(line)) continue
    TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = TOKEN_RE.exec(line)) !== null) {
      if (!isDocToken(match[1])) continue
      const abs = match.index
      const nearWindow = line.slice(Math.max(0, abs - 25), abs)
      const tightWindow = line.slice(Math.max(0, abs - 8), abs)
      const lastDecl = nearWindow.lastIndexOf("产出")
      if (lastDecl < 0) continue
      const between = nearWindow.slice(lastDecl + 2)
      if (between.includes("|")) continue
      if (NEGATION_WORDS.some((word) => tightWindow.includes(word))) continue
      const key = match[0]
      const bucket = outputDecls.get(key) ?? new Set<number>()
      bucket.add(i + 1)
      outputDecls.set(key, bucket)
    }
  }
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1
  }
  return line
}

/** 指标表定位结果：可落地指标（含交付候选）与带分母的可落地比例指标。 */
type MetricTableInfo = {
  deliverableIds: string[]
  ratioIds: string[]
}

/**
 * 定位 §3「指标清单」表：表头含「可落地」列，≥3 行首列为 M 系编号。
 * 可落地判定：可落地性列含「可落地」且不含「不可落地」（如「可落地（promo_sk 级…）」算、
 * 「不可落地（依赖 date_dim）」不算）。比例判定：分母列（表头精确「分母」）非空且非「—」。
 */
function findMetricTable(tables: Table[]): MetricTableInfo | null {
  for (const table of tables) {
    const readyCol = table.headerCells.findIndex((cell) => cell.includes("可落地"))
    if (readyCol < 0) continue
    const mRows = table.rows.filter((row) => /^M-?\d{1,2}[a-z]?$/.test((row.cells[0] ?? "").trim()))
    if (mRows.length < 3) continue
    const denomCol = table.headerCells.findIndex((cell) => cell.trim() === "分母")
    const deliverableIds: string[] = []
    const ratioIds: string[] = []
    for (const row of mRows) {
      const id = (row.cells[0] ?? "").trim()
      const readyCell = (row.cells[readyCol] ?? "").trim()
      if (!readyCell.includes("可落地") || readyCell.includes("不可落地")) continue
      deliverableIds.push(id)
      if (denomCol >= 0) {
        const denomCell = (row.cells[denomCol] ?? "").trim()
        if (denomCell !== "" && denomCell !== "—") ratioIds.push(id)
      }
    }
    return { deliverableIds, ratioIds }
  }
  return null
}

/**
 * 展开「支撑指标」列中的指标引用：单 token（M-11）与范围（M-1～M-5，兼容 —/～/~/－）取并集。
 * 范围要求同前缀同连字符形态，跨度上限 30（与 RANGE_RE 一致），防误展开。
 */
function expandMetricRefs(text: string): string[] {
  const tokens = new Set<string>()
  const rangeRe = /\b([A-Z]{1,2})(-?)(\d{1,2})[a-z]?\s*[—～~－]\s*\1(?:\2)?(\d{1,2})[a-z]?\b/g
  let match: RegExpExecArray | null
  while ((match = rangeRe.exec(text)) !== null) {
    const start = Number(match[3])
    const end = Number(match[4])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 30) continue
    for (let n = start; n <= end; n += 1) tokens.add(`${match[1]}${match[2]}${n}`)
  }
  const singleRe = /\b([A-Z]{1,2}-?\d{1,2}[a-z]?)\b/g
  while ((match = singleRe.exec(text)) !== null) {
    tokens.add(match[1])
  }
  return [...tokens]
}
