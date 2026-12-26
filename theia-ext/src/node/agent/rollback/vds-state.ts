/**
 * `.vds` 内部状态回滚：按受影响 artifact 恢复版本快照、设计文档模型，
 * 并选择性替换 `index.db` / `index.json` 中该 artifact 的 versions 与 anchors 行。
 *
 * 未受影响的 artifact 的元数据保持当前状态，避免把用户手改/其它会话产物一起覆盖。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile, readJsonFile, writeJsonFile } from './fs-utils.js';
import {
  detectIndexBackend,
  fileStateOnDisk,
  readBlob,
  restoreWorkspaceFile,
  sameFileState,
  safeArtifactName,
  type FileState,
  type IndexSnapshotRef
} from './workspace-checkpoint.js';

type SqliteDatabaseSync = {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown };
  close(): void;
};

interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabaseSync;
}

function loadSqliteModule(): SqliteModule {
  const builtin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
    | SqliteModule
    | undefined;
  if (!builtin?.DatabaseSync) throw new Error('node:sqlite 不可用，无法回滚 .vds/index.db');
  return builtin;
}

const INDEX_SCHEMA = `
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
    semspec_version INTEGER,
    schema_version TEXT,
    stale INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (entity_id, artifact, block_id)
  );
  CREATE TABLE IF NOT EXISTS frozen (artifact TEXT PRIMARY KEY);
`;

export function designDocModelPaths(artifact: string): string[] {
  const match = /^docs\/([^/]+)\/[^/]+_数仓设计\.md$/.exec(artifact);
  if (!match) return [];
  const domain = match[1];
  return [`.vds/design-docs/${domain}.json`, `.vds/design-docs/${domain}.issues.json`];
}

function versionPrefixForArtifact(artifact: string): string {
  return `.vds/versions/${safeArtifactName(artifact)}/`;
}

function listCurrentVersionKeys(workspace: string, artifact: string): string[] {
  const relDir = `.vds/versions/${safeArtifactName(artifact)}`;
  const absDir = path.join(workspace, relDir);
  let entries: string[];
  try {
    entries = fs.readdirSync(absDir);
  } catch {
    return [];
  }
  const keys: string[] = [];
  for (const name of entries) {
    const abs = path.join(absDir, name);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
    } catch {
      continue;
    }
    keys.push(`${relDir}/${name}`);
  }
  return keys;
}

/** 列出与指定 artifact 相关的全部 `.vds` 文件键（当前存在的 + 目标清单里声明的）。 */
export function listVdsKeysForArtifact(
  workspace: string,
  artifact: string,
  targetVdsFiles?: Record<string, FileState>
): string[] {
  const keys = new Set<string>([...listCurrentVersionKeys(workspace, artifact), ...designDocModelPaths(artifact)]);
  if (targetVdsFiles) {
    const prefix = versionPrefixForArtifact(artifact);
    const designPaths = new Set(designDocModelPaths(artifact));
    for (const key of Object.keys(targetVdsFiles)) {
      if (key.startsWith(prefix) || designPaths.has(key)) keys.add(key);
    }
  }
  return [...keys];
}

/**
 * 恢复某个 artifact 的 VDS 文件（版本快照 + 设计文档模型）。
 * 目标以检查点 manifest 的 `vds.files` 为准：缺失即删除当前对应文件。
 */
export function restoreVdsFilesForArtifact(input: {
  workspace: string;
  blobsDir: string;
  artifact: string;
  targetVdsFiles: Record<string, FileState>;
}): string[] {
  const { workspace, blobsDir, artifact, targetVdsFiles } = input;
  const touched: string[] = [];
  const versionPrefix = versionPrefixForArtifact(artifact);
  const desiredKeys = new Map<string, FileState | null>();
  for (const [key, state] of Object.entries(targetVdsFiles)) {
    if (key.startsWith(versionPrefix)) desiredKeys.set(key, state);
  }
  const designPaths = designDocModelPaths(artifact);
  for (const key of designPaths) {
    desiredKeys.set(key, targetVdsFiles[key] ?? null);
  }
  const currentKeys = new Set<string>([...listCurrentVersionKeys(workspace, artifact), ...designPaths]);
  for (const key of desiredKeys.keys()) currentKeys.add(key);

  for (const key of currentKeys) {
    const target = desiredKeys.get(key) ?? null;
    const currentState = fileStateOnDisk(workspace, key);
    if (currentState.kind === 'unsafe') {
      throw new Error(`VDS 状态路径异常（拒绝恢复）: ${key} - ${currentState.reason}`);
    }
    const desired = target;
    if (!desired && currentState.kind === 'missing') continue;
    if (desired && currentState.kind === 'file' && sameFileState(currentState.state, desired)) continue;
    // 设计文档模型路径由 VDS 内部维护（非用户手改产物），直接按检查点恢复；
    // 版本快照是 append-only 文件，同样直接恢复。
    restoreWorkspaceFile(workspace, blobsDir, key, desired);
    touched.push(key);
  }
  // 版本快照目录属于内部派生结构：文件全部删除后清理空目录，避免残留空的 .vds/versions/<artifact>
  try {
    const versionDirAbs = path.join(
      workspace,
      '.vds',
      'versions',
      safeArtifactName(artifact)
    );
    if (fs.existsSync(versionDirAbs) && fs.readdirSync(versionDirAbs).length === 0) {
      fs.rmdirSync(versionDirAbs);
    }
  } catch {
    // 空目录清理失败不影响回滚结果
  }
  return touched;
}

function removeSqliteSidecars(dbFile: string): void {
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.rmSync(`${dbFile}${suffix}`, { force: true });
    } catch {
      // ignore
    }
  }
}

function writeIndexBlobToWorkspace(
  workspace: string,
  blobsDir: string,
  target: IndexSnapshotRef
): void {
  const data = readBlob(blobsDir, target.snapshot);
  const dir = path.join(workspace, '.vds');
  fs.mkdirSync(dir, { recursive: true });
  if (target.backend === 'sqlite') {
    const dbFile = path.join(dir, 'index.db');
    removeSqliteSidecars(dbFile);
    atomicWriteFile(dbFile, data, 0o644);
    // 切换为 sqlite 时清掉降级 json，避免 backend 探测歧义
    fs.rmSync(path.join(dir, 'index.json'), { force: true });
  } else {
    const jsonFile = path.join(dir, 'index.json');
    atomicWriteFile(jsonFile, data, 0o644);
    fs.rmSync(path.join(dir, 'index.db'), { force: true });
    removeSqliteSidecars(path.join(dir, 'index.db'));
  }
}

interface JsonIndexRoot {
  versions: Record<string, unknown[]>;
  anchors: Array<{ artifact?: string } & Record<string, unknown>>;
  frozen: string[];
}

function emptyJsonIndexRoot(): JsonIndexRoot {
  return { versions: {}, anchors: [], frozen: [] };
}

function normalizeJsonIndexRoot(raw: unknown): JsonIndexRoot {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    versions:
      record.versions && typeof record.versions === 'object'
        ? { ...(record.versions as Record<string, unknown[]>) }
        : {},
    anchors: Array.isArray(record.anchors) ? [...(record.anchors as JsonIndexRoot['anchors'])] : [],
    frozen: Array.isArray(record.frozen) ? [...(record.frozen as string[])] : []
  };
}

/**
 * 打开一个索引回滚会话：一次打开快照与当前索引，按 artifact 逐次替换 rows。
 * 供协调器在单个 artifact 失败时回退该 artifact 的文件改动。
 */
export class IndexRestoreSession {
  private readonly workspace: string;
  private readonly targetIndex: IndexSnapshotRef | null;
  private readonly backend: 'sqlite' | 'json' | null;
  private readonly sqlite?: SqliteModule;
  private snapshotDb?: SqliteDatabaseSync;
  private currentDb?: SqliteDatabaseSync;
  private jsonCurrent?: JsonIndexRoot;
  private jsonTarget?: JsonIndexRoot;
  private readonly jsonFile: string;
  private readonly dbFile: string;

  private constructor(workspace: string, blobsDir: string, targetIndex: IndexSnapshotRef | null) {
    this.workspace = workspace;
    this.targetIndex = targetIndex;
    this.jsonFile = path.join(workspace, '.vds', 'index.json');
    this.dbFile = path.join(workspace, '.vds', 'index.db');
    const currentBackend = detectIndexBackend(workspace);
    if (targetIndex) {
      if (!currentBackend) {
        // 当前索引缺失（被删/尚未生成）：直接以检查点快照初始化当前索引
        writeIndexBlobToWorkspace(workspace, blobsDir, targetIndex);
      } else if (currentBackend !== targetIndex.backend) {
        // 后端类型变化（极少见）：整库落回检查点快照，保证可读且一致
        writeIndexBlobToWorkspace(workspace, blobsDir, targetIndex);
      }
    }
    this.backend = targetIndex ? targetIndex.backend : currentBackend;
    if (!this.backend) {
      return;
    }
    if (this.backend === 'sqlite') {
      this.sqlite = loadSqliteModule();
      if (targetIndex) {
        const snapshotPath = path.join(blobsDir, targetIndex.snapshot.slice(0, 2), targetIndex.snapshot);
        this.snapshotDb = new this.sqlite.DatabaseSync(snapshotPath, { readOnly: true, timeout: 5000 });
      }
      this.currentDb = new this.sqlite.DatabaseSync(this.dbFile, { timeout: 5000 });
      this.currentDb.exec(INDEX_SCHEMA);
      try {
        this.currentDb.exec('PRAGMA journal_mode = WAL;');
      } catch {
        // 某些只读场景无法切 WAL；保持默认 journal
      }
    } else {
      this.jsonCurrent = normalizeJsonIndexRoot(readJsonFile<unknown>(this.jsonFile));
      this.jsonTarget = targetIndex
        ? normalizeJsonIndexRoot(
            JSON.parse(readBlob(blobsDir, targetIndex.snapshot).toString('utf8'))
          )
        : emptyJsonIndexRoot();
    }
  }

  static open(
    workspace: string,
    blobsDir: string,
    targetIndex: IndexSnapshotRef | null
  ): IndexRestoreSession {
    return new IndexRestoreSession(workspace, blobsDir, targetIndex);
  }

  get backendKind(): 'sqlite' | 'json' | null {
    return this.backend;
  }

  /** 仅对指定 artifact 替换 versions/anchors 行（frozen 标记一并清除）。 */
  replaceArtifact(artifact: string): void {
    if (!this.backend) return;
    if (this.backend === 'sqlite') {
      const db = this.currentDb;
      const sqlite = this.sqlite;
      if (!db || !sqlite) throw new Error('sqlite 索引会话未打开');
      let versionRows: Array<{ version: number; data: string }> = [];
      let anchorRows: Array<Record<string, unknown>> = [];
      if (this.snapshotDb) {
        versionRows = this.snapshotDb
          .prepare('SELECT version, data FROM versions WHERE artifact = ? ORDER BY version')
          .all(artifact) as Array<{ version: number; data: string }>;
        anchorRows = this.snapshotDb
          .prepare(
            'SELECT entity_id, entity_type, artifact, block_id, semspec_version, schema_version, stale FROM anchors WHERE artifact = ?'
          )
          .all(artifact) as Array<Record<string, unknown>>;
      }
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM versions WHERE artifact = ?').run(artifact);
        const insertVersion = db.prepare(
          'INSERT OR REPLACE INTO versions (artifact, version, data) VALUES (?, ?, ?)'
        );
        for (const row of versionRows) insertVersion.run(artifact, row.version, row.data);
        db.prepare('DELETE FROM anchors WHERE artifact = ?').run(artifact);
        const insertAnchor = db.prepare(
          'INSERT OR REPLACE INTO anchors (entity_id, entity_type, artifact, block_id, semspec_version, schema_version, stale) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        for (const row of anchorRows) {
          insertAnchor.run(
            row.entity_id,
            row.entity_type,
            row.artifact,
            row.block_id,
            row.semspec_version ?? null,
            row.schema_version ?? null,
            row.stale ?? 0
          );
        }
        db.prepare('DELETE FROM frozen WHERE artifact = ?').run(artifact);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw error;
      }
      return;
    }
    const current = this.jsonCurrent ?? emptyJsonIndexRoot();
    const target = this.jsonTarget ?? emptyJsonIndexRoot();
    const nextVersions = { ...current.versions };
    const targetVersions = target.versions[artifact];
    if (Array.isArray(targetVersions) && targetVersions.length > 0) {
      nextVersions[artifact] = targetVersions;
    } else {
      delete nextVersions[artifact];
    }
    const targetAnchors = target.anchors.filter(anchor => anchor.artifact === artifact);
    const nextAnchors = [
      ...current.anchors.filter(anchor => anchor.artifact !== artifact),
      ...targetAnchors
    ];
    const nextFrozen = current.frozen.filter(item => item !== artifact);
    const nextRoot: JsonIndexRoot = {
      versions: nextVersions,
      anchors: nextAnchors,
      frozen: nextFrozen
    };
    writeJsonFile(this.jsonFile, nextRoot, 0o600);
    this.jsonCurrent = nextRoot;
  }

  close(): void {
    try {
      this.currentDb?.close();
    } catch {
      // ignore
    }
    try {
      this.snapshotDb?.close();
    } catch {
      // ignore
    }
    this.currentDb = undefined;
    this.snapshotDb = undefined;
  }
}
