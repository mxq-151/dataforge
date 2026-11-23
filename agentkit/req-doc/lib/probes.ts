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
import type { InventoryFile } from "./inventory"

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

/**
 * 清理：仅保留最新且未超 TTL 的 probe。
 * 删除范围严格限制在 `probes/<probeId>/`，不会碰到 runs/ 或交付目录。
 */
export function pruneProbes(
  root: string,
  options: { ttlDays?: number; maxProbes?: number; now?: number } = {},
): { deleted: string[]; kept: string[] } {
  const ttlDays = options.ttlDays ?? PROBE_TTL_DAYS
  const maxProbes = options.maxProbes ?? MAX_PROBES
  const now = options.now ?? Date.now()
  const cutoff = now - ttlDays * 24 * 60 * 60 * 1000
  const entries = listProbes(root)
  const deleted: string[] = []
  const kept: string[] = []

  entries.forEach((entry, index) => {
    const createdAt = Date.parse(entry.manifest.createdAt ?? "")
    const tooOld = Number.isFinite(createdAt) && createdAt < cutoff
    const overLimit = index >= maxProbes
    if (tooOld || overLimit) {
      fs.rmSync(entry.dir, { recursive: true, force: true })
      deleted.push(entry.probeId)
      return
    }
    kept.push(entry.probeId)
  })

  return { deleted, kept }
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
  const imported = { tables: 0, indicators: 0, quality: 0, previews: 0 }

  const tableIds = new Set(full.tables.map((item) => item.id))
  for (const table of probe.tables ?? []) {
    if (typeof table.id !== "number" || tableIds.has(table.id)) continue
    full.tables.push(table)
    tableIds.add(table.id)
    imported.tables += 1
  }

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
  full.stats.indicatorCount = full.indicators.length
  full.stats.qualityCount = full.quality.length
  full.stats.previewCount = full.previews.filter((item) => item.status === "ok").length
  full.stats.evidenceCount = full.evidence.length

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
