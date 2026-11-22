/**
 * 机器级中间产物根：~/.dataforge/<host>/procs/<project_code>/。
 *
 * 同一项目的 req-doc 与 dw-dev 共用一个 runs/<runId>/run.json；
 * 后端环境由 DATAFORGE_API_HOST 归一化隔离，项目由 projectRoot 追溯。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "./io"

export type ProcsIndexRun = {
  runId: string
  projectRoot: string
  host: string
  projectCode: string
  kits: string[]
  createdAt: string
  updatedAt: string
}

export type ProcsIndex = {
  version: 1
  host: string
  projectCode: string
  projectRoot: string
  /** 每个 kit 的 active run；req-doc 与 dw-dev 各自独立，互不覆盖。 */
  activeByKit: Record<string, string | null>
  runs: ProcsIndexRun[]
}

export type RunMeta = {
  version: 1
  runId: string
  projectRoot: string
  host: string
  projectCode: string
  createdAt: string
  updatedAt: string
  kits: Record<string, Record<string, unknown>>
}

export function dataforgeHome(): string {
  return process.env.DATAFORGE_HOME?.trim() || path.join(os.homedir(), ".dataforge")
}

/** `http://localhost:8082` → `localhost_8082`；不同端口/协议不会混到同一环境。 */
export function normalizeHost(raw = process.env.DATAFORGE_API_HOST ?? "localhost:8082"): string {
  let host = raw.trim()
  host = host.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "")
  host = host.split("/")[0]
  host = host.replace(/^.*@/, "")
  host = host.replace(/:/g, "_")
  host = host.replace(/[^0-9A-Za-z._-]/g, "-").replace(/-+/g, "-").replace(/^[-.]+|[-.]+$/g, "")
  return host || "localhost_8082"
}

function shortHash(value: string): string {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 6)
}

export function procsRootFor(host: string, code: string): string {
  return path.join(dataforgeHome(), host, "procs", code)
}

export function procsIndexPath(projectRoot: string, host = normalizeHost()): string {
  return path.join(procsRoot(projectRoot, host), "index.json")
}

/**
 * 默认取项目根目录名；同一 host 下同名但 projectRoot 不同时，追加短哈希。
 * 正常路径不会带哈希。
 */
export function projectCode(projectRoot: string, host = normalizeHost()): string {
  const root = path.resolve(projectRoot)
  const base = path.basename(root).replace(/[^0-9A-Za-z._-]/g, "-") || "project"
  const existing = readJson<ProcsIndex>(path.join(procsRootFor(host, base), "index.json"))
  if (!existing?.projectRoot || existing.projectRoot === root) return base
  return `${base}-${shortHash(root)}`
}

export function procsRoot(projectRoot: string, host = normalizeHost()): string {
  return procsRootFor(host, projectCode(projectRoot, host))
}

export function runRoot(projectRoot: string, runId: string, host = normalizeHost()): string {
  return path.join(procsRoot(projectRoot, host), "runs", runId)
}

export function kitRoot(projectRoot: string, runId: string, kit: string, host = normalizeHost()): string {
  return path.join(runRoot(projectRoot, runId, host), kit)
}

export function readRunMeta(projectRoot: string, runId: string, host = normalizeHost()): RunMeta | null {
  return readJson<RunMeta>(path.join(runRoot(projectRoot, runId, host), "run.json"))
}

export function upsertRunMeta(
  projectRoot: string,
  runId: string,
  kit: string,
  patch: Record<string, unknown>,
  host = normalizeHost(),
): RunMeta {
  const root = path.resolve(projectRoot)
  const file = path.join(runRoot(root, runId, host), "run.json")
  const existing = readJson<RunMeta>(file)
  const meta: RunMeta = {
    version: 1,
    runId,
    projectRoot: root,
    host,
    projectCode: projectCode(root, host),
    createdAt: existing?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    kits: { ...(existing?.kits ?? {}), [kit]: { ...(existing?.kits?.[kit] ?? {}), ...patch } },
  }
  writeJsonAtomic(file, meta)
  return meta
}

export function upsertIndexRun(
  projectRoot: string,
  runId: string,
  kit: string,
  host = normalizeHost(),
  options: { active?: boolean } = {},
): ProcsIndex {
  const root = path.resolve(projectRoot)
  const code = projectCode(root, host)
  const file = path.join(procsRootFor(host, code), "index.json")
  const existing = readJson<ProcsIndex>(file)
  const index: ProcsIndex = existing ?? {
    version: 1,
    host,
    projectCode: code,
    projectRoot: root,
    activeByKit: {},
    runs: [],
  }
  const entry = index.runs.find((run) => run.runId === runId)
  if (entry) {
    entry.updatedAt = nowIso()
    entry.kits = [...new Set([...entry.kits, kit])]
  } else {
    const now = nowIso()
    index.runs.push({
      runId,
      projectRoot: root,
      host,
      projectCode: code,
      kits: [kit],
      createdAt: now,
      updatedAt: now,
    })
  }
  index.activeByKit = { ...(index.activeByKit ?? {}) }
  if (options.active !== false) index.activeByKit[kit] = runId
  index.host = host
  index.projectCode = code
  index.projectRoot = root
  writeJsonAtomic(file, index)
  return index
}

export function listProcsRuns(projectRoot: string, host = normalizeHost()): ProcsIndexRun[] {
  return readJson<ProcsIndex>(procsIndexPath(projectRoot, host))?.runs ?? []
}

/** 真实目录实例用：返回当前 root 的 procs 布局。 */
export function procsLayout(projectRoot: string, host = normalizeHost()) {
  const root = procsRoot(projectRoot, host)
  return {
    host,
    projectCode: projectCode(projectRoot, host),
    procsRoot: root,
    indexPath: path.join(root, "index.json"),
    runsRoot: path.join(root, "runs"),
  }
}
