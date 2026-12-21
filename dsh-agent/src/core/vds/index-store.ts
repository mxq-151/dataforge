/** VDS 持久索引：版本链 / patch 日志 / 实体锚定 / provenance。
 *
 * 优先 node:sqlite（WAL）；运行时不可用则 JSON 降级，接口一致。
 * 文件本体是唯一编辑真相，索引可由版本链重放重建。
 */
import fs from "node:fs"
import path from "node:path"
import type { Patch, VersionNode } from "../../shared/model"
import { atomicWriteFileSync } from "../../shared/atomic-file"
import { assertSafeWorkspaceDirectory, assertSafeWorkspaceFile } from "../../shared/workspace-paths"

export interface EntityAnchorRecord {
  entityId: string
  entityType: string
  artifact: string
  blockId: string
  ontologyVersion?: number
  schemaVersion?: string
  stale?: boolean
}

export interface VersionRecord extends Omit<VersionNode, "patches"> {
  patches: Patch[]
}

/** 旧版本链使用 requirementId；读取时归一化为 designDocId，新写入不再使用旧键。 */
function normalizeVersionRecord(record: VersionRecord & { requirementId?: string }): VersionRecord {
  if (!record.designDocId && record.requirementId) record.designDocId = record.requirementId
  delete record.requirementId
  return record
}

export interface IndexStore {
  appendVersion(node: VersionRecord): void
  listVersions(artifact: string): VersionRecord[]
  latestVersion(artifact: string): VersionRecord | undefined

  replaceAnchors(artifact: string, anchors: EntityAnchorRecord[]): void
  listAnchors(filter?: { artifact?: string; entityId?: string }): EntityAnchorRecord[]
  markStale(entityId: string, stale: boolean): void

  /** 已冻结（watcher 处理中）的 artifact 集合。 */
  freeze(artifact: string): void
  unfreeze(artifact: string): void
  isFrozen(artifact: string): boolean

  /** 释放底层资源（SQLite 连接等）。Windows 上删除 .db 前必须先关闭连接。 */
  close(): void
}

// ── JSON 实现 ─────────────────────────────────────────────────────

interface JsonRoot {
  versions: Record<string, VersionRecord[]>
  anchors: EntityAnchorRecord[]
  frozen: string[]
}

export class JsonIndexStore implements IndexStore {
  private root: JsonRoot = { versions: {}, anchors: [], frozen: [] }

  constructor(private readonly filePath: string) {
    if (fs.existsSync(filePath)) {
      this.root = JSON.parse(fs.readFileSync(filePath, "utf8")) as JsonRoot
    }
  }

  private flush(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    atomicWriteFileSync(this.filePath, JSON.stringify(this.root), 0o600)
  }

  appendVersion(node: VersionRecord): void {
    const list = (this.root.versions[node.artifact] ??= [])
    list.push(node)
    this.flush()
  }

  listVersions(artifact: string): VersionRecord[] {
    return (this.root.versions[artifact] ?? []).map(normalizeVersionRecord)
  }

  latestVersion(artifact: string): VersionRecord | undefined {
    const list = this.root.versions[artifact]
    return list && list.length > 0 ? normalizeVersionRecord(list[list.length - 1]) : undefined
  }

  replaceAnchors(artifact: string, anchors: EntityAnchorRecord[]): void {
    const others = this.root.anchors.filter((a) => a.artifact !== artifact)
    this.root.anchors = [...others, ...anchors]
    this.flush()
  }

  listAnchors(filter?: { artifact?: string; entityId?: string }): EntityAnchorRecord[] {
    return this.root.anchors.filter(
      (a) => (!filter?.artifact || a.artifact === filter.artifact) && (!filter?.entityId || a.entityId === filter.entityId),
    )
  }

  markStale(entityId: string, stale: boolean): void {
    for (const anchor of this.root.anchors) {
      if (anchor.entityId === entityId) anchor.stale = stale
    }
    this.flush()
  }

  freeze(artifact: string): void {
    if (!this.root.frozen.includes(artifact)) this.root.frozen.push(artifact)
    this.flush()
  }

  unfreeze(artifact: string): void {
    this.root.frozen = this.root.frozen.filter((a) => a !== artifact)
    this.flush()
  }

  isFrozen(artifact: string): boolean {
    return this.root.frozen.includes(artifact)
  }

  close(): void {
    // JSON 后端无持有句柄，无需释放。
  }
}

// ── SQLite 实现（node:sqlite，WAL）────────────────────────────────

interface SqliteStatement {
  run(...args: unknown[]): unknown
  get(...args: unknown[]): unknown
  all(...args: unknown[]): unknown[]
}

interface SqliteDatabase {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  pragma?(source: string, options?: { simple?: boolean }): unknown
  close?(): void
}

/**
 * 进程内所有打开的 SQLite store 注册表。
 * Windows 上删除 .db 文件前必须关闭底层连接（Unix 允许删除已打开的文件，
 * Windows 不允许），测试 teardown 通过 closeAllIndexStores() 统一释放。
 */
const OPEN_STORES = new Set<SqliteIndexStore>()

/** 关闭所有尚未关闭的 SQLite 索引连接（供测试 teardown / 进程退出清理）。 */
export function closeAllIndexStores(): void {
  for (const store of OPEN_STORES) {
    try { store.close() } catch { /* 忽略已关闭的连接 */ }
  }
  OPEN_STORES.clear()
}

export class SqliteIndexStore implements IndexStore {
  private db: SqliteDatabase
  private closed = false

  constructor(filePath: string, openDatabase: (file: string) => SqliteDatabase) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    this.db = openDatabase(filePath)
    OPEN_STORES.add(this)
    // node:sqlite 各版本 API 有差异：优先 pragma()，否则退回 exec("PRAGMA …")
    if (typeof this.db.pragma === "function") this.db.pragma("journal_mode = WAL")
    else this.db.exec("PRAGMA journal_mode = WAL;")
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS versions (
        artifact TEXT NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (artifact, version)
      );
      CREATE TABLE IF NOT EXISTS anchors (
        entity_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        artifact TEXT NOT NULL,
        block_id TEXT NOT NULL,
        ontology_version INTEGER,
        schema_version TEXT,
        stale INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (entity_id, artifact, block_id)
      );
      CREATE TABLE IF NOT EXISTS frozen (artifact TEXT PRIMARY KEY);
    `)
  }

  appendVersion(node: VersionRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO versions (artifact, version, data) VALUES (?, ?, ?)")
      .run(node.artifact, node.version, JSON.stringify(node))
  }

  listVersions(artifact: string): VersionRecord[] {
    const rows = this.db.prepare("SELECT data FROM versions WHERE artifact = ? ORDER BY version").all(artifact) as Array<{ data: string }>
    return rows.map((row) => normalizeVersionRecord(JSON.parse(row.data) as VersionRecord & { requirementId?: string }))
  }

  latestVersion(artifact: string): VersionRecord | undefined {
    const row = this.db.prepare("SELECT data FROM versions WHERE artifact = ? ORDER BY version DESC LIMIT 1").get(artifact) as { data: string } | undefined
    return row ? normalizeVersionRecord(JSON.parse(row.data) as VersionRecord & { requirementId?: string }) : undefined
  }

  replaceAnchors(artifact: string, anchors: EntityAnchorRecord[]): void {
    const del = this.db.prepare("DELETE FROM anchors WHERE artifact = ?")
    const ins = this.db.prepare(
      "INSERT OR REPLACE INTO anchors (entity_id, entity_type, artifact, block_id, ontology_version, schema_version, stale) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    this.db.exec("BEGIN")
    try {
      del.run(artifact)
      for (const a of anchors) ins.run(a.entityId, a.entityType, a.artifact, a.blockId, a.ontologyVersion ?? null, a.schemaVersion ?? null, a.stale ? 1 : 0)
      this.db.exec("COMMIT")
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  listAnchors(filter?: { artifact?: string; entityId?: string }): EntityAnchorRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM anchors WHERE (? IS NULL OR artifact = ?) AND (? IS NULL OR entity_id = ?)")
      .all(filter?.artifact ?? null, filter?.artifact ?? null, filter?.entityId ?? null, filter?.entityId ?? null) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      entityId: String(row.entity_id),
      entityType: String(row.entity_type),
      artifact: String(row.artifact),
      blockId: String(row.block_id),
      ontologyVersion: row.ontology_version === null ? undefined : Number(row.ontology_version),
      schemaVersion: row.schema_version === null ? undefined : String(row.schema_version),
      stale: Number(row.stale) === 1,
    }))
  }

  markStale(entityId: string, stale: boolean): void {
    this.db.prepare("UPDATE anchors SET stale = ? WHERE entity_id = ?").run(stale ? 1 : 0, entityId)
  }

  freeze(artifact: string): void {
    this.db.prepare("INSERT OR IGNORE INTO frozen (artifact) VALUES (?)").run(artifact)
  }

  unfreeze(artifact: string): void {
    this.db.prepare("DELETE FROM frozen WHERE artifact = ?").run(artifact)
  }

  isFrozen(artifact: string): boolean {
    return this.db.prepare("SELECT 1 AS x FROM frozen WHERE artifact = ?").get(artifact) !== undefined
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.db.close?.() } catch { /* 已关闭 */ }
    OPEN_STORES.delete(this)
  }
}

/** 运行时探测 node:sqlite 可用性并构造索引。 */
export function openIndexStore(vdsDir: string): IndexStore {
  const root = path.dirname(path.resolve(vdsDir))
  assertSafeWorkspaceDirectory(root, ".vds")
  if (process.env.DF_INDEX_BACKEND !== "json") {
    const sqlitePath = assertSafeWorkspaceFile(root, ".vds/index.db")
    for (const suffix of ["-wal", "-shm"]) assertSafeWorkspaceFile(root, `.vds/index.db${suffix}`)
    try {
      const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as
        | { DatabaseSync?: unknown }
        | undefined
      const DatabaseSync = builtin?.DatabaseSync
      if (typeof DatabaseSync === "function") {
        return new SqliteIndexStore(sqlitePath, (file) => new (DatabaseSync as new (file: string) => SqliteDatabase)(file))
      }
    } catch {
      // fall through to JSON
    }
  }
  return new JsonIndexStore(assertSafeWorkspaceFile(root, ".vds/index.json"))
}
