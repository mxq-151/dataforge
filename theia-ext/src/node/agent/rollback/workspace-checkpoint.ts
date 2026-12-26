/**
 * 工作区检查点：受管产物文件与 `.vds` 状态的扫描、内容寻址 blob（CAS）、
 * 索引一致性快照、pre/post 差异计算与文件原子恢复。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  atomicWriteFile,
  ensureDirInsideWorkspace,
  resolveInsideWorkspace,
  sha256Buffer,
  sleep
} from './fs-utils.js';

/** 参与检查点与回滚的产物根目录（工作区相对路径）。 */
export const MANAGED_ARTIFACT_ROOTS = [
  'docs',
  'ddl',
  'sql',
  'spark-app',
  'flink-app',
  'sandbox/fixtures'
] as const;

/** `.vds` 内部参与检查点的目录：版本快照与结构化设计文档模型。 */
export const VDS_TRACKED_DIRS = ['.vds/versions', '.vds/design-docs'] as const;

export interface FileState {
  sha256: string;
  size: number;
  mode: number;
}

export interface IndexSnapshotRef {
  backend: 'sqlite' | 'json';
  snapshot: string;
  size: number;
}

export interface CapturedWorkspaceState {
  files: Record<string, FileState>;
  vds: {
    index: IndexSnapshotRef | null;
    files: Record<string, FileState>;
  };
}

export interface FileScanCacheEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  sha256: string;
  mode: number;
}

/** 跨轮次复用的哈希缓存：按路径 + size/mtime/ctime 复用上次 hash，降低每轮扫描开销。 */
export class WorkspaceHashCache {
  private readonly perWorkspace = new Map<string, Map<string, FileScanCacheEntry>>();

  cacheFor(workspace: string): Map<string, FileScanCacheEntry> {
    let map = this.perWorkspace.get(workspace);
    if (!map) {
      map = new Map();
      this.perWorkspace.set(workspace, map);
    }
    return map;
  }

  clear(workspace: string): void {
    this.perWorkspace.delete(workspace);
  }
}

export function sameFileState(a: FileState | null | undefined, b: FileState | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.sha256 === b.sha256;
}

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

function walkRegularFiles(
  workspace: string,
  relRoot: string,
  output: string[]
): void {
  const absRoot = path.join(workspace, relRoot);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absRoot);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isFile()) {
    output.push(relRoot);
    return;
  }
  if (!stat.isDirectory()) return;
  const walk = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = `${relDir}/${entry.name}`;
      let childStat: fs.Stats;
      try {
        childStat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      // 回滚与检查点拒绝跟随符号链接（与受管工具路径安全规则一致）
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) walk(abs, rel);
      else if (childStat.isFile()) output.push(rel);
    }
  };
  walk(absRoot, relRoot);
}

export function listManagedArtifactFiles(workspace: string): string[] {
  const found: string[] = [];
  for (const root of MANAGED_ARTIFACT_ROOTS) {
    walkRegularFiles(workspace, root, found);
  }
  return [...new Set(found.map(toPosix))].sort();
}

export function listVdsTrackedFiles(workspace: string): string[] {
  const found: string[] = [];
  for (const root of VDS_TRACKED_DIRS) {
    walkRegularFiles(workspace, root, found);
  }
  return [...new Set(found.map(toPosix))].sort();
}

// ── 内容寻址 blob ────────────────────────────────────────────────

export function blobPath(blobsDir: string, sha256: string): string {
  return path.join(blobsDir, sha256.slice(0, 2), sha256);
}

export function hasBlob(blobsDir: string, sha256: string): boolean {
  try {
    return fs.statSync(blobPath(blobsDir, sha256)).isFile();
  } catch {
    return false;
  }
}

export function putBlob(blobsDir: string, data: Buffer): string {
  const sha = sha256Buffer(data);
  const file = blobPath(blobsDir, sha);
  if (!hasBlob(blobsDir, sha)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFile(file, data, 0o600);
  }
  return sha;
}

export function readBlob(blobsDir: string, sha256: string): Buffer {
  const file = blobPath(blobsDir, sha256);
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch (error) {
    throw new Error(`检查点 blob 缺失: ${sha256} (${error instanceof Error ? error.message : String(error)})`);
  }
  const actual = sha256Buffer(data);
  if (actual !== sha256) {
    throw new Error(`检查点 blob 校验失败: 期望 ${sha256}，实际 ${actual}`);
  }
  return data;
}

// ── 状态扫描 ─────────────────────────────────────────────────────

interface ScanOptions {
  /** 提供时把文件内容写入 CAS（缺失才写）。 */
  blobsDir?: string;
  cache?: WorkspaceHashCache;
}

function scanFiles(
  workspace: string,
  relPaths: string[],
  options: ScanOptions
): Record<string, FileState> {
  const cache = options.cache?.cacheFor(workspace);
  const result: Record<string, FileState> = {};
  for (const rel of relPaths) {
    const abs = path.join(workspace, rel);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    const cached = cache?.get(rel);
    if (
      cached &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs
    ) {
      result[rel] = { sha256: cached.sha256, size: cached.size, mode: cached.mode };
      // 缓存命中但 blob 可能被外部清理；仅当内容需要入 CAS 且缺失时才重读
      if (options.blobsDir && !hasBlob(options.blobsDir, cached.sha256)) {
        putBlob(options.blobsDir, fs.readFileSync(abs));
      }
      continue;
    }
    const data = fs.readFileSync(abs);
    const sha256 = options.blobsDir ? putBlob(options.blobsDir, data) : sha256Buffer(data);
    const mode = stat.mode & 0o777;
    result[rel] = { sha256, size: data.length, mode };
    cache?.set(rel, {
      size: data.length,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      sha256,
      mode
    });
  }
  // 清理缓存中已消失路径
  if (cache) {
    const present = new Set(relPaths);
    for (const key of [...cache.keys()]) {
      if (!present.has(key)) cache.delete(key);
    }
  }
  return result;
}

export function scanArtifactFiles(
  workspace: string,
  options: ScanOptions = {}
): Record<string, FileState> {
  return scanFiles(workspace, listManagedArtifactFiles(workspace), options);
}

export function scanVdsStateFiles(
  workspace: string,
  options: ScanOptions = {}
): Record<string, FileState> {
  return scanFiles(workspace, listVdsTrackedFiles(workspace), options);
}

// ── 索引快照（SQLite / JSON）────────────────────────────────────

type SqliteDatabaseSync = {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown };
  close(): void;
};

interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabaseSync;
}

function loadSqliteModule(): SqliteModule | null {
  try {
    const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | SqliteModule
      | undefined;
    if (builtin?.DatabaseSync) return builtin;
  } catch {
    // fall through
  }
  return null;
}

export function detectIndexBackend(workspace: string): 'sqlite' | 'json' | null {
  const dbFile = path.join(workspace, '.vds', 'index.db');
  const jsonFile = path.join(workspace, '.vds', 'index.json');
  try {
    if (fs.existsSync(dbFile) || fs.existsSync(`${dbFile}-wal`)) return 'sqlite';
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(jsonFile)) return 'json';
  } catch {
    // ignore
  }
  return null;
}

function sqliteQuoteString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function verifySqliteFile(file: string): void {
  const sqlite = loadSqliteModule();
  if (!sqlite) throw new Error('node:sqlite 不可用');
  const db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    const first = rows[0];
    const value = first ? Object.values(first)[0] : undefined;
    if (String(value).toLowerCase() !== 'ok') {
      throw new Error(`index 快照完整性校验失败: ${String(value)}`);
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * 捕获当前 `.vds` 索引的一致性快照并写入 CAS。
 * sqlite 使用只读连接 `VACUUM INTO`（包含 WAL 中的已提交数据），失败重试；
 * json 直接读取 index.json。
 */
export async function snapshotIndexState(
  workspace: string,
  blobsDir: string
): Promise<IndexSnapshotRef | null> {
  const backend = detectIndexBackend(workspace);
  if (!backend) return null;
  if (backend === 'json') {
    const file = path.join(workspace, '.vds', 'index.json');
    const data = fs.readFileSync(file);
    const snapshot = putBlob(blobsDir, data);
    return { backend: 'json', snapshot, size: data.length };
  }
  const dbFile = path.join(workspace, '.vds', 'index.db');
  const sqlite = loadSqliteModule();
  if (!sqlite) throw new Error('node:sqlite 不可用，无法生成 index.db 快照');
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmpDir = path.join(blobsDir, `.snapshot-${process.pid}-${randomBytes(4).toString('hex')}`);
    const tmpFile = path.join(tmpDir, 'snapshot.db');
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const db = new sqlite.DatabaseSync(dbFile, { readOnly: true, timeout: 5000 });
      try {
        db.exec(`VACUUM INTO ${sqliteQuoteString(tmpFile)}`);
      } finally {
        try {
          db.close();
        } catch {
          // ignore
        }
      }
      verifySqliteFile(tmpFile);
      const data = fs.readFileSync(tmpFile);
      const snapshot = putBlob(blobsDir, data);
      return { backend: 'sqlite', snapshot, size: data.length };
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(150);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
  throw new Error(
    `生成 .vds/index.db 一致性快照失败: ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
}

// ── 检查点状态与 diff ────────────────────────────────────────────

export async function captureWorkspaceState(
  workspace: string,
  blobsDir: string,
  options: { cache?: WorkspaceHashCache; includeIndex?: boolean } = {}
): Promise<CapturedWorkspaceState> {
  const files = scanArtifactFiles(workspace, { blobsDir, cache: options.cache });
  const vdsFiles = scanVdsStateFiles(workspace, { blobsDir, cache: options.cache });
  const index = options.includeIndex === false ? null : await snapshotIndexState(workspace, blobsDir);
  return { files, vds: { index, files: vdsFiles } };
}

/** 只计算 hash 不写 CAS（prompt 收尾捕获 post 态时使用）。 */
export function captureWorkspaceStateReadOnly(
  workspace: string,
  options: { cache?: WorkspaceHashCache } = {}
): { files: Record<string, FileState>; vdsFiles: Record<string, FileState> } {
  return {
    files: scanArtifactFiles(workspace, { cache: options.cache }),
    vdsFiles: scanVdsStateFiles(workspace, { cache: options.cache })
  };
}

export function safeArtifactName(artifact: string): string {
  return artifact.replaceAll('/', '__');
}

function designDocArtifactForModelPath(relPath: string): string | null {
  const issuesMatch = /^\.vds\/design-docs\/(.+)\.issues\.json$/.exec(relPath);
  const plainMatch = issuesMatch ? null : /^\.vds\/design-docs\/(.+)\.json$/.exec(relPath);
  const domain = issuesMatch?.[1] ?? plainMatch?.[1];
  if (!domain || domain.includes('/')) return null;
  return `docs/${domain}/${domain}_数仓设计.md`;
}

/**
 * 计算本轮 agent 实际改动（或影响）的产物路径：
 * - 产物文件 hash 变化（新增/修改/删除）
 * - `.vds/versions/<safeArtifact>` 变化对应的产物
 * - `.vds/design-docs/<域>.json(.issues.json)` 变化对应的设计文档
 */
export function computeAgentChangedPaths(
  preFiles: Record<string, FileState>,
  postFiles: Record<string, FileState>,
  preVdsFiles: Record<string, FileState>,
  postVdsFiles: Record<string, FileState>
): string[] {
  const changed = new Set<string>();
  const allArtifacts = new Set([...Object.keys(preFiles), ...Object.keys(postFiles)]);
  for (const artifact of allArtifacts) {
    if (!sameFileState(preFiles[artifact], postFiles[artifact])) changed.add(artifact);
  }
  const artifactBySafe = new Map<string, string[]>();
  for (const artifact of allArtifacts) {
    const safe = safeArtifactName(artifact);
    const list = artifactBySafe.get(safe) ?? [];
    list.push(artifact);
    artifactBySafe.set(safe, list);
  }
  const allVdsKeys = new Set([...Object.keys(preVdsFiles), ...Object.keys(postVdsFiles)]);
  for (const key of allVdsKeys) {
    if (sameFileState(preVdsFiles[key], postVdsFiles[key])) continue;
    const versionMatch = /^\.vds\/versions\/([^/]+)\//.exec(key);
    if (versionMatch) {
      for (const artifact of artifactBySafe.get(versionMatch[1]) ?? []) changed.add(artifact);
      continue;
    }
    const designArtifact = designDocArtifactForModelPath(key);
    if (designArtifact) {
      changed.add(designArtifact);
      continue;
    }
  }
  return [...changed].sort();
}

export type DiskFileState =
  | { kind: 'file'; state: FileState }
  | { kind: 'missing' }
  | { kind: 'unsafe'; reason: string };

/** 读取工作区磁盘上某个相对路径的当前状态（拒绝符号链接/越界/非普通文件）。 */
export function fileStateOnDisk(workspace: string, relPath: string): DiskFileState {
  try {
    const abs = resolveInsideWorkspace(workspace, relPath);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { kind: 'unsafe', reason: '目标不是普通文件（符号链接/目录/特殊文件）' };
    }
    const data = fs.readFileSync(abs);
    return {
      kind: 'file',
      state: { sha256: sha256Buffer(data), size: data.length, mode: stat.mode & 0o777 }
    };
  } catch (error) {
    return { kind: 'unsafe', reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface RestoreFileOutcome {
  action: 'restored' | 'deleted' | 'recreated' | 'noop';
}

/**
 * 将单个工作区文件恢复到目标状态（null = 目标为不存在）。
 * 写入使用临时文件 + 原子 rename；恢复原文件权限。
 */
export function restoreWorkspaceFile(
  workspace: string,
  blobsDir: string,
  relPath: string,
  target: FileState | null
): RestoreFileOutcome {
  const abs = resolveInsideWorkspace(workspace, relPath);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    stat = undefined;
  }
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new Error(`目标不是普通文件，拒绝恢复: ${relPath}`);
  }
  if (target === null) {
    if (!stat) return { action: 'noop' };
    fs.unlinkSync(abs);
    return { action: 'deleted' };
  }
  const parentRel = path.posix.dirname(toPosix(relPath));
  if (parentRel && parentRel !== '.') {
    ensureDirInsideWorkspace(workspace, parentRel);
  }
  const data = readBlob(blobsDir, target.sha256);
  atomicWriteFile(abs, data, target.mode & 0o777 || 0o644);
  return { action: stat ? 'restored' : 'recreated' };
}
