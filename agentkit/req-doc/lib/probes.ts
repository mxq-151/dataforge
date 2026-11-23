/**
 * 临时探索 run：只落 procs 的 `probes/<probeId>/`，不占业务 run 位置。
 *
 * 约束：
 * - 不写 `runs/`、不改 `index.activeByKit`；
 * - 只存证据与 probe.json，不生成任何交付文档；
 * - 有清理规则：最多保留 20 个、超过 7 天自动删除。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { procsRoot } from "../../shared/lib/procs"
import { nowIso, readJson, writeJsonAtomic } from "./constants"
import { MAX_CANDIDATES, MAX_TABLES_LIMIT, type InventoryFile } from "./inventory"

export const PROBE_TTL_DAYS = 7
export const MAX_PROBES = 20

export type ProbeManifest = {
  version: 1
  probeId: string
  createdAt: string
  updatedAt: string
  keywords: string[]
  databaseName: string | null
  topic: string | null
  env: string | null
  note: string | null
  status: string
  evidencePath: string
  tableCount: number
  indicatorCount: number
}

export type ProbeEntry = {
  probeId: string
  dir: string
  manifest: ProbeManifest
}

export function newProbeId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")
  return `probe-${stamp}-${crypto.randomBytes(3).toString("hex")}`
}

export function isSafeProbeId(probeId: string): boolean {
  return /^probe-[0-9A-Za-z_-]{6,64}$/.test(probeId)
}

export function probesRoot(root: string): string {
  return path.join(procsRoot(root), "probes")
}

export function probeDir(root: string, probeId: string): string {
  return path.join(probesRoot(root), probeId)
}

export function probeEvidencePath(root: string, probeId: string): string {
  return path.join(probeDir(root, probeId), "evidence", "data-inventory.json")
}

export function probeManifestPath(root: string, probeId: string): string {
  return path.join(probeDir(root, probeId), "probe.json")
}

export function listProbes(root: string): ProbeEntry[] {
  const dir = probesRoot(root)
  if (!fs.existsSync(dir)) return []
  const out: ProbeEntry[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSafeProbeId(entry.name)) continue
    const manifest = readJson<ProbeManifest>(probeManifestPath(root, entry.name))
    if (!manifest?.probeId) continue
    out.push({ probeId: entry.name, dir: probeDir(root, entry.name), manifest })
  }
  return out.sort((a, b) => String(b.manifest.createdAt).localeCompare(String(a.manifest.createdAt)))
}

export type ProbeCleanupPlan = {
  /** 待删除的绝对目录（只会在 probes/ 下）。 */
  deletes: string[]
  /** 保留的目录名。 */
  kept: string[]
  reasons: Record<string, "ttl" | "max" | "orphan-ttl">
}

/**
 * 计算 probe 清理计划（不删文件，供 req-retention dry-run 复用）。
 *
 * 规则：
 * - 超过 TTL 的目录删除；缺 probe.json 的孤儿目录按目录 mtime 计算年龄；
 * - 剩余目录（含孤儿）按时间倒序，最多保留 maxProbes 个；
 * - 只扫 `probes/probe-*` 目录，不会碰 runs/ 或交付目录。
 */
export function planProbeCleanup(
  root: string,
  options: { ttlDays?: number; maxProbes?: number; now?: number } = {},
): ProbeCleanupPlan {
  const ttlDays = options.ttlDays ?? PROBE_TTL_DAYS
  const maxProbes = options.maxProbes ?? MAX_PROBES
  const now = options.now ?? Date.now()
  const cutoff = now - ttlDays * 24 * 60 * 60 * 1000
  const dir = probesRoot(root)
  if (!fs.existsSync(dir)) return { deletes: [], kept: [], reasons: {} }

  const candidates: Array<{ name: string; dir: string; createdAt: number; orphan: boolean }> = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("probe-")) continue
    const full = path.join(dir, entry.name)
    const manifest = readJson<ProbeManifest>(path.join(full, "probe.json"))
    let mtime = now
    try {
      mtime = fs.statSync(full).mtimeMs
    } catch {
      continue
    }
    const parsed = Date.parse(String(manifest?.createdAt ?? ""))
    candidates.push({
      name: entry.name,
      dir: full,
      createdAt: Number.isFinite(parsed) ? parsed : mtime,
      orphan: !manifest?.probeId,
    })
  }

  candidates.sort((a, b) => b.createdAt - a.createdAt)
  const deletes: string[] = []
  const reasons: Record<string, "ttl" | "max" | "orphan-ttl"> = {}
  const fresh: typeof candidates = []

  for (const item of candidates) {
    if (item.createdAt < cutoff) {
      deletes.push(item.dir)
      reasons[item.dir] = item.orphan ? "orphan-ttl" : "ttl"
      continue
    }
    fresh.push(item)
  }

  for (const item of fresh.slice(maxProbes)) {
    deletes.push(item.dir)
    reasons[item.dir] = "max"
  }

  return { deletes, kept: fresh.slice(0, maxProbes).map((item) => item.name), reasons }
}

/** 执行清理；删除范围严格限制在 `probes/<probeId>/`。 */
export function pruneProbes(
  root: string,
  options: { ttlDays?: number; maxProbes?: number; now?: number } = {},
): { deleted: string[]; kept: string[] } {
  const plan = planProbeCleanup(root, options)
  for (const target of plan.deletes) {
    fs.rmSync(target, { recursive: true, force: true })
  }
  return {
    deleted: plan.deletes.map((target) => path.basename(target)),
    kept: plan.kept,
  }
}

export function writeProbe(
  root: string,
  manifest: Omit<ProbeManifest, "version" | "createdAt" | "updatedAt">,
): ProbeManifest {
  const full: ProbeManifest = {
    version: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...manifest,
  }
  writeJsonAtomic(probeManifestPath(root, manifest.probeId), full)
  return full
}

export function readProbeInventory(root: string, probeId: string): InventoryFile | null {
  return readJson<InventoryFile>(probeEvidencePath(root, probeId))
}

/** 把 probe 证据按 id/ref 合并进业务 inventory；不覆盖本次检索到的新数据。 */
export function mergeProbeInventory(
  full: InventoryFile,
  probe: InventoryFile,
  probeId: string,
  file: string,
): { imported: { tables: number; indicators: number; quality: number; previews: number } } {
  const imported = { tables: 0, indicators: 0, quality: 0, previews: 0, candidates: 0 }
  // 兼容旧版落盘的 inventory：没有 candidates/truncation 字段时按空数组处理。
  const freshCandidates = full.candidates ?? []
  const freshCandidateCount = full.stats.candidateCount ?? full.truncation?.candidateCount ?? freshCandidates.length

  const tableIds = new Set(full.tables.map((item) => item.id))
  for (const table of probe.tables ?? []) {
    if (full.tables.length >= MAX_TABLES_LIMIT) break
    if (typeof table.id !== "number" || tableIds.has(table.id)) continue
    full.tables.push(table)
    tableIds.add(table.id)
    imported.tables += 1
  }

  const candidateIds = new Set(freshCandidates.map((item) => item.id))
  for (const item of probe.candidates ?? []) {
    if (typeof item.id !== "number" || candidateIds.has(item.id)) continue
    candidateIds.add(item.id)
    imported.candidates += 1
    if (freshCandidates.length < MAX_CANDIDATES) freshCandidates.push(item)
  }
  full.candidates = freshCandidates

  const indicatorKeys = new Set(
    full.indicators.map((item) => `${item.id ?? ""}:${item.code ?? ""}:${item.name}:${item.tableId ?? ""}`),
  )
  for (const indicator of probe.indicators ?? []) {
    const key = `${indicator.id ?? ""}:${indicator.code ?? ""}:${indicator.name}:${indicator.tableId ?? ""}`
    if (indicatorKeys.has(key)) continue
    full.indicators.push(indicator)
    indicatorKeys.add(key)
    imported.indicators += 1
  }

  const qualityIds = new Set(full.quality.map((item) => item.tableId))
  for (const item of probe.quality ?? []) {
    if (qualityIds.has(item.tableId)) continue
    full.quality.push(item)
    qualityIds.add(item.tableId)
    imported.quality += 1
  }

  const previewIds = new Set(full.previews.map((item) => item.tableId))
  for (const item of probe.previews ?? []) {
    if (previewIds.has(item.tableId)) continue
    full.previews.push(item)
    previewIds.add(item.tableId)
    imported.previews += 1
  }

  const evidenceKeys = new Set(full.evidence.map((item) => `${item.kind}:${item.ref}`))
  for (const item of probe.evidence ?? []) {
    const key = `${item.kind}:${item.ref}`
    if (evidenceKeys.has(key)) continue
    full.evidence.push(item)
    evidenceKeys.add(key)
  }

  full.stats.tableCount = full.tables.length
  full.stats.candidateCount = freshCandidateCount + imported.candidates
  full.stats.indicatorCount = full.indicators.length
  full.stats.qualityCount = full.quality.length
  full.stats.previewCount = full.previews.filter((item) => item.status === "ok").length
  full.stats.evidenceCount = full.evidence.length
  if (full.truncation) {
    full.truncation = {
      ...full.truncation,
      candidateCount: full.stats.candidateCount,
      returnedTableCount: full.tables.length,
      candidatesReturned: full.candidates.length,
      candidatesTruncated: full.stats.candidateCount > full.candidates.length,
      tablesTruncated: full.stats.candidateCount > full.tables.length,
    }
  }

  const usable = full.tables.some((item) => item.detailStatus === "ok") || full.indicators.length > 0
  if (usable && (full.status === "unauthenticated" || full.status === "forbidden" || full.status === "auth" || full.status === "unavailable")) {
    full.status = "partial"
    full.gaps.push("本次目录检索不可用，已复用 probe 证据；未核实项仍需登记第 9 章")
  }

  ;(full as InventoryFile & { probe?: unknown }).probe = {
    probeId,
    path: file,
    status: probe.status,
    stats: probe.stats,
    imported,
  }
  return { imported }
}
