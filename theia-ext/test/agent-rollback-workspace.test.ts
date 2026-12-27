/**
 * 工作区检查点、CAS、冲突/恢复与 `.vds` 选择性状态回滚测试。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  captureWorkspaceState,
  captureWorkspaceStateReadOnly,
  computeAgentChangedPaths,
  fileStateOnDisk,
  putBlob,
  restoreWorkspaceFile,
  snapshotIndexState,
  WorkspaceHashCache,
  type FileState
} from '../src/node/agent/rollback/workspace-checkpoint.js';
import { IndexRestoreSession, restoreVdsFilesForArtifact } from '../src/node/agent/rollback/vds-state.js';
import {
  acquireWorkspaceLock,
  blobsDir,
  cleanupSessionRollback,
  ensureRollbackDirs
} from '../src/node/agent/rollback/rollback-store.js';
import { RevertError } from '../src/node/agent/rollback/revert-error.js';

type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): unknown };
  close(): void;
};

function openSqlite(file: string): SqliteDatabase {
  const mod = (process as unknown as { getBuiltinModule: (id: string) => any }).getBuiltinModule('node:sqlite');
  return new mod.DatabaseSync(file) as SqliteDatabase;
}

function makeWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'df-rollback-ws-'));
}

function write(workspace: string, rel: string, content: string): void {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

test('captureWorkspaceState：CAS 去重、受管目录与 .vds 状态采集、agentChangedPaths 推导', async () => {
  const workspace = makeWorkspace();
  try {
    write(workspace, 'docs/dom/dom_数仓设计.md', '# doc v1\n');
    write(workspace, 'sql/hive/a.sql', '-- sql v1\n');
    write(workspace, 'ddl/hive/a.sql', 'CREATE TABLE a (id INT);\n');
    write(workspace, 'docs/dup1.txt', 'same-content');
    write(workspace, 'docs/dup2.txt', 'same-content');
    // 符号链接不进入检查点
    try {
      fs.symlinkSync(path.join(workspace, 'docs/dup1.txt'), path.join(workspace, 'docs/link.txt'));
    } catch {
      // Windows 权限不足时忽略
    }
    write(workspace, '.vds/versions/sql__hive__a.sql/v1.json', JSON.stringify({ version: 1, text: '-- sql v1\n' }));
    // `.vds/design-docs` 已废弃：磁盘残留的旧 JSON 不再纳入检查点
    write(workspace, '.vds/design-docs/dom.json', JSON.stringify({ schemaVersion: 1 }));
    write(workspace, '.vds/index.json', JSON.stringify({ versions: {}, anchors: [], frozen: [] }));
    write(workspace, '.vds/rollback/ignore.txt', 'not captured');

    ensureRollbackDirs(workspace);
    const blobs = blobsDir(workspace);
    const cache = new WorkspaceHashCache();
    const pre = await captureWorkspaceState(workspace, blobs, { cache });

    assert.ok(pre.files['docs/dom/dom_数仓设计.md']);
    assert.ok(pre.files['sql/hive/a.sql']);
    assert.ok(pre.files['ddl/hive/a.sql']);
    assert.equal(pre.files['docs/link.txt'], undefined, '符号链接不得进入检查点');
    assert.equal(pre.files['.vds/rollback/ignore.txt'], undefined, '回滚内部目录不得进入检查点');
    assert.ok(pre.vds.files['.vds/versions/sql__hive__a.sql/v1.json']);
    assert.equal(pre.vds.files['.vds/design-docs/dom.json'], undefined, '.vds/design-docs 不再纳入检查点');
    assert.equal(pre.vds.index?.backend, 'json');
    assert.ok(pre.vds.index?.snapshot);

    // CAS 去重：相同内容只存一份 blob
    const dupState = pre.files['docs/dup1.txt'];
    const dupState2 = pre.files['docs/dup2.txt'];
    assert.equal(dupState.sha256, dupState2.sha256);
    assert.equal(fs.existsSync(path.join(blobs, dupState.sha256.slice(0, 2), dupState.sha256)), true);

    // 仅改动旧 `.vds/design-docs/*.json` 不再映射为设计文档变更
    write(workspace, '.vds/design-docs/dom.json', JSON.stringify({ schemaVersion: 1, changed: true }));
    const onlyLegacyModel = captureWorkspaceStateReadOnly(workspace, { cache });
    assert.deepEqual(
      computeAgentChangedPaths(pre.files, onlyLegacyModel.files, pre.vds.files, onlyLegacyModel.vdsFiles),
      [],
      '旧 design-docs 模型变化不得再映射为设计文档变更'
    );

    // 修改：docs 文档、新增 sql、新增版本快照
    write(workspace, 'docs/dom/dom_数仓设计.md', '# doc v2\n');
    write(workspace, 'sql/hive/new.sql', '-- new sql\n');
    write(workspace, '.vds/versions/sql__hive__a.sql/v2.json', JSON.stringify({ version: 2, text: '-- sql v2\n' }));
    const post = captureWorkspaceStateReadOnly(workspace, { cache });
    const changed = computeAgentChangedPaths(pre.files, post.files, pre.vds.files, post.vdsFiles);
    assert.ok(changed.includes('docs/dom/dom_数仓设计.md'), '设计文档按普通产物文件跟踪');
    assert.ok(changed.includes('sql/hive/new.sql'));
    assert.ok(changed.includes('sql/hive/a.sql'), '版本快照变化应反推所属 artifact');
    assert.equal(changed.includes('ddl/hive/a.sql'), false, '未变化文件不得纳入');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restoreWorkspaceFile：覆盖恢复/删除/重建并保留权限；符号链接路径拒绝', () => {
  const workspace = makeWorkspace();
  try {
    ensureRollbackDirs(workspace);
    const blobs = blobsDir(workspace);
    write(workspace, 'docs/a.md', 'v1');
    const state = captureWorkspaceStateReadOnly(workspace).files['docs/a.md'];
    const blobSha = putBlob(blobs, Buffer.from('v1', 'utf8'));
    assert.equal(blobSha, state.sha256);

    write(workspace, 'docs/a.md', 'v2-longer');
    const restored = restoreWorkspaceFile(workspace, blobs, 'docs/a.md', state);
    assert.equal(restored.action, 'restored');
    assert.equal(fs.readFileSync(path.join(workspace, 'docs/a.md'), 'utf8'), 'v1');

    write(workspace, 'sql/new.sql', 'created');
    const deleted = restoreWorkspaceFile(workspace, blobs, 'sql/new.sql', null);
    assert.equal(deleted.action, 'deleted');
    assert.equal(fs.existsSync(path.join(workspace, 'sql/new.sql')), false);

    const recreated = restoreWorkspaceFile(workspace, blobs, 'sql/back.sql', { ...state, mode: 0o640 });
    assert.equal(recreated.action, 'recreated');
    assert.equal(fs.readFileSync(path.join(workspace, 'sql/back.sql'), 'utf8'), 'v1');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(workspace, 'sql/back.sql')).mode & 0o777, 0o640);
    }

    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(workspace, 'docs/a.md'), path.join(workspace, 'docs/link.md'));
      assert.equal(fileStateOnDisk(workspace, 'docs/link.md').kind, 'unsafe');
      assert.throws(() => restoreWorkspaceFile(workspace, blobs, 'docs/link.md', state));
    }
    assert.equal(fileStateOnDisk(workspace, 'docs/missing.md').kind, 'missing');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('JSON 索引选择性回滚：仅替换受影响 artifact 的 versions/anchors/frozen', async () => {
  const workspace = makeWorkspace();
  try {
    ensureRollbackDirs(workspace);
    const blobs = blobsDir(workspace);
    const initial = {
      versions: {
        'sql/hive/a.sql': [{ artifact: 'sql/hive/a.sql', version: 1, data: 'A-v1' }],
        'sql/hive/b.sql': [{ artifact: 'sql/hive/b.sql', version: 1, data: 'B-v1' }]
      },
      anchors: [
        { entityId: 'e-a', artifact: 'sql/hive/a.sql', blockId: 'a#1' },
        { entityId: 'e-b', artifact: 'sql/hive/b.sql', blockId: 'b#1' }
      ],
      frozen: []
    };
    write(workspace, '.vds/index.json', JSON.stringify(initial));
    const targetIndex = await snapshotIndexState(workspace, blobs);
    assert.equal(targetIndex?.backend, 'json');

    const current = {
      versions: {
        'sql/hive/a.sql': [
          { artifact: 'sql/hive/a.sql', version: 1, data: 'A-v1' },
          { artifact: 'sql/hive/a.sql', version: 2, data: 'A-v2' }
        ],
        'sql/hive/b.sql': [
          { artifact: 'sql/hive/b.sql', version: 1, data: 'B-v1' },
          { artifact: 'sql/hive/b.sql', version: 2, data: 'B-v2' }
        ],
        'sql/hive/new.sql': [{ artifact: 'sql/hive/new.sql', version: 1, data: 'N-v1' }]
      },
      anchors: [
        { entityId: 'e-a', artifact: 'sql/hive/a.sql', blockId: 'a#2' },
        { entityId: 'e-b2', artifact: 'sql/hive/b.sql', blockId: 'b#2' }
      ],
      frozen: ['sql/hive/a.sql', 'sql/hive/b.sql']
    };
    write(workspace, '.vds/index.json', JSON.stringify(current));

    const session = IndexRestoreSession.open(workspace, blobs, targetIndex);
    try {
      session.replaceArtifact('sql/hive/a.sql');
      session.replaceArtifact('sql/hive/new.sql');
    } finally {
      session.close();
    }
    const after = JSON.parse(fs.readFileSync(path.join(workspace, '.vds/index.json'), 'utf8'));
    assert.deepEqual(after.versions['sql/hive/a.sql'], initial.versions['sql/hive/a.sql']);
    assert.equal(after.versions['sql/hive/new.sql'], undefined, '检查点中不存在的 artifact 行应删除');
    assert.deepEqual(after.versions['sql/hive/b.sql'], current.versions['sql/hive/b.sql'], '未受影响 artifact 保持当前索引');
    assert.deepEqual(
      after.anchors.filter((a: any) => a.artifact === 'sql/hive/a.sql'),
      initial.anchors.filter((a: any) => a.artifact === 'sql/hive/a.sql')
    );
    assert.deepEqual(
      after.anchors.filter((a: any) => a.artifact === 'sql/hive/b.sql'),
      current.anchors.filter((a: any) => a.artifact === 'sql/hive/b.sql')
    );
    assert.equal(after.frozen.includes('sql/hive/a.sql'), false);
    assert.equal(after.frozen.includes('sql/hive/b.sql'), true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('SQLite 索引选择性回滚：仅替换受影响 artifact rows，未受影响 artifact 不变', async () => {
  const workspace = makeWorkspace();
  try {
    ensureRollbackDirs(workspace);
    const blobs = blobsDir(workspace);
    const dbFile = path.join(workspace, '.vds/index.db');
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = openSqlite(dbFile);
    db.exec(`
      CREATE TABLE versions (artifact TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (artifact, version));
      CREATE TABLE anchors (entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, artifact TEXT NOT NULL, block_id TEXT NOT NULL, semspec_version INTEGER, schema_version TEXT, stale INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (entity_id, artifact, block_id));
      CREATE TABLE frozen (artifact TEXT PRIMARY KEY);
    `);
    const insertVersion = db.prepare('INSERT INTO versions (artifact, version, data) VALUES (?, ?, ?)');
    const insertAnchor = db.prepare(
      'INSERT INTO anchors (entity_id, entity_type, artifact, block_id, semspec_version, schema_version, stale) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    insertVersion.run('sql/hive/a.sql', 1, JSON.stringify({ artifact: 'sql/hive/a.sql', version: 1, text: 'A1' }));
    insertVersion.run('sql/hive/b.sql', 1, JSON.stringify({ artifact: 'sql/hive/b.sql', version: 1, text: 'B1' }));
    insertAnchor.run('e-a', 'segment', 'sql/hive/a.sql', 'a#1', null, null, 0);
    insertAnchor.run('e-b', 'segment', 'sql/hive/b.sql', 'b#1', null, null, 0);
    db.close();

    const targetIndex = await snapshotIndexState(workspace, blobs);
    assert.equal(targetIndex?.backend, 'sqlite');

    // 当前索引推进到 v2 并新增 new.sql
    const db2 = openSqlite(dbFile);
    db2.prepare('INSERT INTO versions (artifact, version, data) VALUES (?, ?, ?)').run(
      'sql/hive/a.sql',
      2,
      JSON.stringify({ artifact: 'sql/hive/a.sql', version: 2, text: 'A2' })
    );
    db2.prepare('INSERT INTO versions (artifact, version, data) VALUES (?, ?, ?)').run(
      'sql/hive/b.sql',
      2,
      JSON.stringify({ artifact: 'sql/hive/b.sql', version: 2, text: 'B2' })
    );
    db2.prepare('INSERT INTO versions (artifact, version, data) VALUES (?, ?, ?)').run(
      'sql/hive/new.sql',
      1,
      JSON.stringify({ artifact: 'sql/hive/new.sql', version: 1, text: 'N1' })
    );
    db2.prepare('DELETE FROM anchors WHERE artifact = ?').run('sql/hive/a.sql');
    db2.prepare(
      'INSERT INTO anchors (entity_id, entity_type, artifact, block_id, semspec_version, schema_version, stale) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('e-a2', 'segment', 'sql/hive/a.sql', 'a#2', null, null, 0);
    db2.prepare('INSERT INTO frozen (artifact) VALUES (?)').run('sql/hive/a.sql');
    db2.prepare('INSERT INTO frozen (artifact) VALUES (?)').run('sql/hive/b.sql');
    db2.close();

    const session = IndexRestoreSession.open(workspace, blobs, targetIndex);
    try {
      session.replaceArtifact('sql/hive/a.sql');
      session.replaceArtifact('sql/hive/new.sql');
    } finally {
      session.close();
    }

    const db3 = openSqlite(dbFile);
    try {
      const aRows = db3.prepare('SELECT version FROM versions WHERE artifact = ? ORDER BY version').all('sql/hive/a.sql') as Array<{ version: number }>;
      assert.deepEqual(aRows.map(r => r.version), [1]);
      const bRows = db3.prepare('SELECT version FROM versions WHERE artifact = ? ORDER BY version').all('sql/hive/b.sql') as Array<{ version: number }>;
      assert.deepEqual(bRows.map(r => r.version), [1, 2], '未受影响 artifact 保持当前版本链');
      const newRows = db3.prepare('SELECT version FROM versions WHERE artifact = ?').all('sql/hive/new.sql');
      assert.equal(newRows.length, 0);
      const aAnchors = db3.prepare('SELECT entity_id FROM anchors WHERE artifact = ?').all('sql/hive/a.sql') as Array<{ entity_id: string }>;
      assert.deepEqual(aAnchors.map(r => r.entity_id), ['e-a']);
      const bAnchors = db3.prepare('SELECT entity_id FROM anchors WHERE artifact = ?').all('sql/hive/b.sql') as Array<{ entity_id: string }>;
      assert.deepEqual(bAnchors.map(r => r.entity_id), ['e-b']);
      const frozen = db3.prepare('SELECT artifact FROM frozen').all() as Array<{ artifact: string }>;
      assert.deepEqual(frozen.map(r => r.artifact), ['sql/hive/b.sql']);
    } finally {
      db3.close();
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('restoreVdsFilesForArtifact：恢复版本快照、删除区间新增文件，并容忍旧 manifest 的 .vds/design-docs 键', async () => {
  const workspace = makeWorkspace();
  try {
    ensureRollbackDirs(workspace);
    const blobs = blobsDir(workspace);
    write(workspace, 'docs/dom/dom_数仓设计.md', '# 设计 v1\n');
    write(workspace, '.vds/versions/sql__hive__a.sql/v1.json', '{"version":1,"text":"A1"}');
    write(workspace, '.vds/versions/sql__hive__b.sql/v1.json', '{"version":1,"text":"B1"}');
    write(workspace, '.vds/versions/docs__dom__dom_数仓设计.md/v1.json', '{"version":1,"text":"design-v1"}');
    const pre = await captureWorkspaceState(workspace, blobs);
    const targetVdsFiles = pre.vds.files;
    const designDocState = pre.files['docs/dom/dom_数仓设计.md'];
    assert.ok(designDocState);

    write(workspace, 'docs/dom/dom_数仓设计.md', '# 设计 v2\n');
    write(workspace, '.vds/versions/sql__hive__a.sql/v2.json', '{"version":2,"text":"A2"}');
    write(workspace, '.vds/versions/sql__hive__b.sql/v2.json', '{"version":2,"text":"B2"}');
    write(workspace, '.vds/versions/docs__dom__dom_数仓设计.md/v2.json', '{"version":2,"text":"design-v2"}');

    const touched = restoreVdsFilesForArtifact({
      workspace,
      blobsDir: blobs,
      artifact: 'sql/hive/a.sql',
      targetVdsFiles
    });
    assert.ok(touched.includes('.vds/versions/sql__hive__a.sql/v2.json'));
    assert.equal(fs.existsSync(path.join(workspace, '.vds/versions/sql__hive__a.sql/v2.json')), false);
    assert.equal(fs.existsSync(path.join(workspace, '.vds/versions/sql__hive__a.sql/v1.json')), true);
    assert.equal(fs.existsSync(path.join(workspace, '.vds/versions/sql__hive__b.sql/v2.json')), true, '其它 artifact 的版本快照不动');

    // 旧 manifest 声明了已废弃的 `.vds/design-docs/*` 键：当前工作区无该目录时容忍跳过、不报错、不重建旧 JSON
    const legacyTargetVdsFiles: Record<string, FileState> = {
      ...targetVdsFiles,
      '.vds/design-docs/dom.json': { sha256: '1'.repeat(64), size: 21, mode: 0o644 },
      '.vds/design-docs/dom.issues.json': { sha256: '2'.repeat(64), size: 11, mode: 0o644 }
    };
    const designTouched = restoreVdsFilesForArtifact({
      workspace,
      blobsDir: blobs,
      artifact: 'docs/dom/dom_数仓设计.md',
      targetVdsFiles: legacyTargetVdsFiles
    });
    assert.deepEqual(designTouched, ['.vds/versions/docs__dom__dom_数仓设计.md/v2.json']);
    assert.equal(fs.existsSync(path.join(workspace, '.vds/design-docs/dom.json')), false, '不得重建旧设计文档模型 JSON');
    assert.equal(fs.existsSync(path.join(workspace, '.vds/design-docs/dom.issues.json')), false);
    assert.equal(fs.existsSync(path.join(workspace, '.vds/versions/docs__dom__dom_数仓设计.md/v2.json')), false);
    assert.equal(fs.existsSync(path.join(workspace, '.vds/versions/docs__dom__dom_数仓设计.md/v1.json')), true);

    // 设计文档本体按普通产物恢复（Markdown 单一事实源）
    const restored = restoreWorkspaceFile(workspace, blobs, 'docs/dom/dom_数仓设计.md', designDocState);
    assert.equal(restored.action, 'restored');
    assert.equal(fs.readFileSync(path.join(workspace, 'docs/dom/dom_数仓设计.md'), 'utf8'), '# 设计 v1\n');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('cleanupSessionRollback：工作区目录已被删除时静默忽略', () => {
  const workspace = makeWorkspace();
  fs.rmSync(workspace, { recursive: true, force: true });
  assert.doesNotThrow(() => cleanupSessionRollback(workspace, 'ses-missing-workspace'));
});

test('工作区回滚锁：独占获取、释放后可重入、过期锁可接管', () => {
  const workspace = makeWorkspace();
  try {
    ensureRollbackDirs(workspace);
    const lock = acquireWorkspaceLock(workspace, 'op-1');
    assert.throws(
      () => acquireWorkspaceLock(workspace, 'op-2'),
      (error: unknown) => error instanceof RevertError && error.code === 'E_ROLLBACK_LOCKED'
    );
    lock.release();
    const lock2 = acquireWorkspaceLock(workspace, 'op-3');
    lock2.release();

    // 过期锁（mtime 早于 TTL）可被接管
    const lockFile = path.join(workspace, '.vds/rollback/lock');
    fs.writeFileSync(lockFile, JSON.stringify({ opId: 'stale', pid: 1, createdAt: 1 }));
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(lockFile, old, old);
    const lock3 = acquireWorkspaceLock(workspace, 'op-4');
    lock3.release();
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
