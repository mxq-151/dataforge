/**
 * spec ↔ 文档漂移检测（纯规则）：编号行、关键单元格、章节汇总计数。
 *
 * 文档由 spec-render 生成后允许写手补叙事，但不允许改表格事实。这里不信任落盘文档里的
 * 任何数字，逐项与 spec 重算结果比对，返回 7.2 中的 E_SPEC_* 系列 finding。
 */
import type { ReqSpec } from "./spec"

export type DriftFinding = {
  code: string
  severity: "error" | "warning"
  message: string
  anchors: string[]
}

type Table = {
  header: string[]
  rows: Array<{ lineNo: number; cells: string[] }>
}

const PREFIX_SECTION: Record<string, "metrics" | "cleaningRules" | "qualityRules" | "freshness" | "delivery" | "acceptance"> = {
  M: "metrics",
  C: "cleaningRules",
  Q: "qualityRules",
  F: "freshness",
  D: "delivery",
  A: "acceptance",
}

const ID_CELL_RE = /^([MCQFDAS])-(\d+)$/

const KEY_COLUMNS: Record<string, string[]> = {
  metrics: ["指标", "口径", "单位", "更新频率"],
  cleaningRules: ["规则编码", "阶段", "动作", "目标表"],
  qualityRules: ["规则类型", "严重级别", "补救动作"],
  freshness: ["更新频率", "分区字段"],
  delivery: ["交付对象", "承载表", "支撑指标"],
  acceptance: ["验收项", "优先级"],
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim())
}

function parseTables(markdown: string): Table[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n")
  const tables: Table[] = []
  let current: Table | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = splitRow(line)
      if (!current) current = { header: cells, rows: [] }
      else if (!/^[\s:|-]+$/.test(line)) current.rows.push({ lineNo: index + 1, cells })
    } else if (current) {
      tables.push(current)
      current = null
    }
  }
  if (current) tables.push(current)
  return tables
}

function expectedRows(spec: ReqSpec, section: string): Record<string, string[]> {
  const map: Record<string, string[]> = {}
  if (section === "metrics") {
    for (const item of spec.metrics) map[item.id] = [item.name, item.caliber, item.unit, item.refresh]
  } else if (section === "cleaningRules") {
    for (const item of spec.cleaningRules) map[item.id] = [item.ruleCode, item.phase, item.action, item.target.table]
  } else if (section === "qualityRules") {
    for (const item of spec.qualityRules) map[item.id] = [item.ruleType, item.severity, item.remediation]
  } else if (section === "freshness") {
    for (const item of spec.freshness) map[item.id] = [item.refresh, item.partitionField ?? "—"]
  } else if (section === "delivery") {
    for (const item of spec.delivery) {
      map[item.id] = [item.name, item.deliveredTables.join("、") || "—", item.metrics.join("、") || "—"]
    }
  } else if (section === "acceptance") {
    for (const item of spec.acceptance) map[item.id] = [item.criterion, item.priority]
  }
  return map
}

function normalizeCell(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

export function lintSpecDoc(markdown: string, spec: ReqSpec): DriftFinding[] {
  const findings: DriftFinding[] = []
  const tables = parseTables(markdown)

  // 文档头规格指纹：spec 升版后 repair 若漏调 req-render({ scope: "header" })，
  // 文档头会停留在旧 specVersion/specHash（req-20261203-123655 round2 实测）。
  // 只在 spec 已记录 specHash 时比对哈希，避免渲染测试等「显式传 hash」场景误报。
  const headerEnd = markdown.search(/^##\s+1\./m)
  const header = headerEnd >= 0 ? markdown.slice(0, headerEnd) : markdown
  const versionInDoc = /specVersion=(\d+)/.exec(header)
  if (versionInDoc && Number(versionInDoc[1]) !== spec.specVersion) {
    findings.push({
      code: "E_SPEC_HASH_DRIFT",
      severity: "error",
      message: `文档头 specVersion=${versionInDoc[1]} 与 spec 实际 ${spec.specVersion} 不一致；请调用 req-render({ scope: "header" }) 同步文档头与交付映射`,
      anchors: ["文档头"],
    })
  }
  const hashInDoc = /specHash=`([^`]+)`/.exec(header)
  if (hashInDoc && spec.trace.specHash && hashInDoc[1] !== spec.trace.specHash) {
    findings.push({
      code: "E_SPEC_HASH_DRIFT",
      severity: "error",
      message: `文档头 specHash=${hashInDoc[1]} 与 spec 实际 ${spec.trace.specHash} 不一致；请调用 req-render({ scope: "header" }) 同步文档头与交付映射`,
      anchors: ["文档头"],
    })
  }

  const seen = new Map<string, { section: string; cells: string[]; header: string[] }>()
  for (const table of tables) {
    const header = table.header.map(normalizeCell)
    const idIndex = header.findIndex((name) => name === "编号")
    if (idIndex < 0) continue
    for (const row of table.rows) {
      const anchor = normalizeCell(row.cells[idIndex] ?? "")
      const match = ID_CELL_RE.exec(anchor)
      if (!match) continue
      const section = PREFIX_SECTION[match[1]]
      if (!section) continue
      if (seen.has(anchor)) {
        findings.push({
          code: "E_SPEC_ROW_EXTRA",
          severity: "error",
          message: `编号 ${anchor} 在文档中出现多个定义行（同一 ID 只能定义一次）`,
          anchors: [anchor],
        })
        continue
      }
      seen.set(anchor, { section, cells: row.cells.map(normalizeCell), header })
    }
  }

  // 第 9 章是列表不是表格：单独抓 `- S-1 ...`。
  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const match = /^[-*]\s+(S-\d+)\b/.exec(line.trim())
    if (!match) continue
    if (seen.has(match[1])) continue
    seen.set(match[1], { section: "openQuestions", cells: [match[1]], header: ["编号"] })
  }

  for (const section of Object.values(PREFIX_SECTION).filter((value, index, all) => all.indexOf(value) === index)) {
    const expected = expectedRows(spec, section)
    for (const id of Object.keys(expected)) {
      if (!seen.has(id)) {
        findings.push({
          code: "E_SPEC_ROW_MISSING",
          severity: "error",
          message: `spec 中的 ${id}（${section}）在文档中没有对应行`,
          anchors: [id],
        })
      }
    }
    for (const [id, record] of seen) {
      if (record.section !== section) continue
      if (!expected[id]) {
        findings.push({
          code: "E_SPEC_ROW_EXTRA",
          severity: "error",
          message: `文档中的 ${id} 不在 spec 的 ${section} 区块`,
          anchors: [id],
        })
        continue
      }
      const keyColumns = KEY_COLUMNS[section] ?? []
      const actual: string[] = []
      for (const name of keyColumns) {
        const index = record.header.indexOf(name)
        actual.push(index >= 0 ? record.cells[index] ?? "" : "")
      }
      const wanted = expected[id]
      for (let index = 0; index < keyColumns.length; index += 1) {
        const expectedCell = normalizeCell(String(wanted[index] ?? ""))
        const actualCell = normalizeCell(actual[index] ?? "")
        if (expectedCell !== actualCell) {
          findings.push({
            code: "E_SPEC_CELL_DRIFT",
            severity: "error",
            message: `${id} 的「${keyColumns[index]}」与 spec 不一致：文档="${actualCell}"，spec="${expectedCell}"`,
            anchors: [id],
          })
        }
      }
    }
  }

  // 第 9 章问题集合
  const expectedQuestions = new Set(spec.openQuestions.map((item) => item.id))
  for (const id of expectedQuestions) {
    if (!seen.has(id)) {
      findings.push({ code: "E_SPEC_ROW_MISSING", severity: "error", message: `spec 中的待确认问题 ${id} 在文档中没有登记`, anchors: [id] })
    }
  }
  for (const [id, record] of seen) {
    if (record.section === "openQuestions" && !expectedQuestions.has(id)) {
      findings.push({ code: "E_SPEC_ROW_EXTRA", severity: "error", message: `文档中的待确认问题 ${id} 不在 spec 中`, anchors: [id] })
    }
  }

  // 汇总句计数
  const countChecks: Array<{ pattern: RegExp; expected: number; label: string }> = [
    { pattern: /本章共\s*(\d+)\s*个指标/, expected: spec.metrics.length, label: "指标" },
    { pattern: /本章共\s*(\d+)\s*条清洗规则/, expected: spec.cleaningRules.length, label: "清洗规则" },
    { pattern: /本章共\s*(\d+)\s*条时效要求/, expected: spec.freshness.length, label: "时效要求" },
    { pattern: /本章共\s*(\d+)\s*个交付对象/, expected: spec.delivery.length, label: "交付对象" },
    { pattern: /本章共\s*(\d+)\s*条质检规则/, expected: spec.qualityRules.length, label: "质检规则" },
    { pattern: /本章共\s*(\d+)\s*条验收项/, expected: spec.acceptance.length, label: "验收项" },
  ]
  for (const item of countChecks) {
    const match = item.pattern.exec(markdown)
    if (!match) continue
    if (Number(match[1]) !== item.expected) {
      findings.push({
        code: "E_SPEC_COUNT_MISMATCH",
        severity: "error",
        message: `第 9 章之前的${item.label}汇总句写 ${match[1]}，spec 实际 ${item.expected}`,
        anchors: [],
      })
    }
  }
  const questionMatch = /本章共\s*(\d+)\s*条待确认问题/.exec(markdown)
  if (questionMatch && Number(questionMatch[1]) !== spec.openQuestions.length) {
    findings.push({
      code: "E_SPEC_COUNT_MISMATCH",
      severity: "error",
      message: `待确认问题汇总句写 ${questionMatch[1]}，spec 实际 ${spec.openQuestions.length}`,
      anchors: [],
    })
  }

  return findings
}
