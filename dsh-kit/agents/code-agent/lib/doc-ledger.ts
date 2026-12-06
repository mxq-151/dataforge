/**
 * code-agent 需求台账（设计 §7.4）。
 *
 * 第 5 章指标、第 6 章清洗、第 7 章质检、第 8 章设计项的确定性解析。
 * 实现状态由文档项 + 工作区文件 hash + 计划 + 检查/PlanReport 证据派生，
 * 禁止仅凭“文件存在”判定 implemented。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { sliceChapters } from "../../docs-agent/tools/validate"

export type RequirementType = "metric" | "cleaning" | "quality" | "design" | "delivery"
export type ImplementationStatus = "implemented" | "partial" | "pending" | "stale" | "failed" | "blocked"

export interface LedgerRequirement {
  id: string
  type: RequirementType
  name?: string
  chapter: number
  content: string
  fields: Record<string, string>
  status: ImplementationStatus
  implementationFiles: string[]
  evidenceRefs: string[]
}

export interface DocLedger {
  docHash: string
  requirements: LedgerRequirement[]
  counts: Record<RequirementType, number>
  warnings: string[]
}

function cellRows(chapter: string | undefined): string[][] {
  if (!chapter) return []
  const rows: string[][] = []
  for (const line of chapter.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith("|")) continue
    const cells = trimmed.split("|").slice(1, -1).map((cell) => cell.trim())
    if (cells.length < 2) continue
    if (/^:?-{3,}:?$/.test(cells[0])) continue
    if (/编码|名称|类型|目标|规则/.test(cells[0]) && !/^[A-Za-z]+\d/.test(cells[0])) continue
    rows.push(cells)
  }
  return rows
}

function fieldsFromRows(rows: string[][], labels: string[]): Record<string, string>[] {
  // 兼容“字段：值”逐条列表与表格行；表格首列作为 ID/名称，其余按文档常见列序留存。
  return rows.map((cells) => {
    const fields: Record<string, string> = { code: cells[0], name: cells[1] ?? "" }
    cells.slice(2).forEach((value, index) => {
      fields[labels[index + 2] ?? `column${index + 3}`] = value
    })
    return fields
  })
}

function listedFields(chapter: string | undefined): Record<string, string>[] {
  if (!chapter) return []
  const items: Record<string, string>[] = []
  let current: Record<string, string> | null = null
  for (const line of chapter.split(/\r?\n/)) {
    const codeMatch = line.match(/(?:指标|规则|需求)?编码\s*[：:]\s*([A-Za-z0-9_.-]+)/)
    if (codeMatch) {
      current = { code: codeMatch[1] }
      items.push(current)
      continue
    }
    const fieldMatch = line.match(/^\s*[-*]?\s*([^：:|]{2,20})[：:]\s*(.+)$/)
    if (fieldMatch && current) current[fieldMatch[1].trim()] = fieldMatch[2].trim()
  }
  return items
}

function mergeItems(table: Record<string, string>[], listed: Record<string, string>[]): Record<string, string>[] {
  const map = new Map<string, Record<string, string>>()
  for (const item of [...table, ...listed]) {
    const code = item.code || item["指标编码"] || item["规则编码"] || item["编码"]
    if (!code) continue
    map.set(code, { ...(map.get(code) ?? {}), ...item, code })
  }
  return [...map.values()]
}

export function parseDocLedger(document: string, docHash: string): DocLedger {
  const chapters = sliceChapters(document)
  const warnings: string[] = []
  const requirements: LedgerRequirement[] = []
  const definitions: Array<{ chapter: number; type: RequirementType; labels: string[] }> = [
    { chapter: 5, type: "metric", labels: ["code", "name", "meaning", "grain", "source", "unit"] },
    { chapter: 6, type: "cleaning", labels: ["code", "name", "stage", "action", "target", "expression"] },
    { chapter: 7, type: "quality", labels: ["code", "name", "type", "target", "severity", "handler"] },
    { chapter: 8, type: "design", labels: ["code", "name", "layer", "table", "grain", "source", "partition"] },
  ]
  for (const definition of definitions) {
    const chapter = chapters.get(definition.chapter)
    if (!chapter) {
      warnings.push(`缺少第 ${definition.chapter} 章，无法建立完整 ${definition.type} 台账`)
      continue
    }
    const rows = fieldsFromRows(cellRows(chapter), definition.labels)
    const items = mergeItems(rows, listedFields(chapter))
    for (const fields of items) {
      const id = fields.code
      requirements.push({
        id,
        type: definition.type,
        name: fields.name ?? fields["指标名称"] ?? fields["规则名称"] ?? fields["表名"],
        chapter: definition.chapter,
        content: Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n"),
        fields,
        status: "pending",
        implementationFiles: [],
        evidenceRefs: [],
      })
    }
  }
  // 交付项来自第 8 章中显式 DDL/SQL/作业/PlanReport 引用。
  const designText = chapters.get(8) ?? ""
  const deliveryPaths = new Set<string>()
  for (const match of designText.matchAll(/(?:ddls|sqls|python|spark-app|flink-app|plans)\/[^\s`"'|)]+/g)) {
    deliveryPaths.add(match[0].replace(/[，。；,.;]+$/, ""))
  }
  for (const deliveryPath of deliveryPaths) {
    requirements.push({
      id: `D${String(requirements.length + 1).padStart(3, "0")}`,
      type: "delivery",
      name: deliveryPath,
      chapter: 8,
      content: deliveryPath,
      fields: { path: deliveryPath },
      status: "pending",
      implementationFiles: [],
      evidenceRefs: [],
    })
  }
  const counts: Record<RequirementType, number> = { metric: 0, cleaning: 0, quality: 0, design: 0, delivery: 0 }
  for (const item of requirements) counts[item.type] += 1
  return { docHash, requirements, counts, warnings }
}

export function hashFile(file: string): string | null {
  try {
    return `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`
  } catch {
    return null
  }
}

/**
 * 合并实现证据。files 为当前 facts.files（含 hash），checkPassed/planPassed
 * 只应在当前 scopeHash 有效时传入；文档 hash 变化后统一 stale。
 */
export function deriveImplementationStatus(
  ledger: DocLedger,
  input: {
    workspace: string
    files?: Array<{ path: string; hash?: string }>
    plannedMetrics?: string[]
    plannedTables?: string[]
    checkPassed?: boolean
    planPassed?: boolean
    currentDocHash?: string
  },
): DocLedger {
  const files = input.files ?? []
  const fileByPath = new Map(files.map((file) => [file.path.replace(/^\.\//, ""), file]))
  const plannedMetrics = new Set((input.plannedMetrics ?? []).map((id) => id.toUpperCase()))
  const plannedTables = new Set(input.plannedTables ?? [])
  const docChanged = Boolean(input.currentDocHash && input.currentDocHash !== ledger.docHash)
  const requirements = ledger.requirements.map((item) => {
    const candidates = [...fileByPath.entries()].filter(([filePath]) => {
      const token = item.id.toLowerCase()
      return filePath.toLowerCase().includes(token) || (item.name && filePath.includes(item.name))
    })
    const planned =
      item.type === "metric"
        ? plannedMetrics.has(item.id.toUpperCase())
        : item.type === "design"
          ? plannedTables.has(item.name ?? item.fields.table ?? "")
          : true
    const implementationFiles = candidates.map(([filePath]) => filePath)
    const evidenceRefs: string[] = []
    if (input.checkPassed) evidenceRefs.push("code-check:passed")
    if (input.planPassed) evidenceRefs.push("code-plan-validate:passed")
    const normalizeHash = (value: string): string => (value.startsWith("sha256:") ? value.slice(7) : value)
    const hashMatches = candidates.every(([filePath, file]) => {
      if (!file.hash) return false
      const current = hashFile(path.resolve(input.workspace, filePath))
      return current !== null && normalizeHash(current) === normalizeHash(file.hash)
    })
    let status: ImplementationStatus = "pending"
    if (docChanged) status = "stale"
    else if (candidates.length > 0 && !hashMatches) status = "stale"
    else if (candidates.length > 0 && input.checkPassed && hashMatches) status = "implemented"
    else if (candidates.length > 0 || planned) status = "partial"
    return { ...item, status, implementationFiles, evidenceRefs }
  })
  return { ...ledger, requirements }
}

export function ledgerSummary(ledger: DocLedger): Record<string, unknown> {
  const byStatus: Record<string, number> = {}
  for (const item of ledger.requirements) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1
  return {
    docHash: ledger.docHash,
    counts: ledger.counts,
    byStatus,
    warnings: ledger.warnings,
    requirements: ledger.requirements.slice(0, 120).map((item) => ({
      id: item.id,
      type: item.type,
      name: item.name,
      chapter: item.chapter,
      status: item.status,
      implementationFiles: item.implementationFiles,
      evidenceRefs: item.evidenceRefs,
    })),
  }
}

export function ledgerScopeHash(ledger: DocLedger, files: Array<{ path: string; hash?: string }>, workspace = process.cwd()): string {
  const hash = crypto.createHash("sha256")
  hash.update(ledger.docHash)
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    hash.update(`|${file.path}|${file.hash ?? ""}`)
    if (!file.hash) {
      const current = hashFile(path.resolve(workspace, file.path))
      if (current) hash.update(current)
    }
  }
  return `sha256:${hash.digest("hex")}`
}

/**
 * 当前工作区代码范围指纹：不信任 facts 中的 hash，逐文件重算。
 * 任一必需文件缺失/不可读返回 null（调用方必须拒绝放行，而不是跳过该文件）。
 */
export function workspaceScopeHash(
  docHash: string,
  files: string[],
  workspace: string,
  options: { allowMissing?: boolean } = {},
): { scopeHash: string; fileHashes: Record<string, string> } | null {
  if (typeof docHash !== "string" || !docHash || !workspace) return null
  const root = path.resolve(workspace)
  const hash = crypto.createHash("sha256")
  hash.update(docHash)
  const fileHashes: Record<string, string> = {}
  for (const file of [...new Set(files)].map((item) => item.replace(/^\.\//, "")).sort()) {
    if (!file || path.isAbsolute(file)) return null
    const absolute = path.resolve(root, file)
    const relative = path.relative(root, absolute)
    if (relative.startsWith("..") || path.isAbsolute(relative)) return null
    const current = hashFile(absolute)
    if (!current && !options.allowMissing) return null
    const digest = current ?? "missing"
    fileHashes[file] = digest
    hash.update(`|${file}|${digest}`)
  }
  return { scopeHash: `sha256:${hash.digest("hex")}`, fileHashes }
}

/** planning 阶段文件可能尚未生成：把计划契约纳入非空初始 scopeHash。 */
export function plannedScopeHash(docHash: string, files: string[], plan: unknown): string | null {
  if (typeof docHash !== "string" || !docHash) return null
  const hash = crypto.createHash("sha256")
  hash.update(docHash)
  hash.update(`|plan|${JSON.stringify(plan ?? {})}`)
  for (const file of [...new Set(files)].map((item) => item.replace(/^\.\//, "")).sort()) {
    if (!file || path.isAbsolute(file)) return null
    hash.update(`|planned:${file}`)
  }
  return `sha256:${hash.digest("hex")}`
}

/** 从台账派生仍未完成的需求；空台账/缺章不能被解释成“零工作”。 */
export function pendingRequirementCount(ledger: DocLedger | undefined): number | null {
  if (!ledger || !Array.isArray(ledger.requirements)) return null
  if (ledger.requirements.length === 0) return null
  if (Array.isArray(ledger.warnings) && ledger.warnings.some((warning) => /缺少第 [5-8] 章/.test(warning))) return null
  return ledger.requirements.filter((item) => item.status !== "implemented").length
}
