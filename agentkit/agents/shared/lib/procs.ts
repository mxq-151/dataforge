/**
 * 机器级中间产物根：~/.dataforge/<host>/procs/<project_code>/。
 *
 * run 登记信息走 runstore（runs 表）；index.json 仍是项目级发现索引
 * （前端交付映射查看器用它定位项目目录），继续以文件形式维护。
 */
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { nowIso, readJson, writeJsonAtomic } from "./io"
import { getRunRow, upsertRun } from "./runstore"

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

/**
 * run 登记行（原 runs/<runId>/run.json）。
 * 写读都走 runstore（runs 表）：kit 级 patch 合并进 run_states 由各 kit 自己管理，
 * 这里只维护 runs 一行的登记信息。DB 打不开时返回 null（无降级文件）。
 */
export type RunMeta = {
  runId: string
  projectRoot: string
  host: string
  projectCode: string
  createdAt: string
  updatedAt: string
  status: string
  businessName: string | null
}

export function readRunMeta(projectRoot: string, runId: string, host = normalizeHost()): RunMeta | null {
  const row = getRunRow(path.resolve(projectRoot), runId)
  if (!row) return null
  return {
    runId: row.runId,
    projectRoot: row.projectRoot,
    host: row.host || host,
    projectCode: row.projectCode,
    createdAt: row.startedAt,
    updatedAt: row.updatedAt,
    status: row.status,
    businessName: row.businessName,
  }
}

export function upsertRunMeta(
  projectRoot: string,
  runId: string,
  kit: string,
  patch: Record<string, unknown>,
  host = normalizeHost(),
): RunMeta | null {
  const root = path.resolve(projectRoot)
  const existing = readRunMeta(root, runId, host)
  // patch 里的自由字段（projectKey/question/publishVersion/contentHash…）由各 kit
  // 自己的 state/证据承载；这里只提升 runs 表有对应列的字段。
  const status = typeof patch.status === "string" ? patch.status : existing?.status
  upsertRun(root, {
    runId,
    kit,
    businessName:
      typeof patch.businessName === "string" && patch.businessName.trim()
        ? patch.businessName.trim()
        : (typeof patch.businessName === "string" ? patch.businessName : null),
    modelVersion: typeof patch.modelVersion === "number" ? patch.modelVersion : null,
    status:
      status === "completed" || status === "failed" || status === "stopped" || status === "running"
        ? status
        : "running",
    statusReason: typeof patch.statusReason === "string" ? patch.statusReason : null,
  })
  return readRunMeta(root, runId, host)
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
