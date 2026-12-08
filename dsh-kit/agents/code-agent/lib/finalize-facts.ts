/**
 * code-finalize 的可信文件集合与磁盘指纹。
 *
 * 模型可以省略 files；只要传入，就只能引用 facts/reviewPlan/回执已经登记的
 * 路径。最终输出不采用模型自报的 hash/bytes，而是逐个从磁盘读取后重算。
 * plans/*.json 属于审查产物：参与可读性校验，但不放进交付代码 files。
 */
import fs from "node:fs"
import path from "node:path"
import { resolveInside, sha256 } from "../../../shared/lib/util"
import { isPlanArtifactPath } from "../../../shared/code-artifact/code-structure"
import { normalizeHash } from "./doc-ledger"
import { normalizeRequirementCoverage } from "./coverage/mapping"

export interface FinalizeFile {
  path: string
  hash: string
  bytes: number
}

interface RegisteredEntry {
  path: string
  hash?: unknown
  bytes?: unknown
}

export interface InspectFinalizeFilesOptions {
  facts: Record<string, unknown>
  workspace?: string
  /** 模型在 finalize 中提交的 files；省略时仍会输出全部可信登记文件。 */
  requestedFiles?: unknown
  /** 兼容旧行为：显式提交 files 时，不得用不完整清单代替必需范围。 */
  requireRequestedCoverage?: boolean
}

export interface InspectFinalizeFilesResult {
  files: FinalizeFile[]
  /** 已登记的 plans/*.json；只做磁盘校验，不进入交付 files。 */
  planArtifacts: FinalizeFile[]
  paths: string[]
  requiredPaths: string[]
  problems: string[]
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function normalizeFinalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "")
}

function pathOf(value: unknown): string {
  if (typeof value === "string") return normalizeFinalizePath(value)
  const item = recordOf(value)
  return typeof item?.path === "string" ? normalizeFinalizePath(item.path) : ""
}

function addPath(target: RegisteredEntry[], seen: Map<string, RegisteredEntry>, value: unknown): void {
  const pathValue = pathOf(value)
  if (!pathValue) return
  const item = recordOf(value)
  const existing = seen.get(pathValue)
  if (existing) {
    // requiredFiles 常先以字符串出现；后续 facts/receipts 的元数据仍要合并，
    // 不能因路径去重而丢失无 workspace 时的声明校验依据。
    if (existing.hash === undefined && item?.hash !== undefined) existing.hash = item.hash
    if (existing.bytes === undefined && item?.bytes !== undefined) existing.bytes = item.bytes
    return
  }
  const entry: RegisteredEntry = {
    path: pathValue,
    ...(item && item.hash !== undefined ? { hash: item.hash } : {}),
    ...(item && item.bytes !== undefined ? { bytes: item.bytes } : {}),
  }
  seen.set(pathValue, entry)
  target.push(entry)
}

function addPaths(target: RegisteredEntry[], seen: Map<string, RegisteredEntry>, value: unknown): void {
  if (!Array.isArray(value)) return
  for (const item of value) addPath(target, seen, item)
}

function checkedHashPaths(value: unknown): string[] {
  const record = recordOf(value)
  const hashes = recordOf(record?.checkedHashes)
  return hashes ? Object.keys(hashes) : []
}

function isUnsafePath(file: string): boolean {
  return file.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(file) ||
    file.split("/").includes("..") ||
    file.includes("\0")
}

function readDiskFile(workspace: string, file: string): FinalizeFile | null {
  try {
    const absolute = resolveInside(workspace, file)
    const relative = path.relative(path.resolve(workspace), absolute)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null
    const content = fs.readFileSync(absolute)
    return { path: file, hash: sha256(content), bytes: content.length }
  } catch {
    return null
  }
}

function errorCodeForRead(workspace: string, file: string): string {
  try {
    fs.accessSync(path.resolve(workspace, file), fs.constants.F_OK)
    return "files:unreadable"
  } catch {
    return "files:missing"
  }
}

/**
 * 收集可信路径、校验模型声明并重算磁盘指纹。
 * workspace 缺省时只做路径登记/声明一致性校验；真实 guard 的 requireFacts
 * 会强制 workspace 可读，不能把这里的“无磁盘检查”当成放行。
 */
export function inspectFinalizeFiles(options: InspectFinalizeFilesOptions): InspectFinalizeFilesResult {
  const { facts, workspace } = options
  const plan = recordOf(facts.plan)
  const reviewPlan = recordOf(facts.reviewPlan)
  const entries: RegisteredEntry[] = []
  const seen = new Map<string, RegisteredEntry>()

  addPaths(entries, seen, reviewPlan?.requiredFiles)
  addPaths(entries, seen, plan?.files)
  addPaths(entries, seen, facts.files)
  addPaths(entries, seen, facts.sqlFiles)
  addPaths(entries, seen, facts.jobFiles)
  addPaths(entries, seen, facts.requirementEvidenceFiles)

  // 零工作 review 的既有实现文件来自需求映射，而不是空的 plan.files。
  for (const coverage of [facts.requirementCoverage, plan?.requirementCoverage]) {
    for (const mapping of normalizeRequirementCoverage(coverage)) {
      addPaths(entries, seen, mapping.plannedFiles)
    }
  }

  addPaths(entries, seen, checkedHashPaths(facts.lastCheck))
  addPaths(entries, seen, checkedHashPaths(facts.lastPlanCheck))
  const generation = Number(reviewPlan?.reviewGeneration ?? facts.reviewGeneration ?? 0)
  if (Array.isArray(facts.reviewReceipts)) {
    for (const receipt of facts.reviewReceipts) {
      const item = recordOf(receipt)
      if (!item || Number(item.generation ?? 0) !== generation) continue
      addPaths(entries, seen, checkedHashPaths(item))
    }
  }

  const requiredRaw = Array.isArray(reviewPlan?.requiredFiles)
    ? reviewPlan!.requiredFiles
    : Array.isArray(plan?.files)
      ? plan.files
      : facts.files
  const requiredPaths = Array.isArray(requiredRaw)
    ? [...new Set(requiredRaw.map(pathOf).filter(Boolean))]
    : []
  const trusted = new Map(entries.map((entry) => [entry.path, entry]))
  const problems: string[] = []
  const files: FinalizeFile[] = []
  const planArtifacts: FinalizeFile[] = []
  const diskByPath = new Map<string, FinalizeFile>()

  for (const entry of entries) {
    const file = entry.path
    if (isUnsafePath(file)) {
      problems.push(`files:invalid-path:${file}`)
      continue
    }
    if (!workspace) continue
    const actual = readDiskFile(workspace, file)
    if (!actual) {
      problems.push(`${errorCodeForRead(workspace, file)}:${file}`)
      continue
    }
    diskByPath.set(file, actual)
    if (isPlanArtifactPath(file)) planArtifacts.push(actual)
    else files.push(actual)
  }

  const requested = Array.isArray(options.requestedFiles) ? options.requestedFiles : null
  const requestedPaths = new Set<string>()
  if (requested) {
    for (const value of requested) {
      const file = pathOf(value)
      if (!file) {
        problems.push("files:invalid-entry")
        continue
      }
      requestedPaths.add(file)
      if (!trusted.has(file)) {
        problems.push(`files:undeclared:${file}`)
        continue
      }
      const claim = recordOf(value)
      const actual = diskByPath.get(file)
      const registered = trusted.get(file)
      const expectedHash = actual?.hash ?? registered?.hash
      const expectedBytes = actual?.bytes ?? registered?.bytes
      if (claim && claim.hash !== undefined && typeof claim.hash === "string" &&
          typeof expectedHash === "string" && normalizeHash(claim.hash) !== normalizeHash(expectedHash)) {
        problems.push(`files:hash-mismatch:${file}`)
      }
      if (claim && claim.bytes !== undefined && typeof claim.bytes === "number" &&
          typeof expectedBytes === "number" && claim.bytes !== expectedBytes) {
        problems.push(`files:bytes-mismatch:${file}`)
      }
    }

    if (options.requireRequestedCoverage === true) {
      for (const file of requiredPaths) {
        if (isPlanArtifactPath(file)) continue
        if (!requestedPaths.has(file)) problems.push(`files:missing:${file}`)
      }
    }
  }

  return {
    files: files.sort((left, right) => left.path.localeCompare(right.path)),
    planArtifacts: planArtifacts.sort((left, right) => left.path.localeCompare(right.path)),
    paths: entries.map((entry) => entry.path).sort(),
    requiredPaths,
    problems: [...new Set(problems)],
  }
}
