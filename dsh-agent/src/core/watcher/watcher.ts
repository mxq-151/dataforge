/** df-diff-watcher 核心（00 §8）：文件 watcher + 哈希快照 + run 启动全量比对兜底。
 *
 * 外部变更 → 广播 watcher.artifact.edit（冻结该文件 patch 暂存区）→ 行级 diff
 * （与 VDS 版本快照比对）→ 解析成功：author=user 版本 + 受影响实体锚定标 stale；
 * 解析失败：watcher.block.broken 事件（不落版本）。
 */
import fs from "node:fs"
import path from "node:path"
import { fingerprint } from "../vds/fingerprint"
import type { PlatformEvent, VdsStore } from "../vds/store"
import { assertSafeWorkspaceFile, listWorkspaceFiles, resolveInsideWorkspace } from "../../shared/workspace-paths"

const WATCHED_DIRS = ["docs", "sql", "ddl", "spark-app", "flink-app"]

export interface WatcherOptions {
  root: string
  store: VdsStore
  /** 事件出口（插件层接 ctx.emit + events.jsonl）。 */
  onEvent?: (event: PlatformEvent) => void
  /** 防抖毫秒（编辑器原子替换/连续保存合并）。 */
  debounceMs?: number
  /** fs.watch 漏报时的兜底扫描间隔；0 关闭。 */
  pollIntervalMs?: number
}

export interface WatchStatus {
  running: boolean
  /** 哈希快照中的受管文件数。 */
  trackedFiles: number
  frozen: string[]
}

export class DiffWatcher {
  private readonly root: string
  private readonly store: VdsStore
  private readonly onEvent?: (event: PlatformEvent) => void
  private readonly debounceMs: number
  private readonly pollIntervalMs: number
  private hashes = new Map<string, string>()
  private watchers: fs.FSWatcher[] = []
  private pending = new Set<string>()
  private debounceTimer: NodeJS.Timeout | undefined
  private pollTimer: NodeJS.Timeout | undefined
  private refreshing = false
  private running = false

  constructor(opts: WatcherOptions) {
    this.root = opts.root
    this.store = opts.store
    this.onEvent = opts.onEvent
    this.debounceMs = opts.debounceMs ?? 150
    this.pollIntervalMs = opts.pollIntervalMs ?? 2_000
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.snapshotAll()
    for (const dir of WATCHED_DIRS) {
      const abs = path.join(this.root, dir)
      if (!fs.existsSync(abs)) continue
      try {
        const watcher = fs.watch(abs, { recursive: true }, (_event, filename) => {
          if (!filename) return
          const rel = `${dir}/${filename.toString().replaceAll(path.sep, "/")}`
          if (!this.isWatchedFile(rel) || !this.isRegularFile(rel)) return
          this.pending.add(rel)
          this.scheduleFlush()
        })
        this.watchers.push(watcher)
      } catch {
        // 目录不可 watch（平台差异）→ 依赖轮询/run 启动全量比对兜底
      }
    }
    if (this.pollIntervalMs > 0) this.schedulePoll()
  }

  private schedulePoll(): void {
    if (!this.running || this.pollIntervalMs <= 0) return
    this.pollTimer = setTimeout(() => {
      if (!this.running) return
      if (!this.refreshing) {
        this.refreshing = true
        try {
          // 与 fs.watch 共用 processChange；hash 相同则零写入。
          this.refreshAll()
        } catch {
          // 单次扫描失败（文件临时替换/权限）留到下一轮，不终止 watcher。
        } finally {
          this.refreshing = false
        }
      }
      this.schedulePoll()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    for (const w of this.watchers) w.close()
    this.watchers = []
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.running = false
  }

  status(): WatchStatus {
    return { running: this.running, trackedFiles: this.hashes.size, frozen: this.listFrozen() }
  }

  private listFrozen(): string[] {
    const frozen: string[] = []
    // IndexStore 未暴露全量 frozen 枚举：按快照逐个查
    for (const artifact of this.hashes.keys()) {
      if (this.store.isFrozen(artifact)) frozen.push(artifact)
    }
    return frozen
  }

  private isWatchedFile(rel: string): boolean {
    return WATCHED_DIRS.some((d) => rel === d || rel.startsWith(`${d}/`)) && !rel.includes("/.") && !rel.endsWith(".tmp")
  }

  private scheduleFlush(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      const files = [...this.pending]
      this.pending.clear()
      for (const file of files) {
        try {
          this.processChange(file)
        } catch (error) {
          // fs.watch 可能先报目录/临时文件/已删除路径；异步回调里的异常若逃逸，
          // 会成为 uncaughtException 并终止整个 dsh 进程。单文件失败只记事件。
          this.emit("watcher.scan.error", {
            artifact: file,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }, this.debounceMs)
  }

  private isRegularFile(rel: string): boolean {
    try {
      const absolute = path.join(this.root, rel)
      return fs.lstatSync(absolute).isFile() && !fs.lstatSync(absolute).isSymbolicLink()
    } catch {
      // 原子替换的瞬时窗口或删除事件：交给周期扫描按当前磁盘状态兜底。
      return false
    }
  }

  /** 全量哈希快照（run 启动兜底，防 watcher 漏报）。
   * 返回变更文件清单；变更文件的哈希保持旧值，由 processChange 处理后更新。 */
  snapshotAll(): string[] {
    const changed: string[] = []
    const next = new Map(this.hashes)
    for (const dir of WATCHED_DIRS) {
      const abs = path.join(this.root, dir)
      if (!fs.existsSync(abs)) continue
      for (const file of listWorkspaceFiles(this.root, dir)) {
        const rel = path.relative(this.root, file).replaceAll(path.sep, "/")
        if (!this.isWatchedFile(rel)) continue
        const hash = fingerprint(fs.readFileSync(file, "utf8"))
        next.set(rel, hash)
        if (this.hashes.has(rel) && this.hashes.get(rel) !== hash) changed.push(rel)
      }
    }
    // 变更文件保留旧哈希，待 processChange 处理后落新值
    for (const rel of changed) {
      const oldHash = this.hashes.get(rel)
      if (oldHash !== undefined) next.set(rel, oldHash)
      else next.delete(rel)
    }
    this.hashes = next
    return changed
  }

  /** run 启动兜底：全量比对并处理变更。 */
  refreshAll(): string[] {
    const changed = this.snapshotAll()
    for (const file of changed) this.processChange(file)
    return changed
  }

  /** 手动刷新单文件（watcher_refresh 工具）。 */
  refresh(artifact: string): boolean {
    const abs = assertSafeWorkspaceFile(this.root, artifact)
    if (!fs.existsSync(abs)) return false
    this.processChange(artifact)
    return true
  }

  /** 处理一次外部变更（冻结 → diff → user 版本 / broken → 解冻）。 */
  processChange(artifact: string): void {
    const abs = resolveInsideWorkspace(this.root, artifact)
    // 新建/删除目录都会产生 watch 事件；目录不是文档产物，不能按普通文件读取。
    try {
      const stat = fs.lstatSync(abs)
      if (!stat.isFile() || stat.isSymbolicLink()) return
    } catch {
      return
    }
    const hash = fingerprint(fs.readFileSync(abs, "utf8"))
    const prev = this.hashes.get(artifact)
    if (prev === hash) return
    // agent/平台受管写入也会触发文件监听；命中自有写入指纹时只同步快照，
    // 不得记成 author=user 版本（否则后续 patch 会被误判为覆盖用户手改）。
    if (this.store.consumeSelfWrite(artifact, hash)) {
      this.hashes.set(artifact, hash)
      return
    }

    this.emit("watcher.artifact.edit", { artifact })
    this.store.freeze(artifact)
    try {
      const latest = this.store.latestVersion(artifact)
      const prevText = latest ? this.store.versionText(artifact, latest.version) : fs.readFileSync(abs, "utf8")
      const result = this.store.commitUserEdit(artifact, prevText)
      if (result.broken) {
        this.emit("watcher.block.broken", { artifact, docLine: result.broken.docLine, message: result.broken.message })
        // 结构破坏：受影响实体锚定一并标记 stale（修复闭环的输入）
        for (const anchor of this.store.anchors({ artifact })) this.markStale(anchor.entityId)
      } else if (result.version) {
        // 受影响实体锚定 → stale
        const blocks = new Set(result.version.blocksChanged)
        for (const anchor of this.store.anchors({ artifact })) {
          const blockChanged = [...blocks].some((b) => anchor.blockId === b || b.startsWith(`${anchor.blockId.split("#")[0]}#${anchor.blockId.split("#")[1]}#`))
          if (blockChanged) this.markStale(anchor.entityId)
        }
        this.emit("vds.version.committed", { artifact, version: result.version.version, author: "user" })
      }
      this.hashes.set(artifact, hash)
    } finally {
      this.store.unfreeze(artifact)
    }
  }

  private markStale(entityId: string): void {
    this.store.markStale(entityId, true)
    this.emit("watcher.entity.stale", { entityId })
  }

  private emit(type: string, payload: Record<string, unknown>): void {
    this.onEvent?.({ type, payload, timestamp: new Date().toISOString() })
  }
}


