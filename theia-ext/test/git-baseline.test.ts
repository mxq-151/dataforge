/**
 * 一致性审查基线接口测试：基线快照生成/读取/推进、双树变更采集（含未跟踪文件）、删除/改名、指纹校验与路由接线。
 * 多项目共享仓库下基线按项目隔离（refs/dataforge/baseline/<projectCode>）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGitService } from '../src/node/git/git-service.js';
import { createGitRouter, type GitRouter } from '../src/node/git/git-routes.js';
import { projectBaselineRef } from '../src/common/git-types.js';

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
delete process.env.DATAFORGE_GIT_BIN;

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-git-baseline-'));
  const allowedRoot = path.join(base, 'dataforge');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const service = createGitService({ allowedRoot, allowLocalRepo: true });
  const projectRoot = path.join(allowedRoot, 'local', 'warehouse', 'olist_demo');
  const cleanup = (): void => fs.rmSync(base, { recursive: true, force: true });
  return { base, allowedRoot, service, projectRoot, cleanup };
}

/** 在共享仓库根初始化（仓库根 = 项目目录的父目录），项目文件写入项目目录内 */
function initRepo(projectRoot: string, withCommit = true): void {
  const repoRoot = path.dirname(projectRoot);
  fs.mkdirSync(projectRoot, { recursive: true });
  gitSync(repoRoot, ['init', '-q', '-b', 'main']);
  if (!withCommit) return;
  writeFile(projectRoot, 'docs/olist/olist_数仓设计.md', '# olist 数仓设计\n\n| 指标 | 口径 |\n| --- | --- |\n| olist_gmv | 有效订单金额 |\n');
  writeFile(projectRoot, 'sql/postgresql/olist_dwd/dwd_olist_order_d.sql', 'SELECT 1 AS gmv;\n');
  gitSync(repoRoot, ['add', '-A']);
  gitSync(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
}

test('基线未建立时：getBaseline exists=false，baselineChanges 回退 HEAD', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    initRepo(projectRoot);
    const before = await service.getBaseline({ projectRoot });
    assert.equal(before.ok, true);
    assert.equal(before.exists, false);
    assert.equal(before.ref, projectBaselineRef('olist_demo'));

    const clean = await service.baselineChanges({ projectRoot });
    assert.equal(clean.ok, true);
    assert.equal(clean.baselineSource, 'head');
    assert.equal(clean.files.length, 0);

    writeFile(projectRoot, 'sql/postgresql/olist_dwd/dwd_olist_order_d.sql', 'SELECT 2 AS gmv;\n');
    const changed = await service.baselineChanges({ projectRoot });
    assert.equal(changed.ok, true);
    assert.equal(changed.files.length, 1);
    assert.equal(changed.files[0]!.status, 'M');
    assert.equal(changed.files[0]!.path, 'sql/postgresql/olist_dwd/dwd_olist_order_d.sql');
    assert.match(changed.files[0]!.diff ?? '', /SELECT 2 AS gmv/);
    assert.match(changed.diffFingerprint ?? '', /^[0-9a-f]{64}$/);
  } finally {
    cleanup();
  }
});

test('基线建立后：快照含未跟踪文件，修改该文件应识别为 M（不得误报 D）', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    const repoRoot = path.dirname(projectRoot);
    initRepo(projectRoot);
    const headBefore = gitSync(repoRoot, ['rev-parse', 'HEAD']);
    // 未跟踪的新文件
    writeFile(projectRoot, 'docs/olist/olist_数仓设计.md', '# olist 数仓设计 v2\n');
    writeFile(projectRoot, 'sql/postgresql/olist_dws/dws_olist_sales_m.sql', '-- @metric: olist_gmv\nSELECT 1 AS gmv;\n');

    const advanced = await service.advanceBaseline({ projectRoot });
    assert.equal(advanced.ok, true, advanced.error);
    assert.ok(advanced.commit);
    assert.ok(advanced.tree);
    assert.equal(advanced.ref, projectBaselineRef('olist_demo'));
    assert.equal(gitSync(repoRoot, ['rev-parse', 'HEAD']), headBefore, '推进基线不得改动用户分支 HEAD');

    const baseline = await service.getBaseline({ projectRoot });
    assert.equal(baseline.exists, true);
    assert.equal(baseline.commit, advanced.commit);

    const afterAdvance = await service.baselineChanges({ projectRoot });
    assert.equal(afterAdvance.ok, true);
    assert.equal(afterAdvance.baselineSource, 'baseline');
    assert.equal(afterAdvance.files.length, 0);

    // 修改基线时仍是未跟踪状态的文件：双树比较必须识别为 M 并产出 diff
    writeFile(projectRoot, 'sql/postgresql/olist_dws/dws_olist_sales_m.sql', '-- @metric: olist_gmv\nSELECT 2 AS gmv;\n');
    const changed = await service.baselineChanges({ projectRoot });
    assert.equal(changed.ok, true);
    const target = changed.files.find(file => file.path === 'sql/postgresql/olist_dws/dws_olist_sales_m.sql');
    assert.ok(target, JSON.stringify(changed.files.map(f => [f.path, f.status])));
    assert.equal(target.status, 'M');
    assert.match(target.diff ?? '', /SELECT 2 AS gmv/);
    // 用户真实 index/worktree 未被基线快照污染：该文件在 git status 中仍为未跟踪
    const porcelain = gitSync(repoRoot, ['status', '--porcelain', '-uall']);
    assert.match(porcelain, /\?\? olist_demo\/sql\/postgresql\/olist_dws\/dws_olist_sales_m\.sql/);

    const noDiffs = await service.baselineChanges({ projectRoot, includeDiffs: false });
    assert.equal(noDiffs.ok, true);
    assert.equal(noDiffs.files[0]!.diff, undefined);
    assert.equal(noDiffs.diffFingerprint, changed.diffFingerprint, '指纹不应受 includeDiffs 影响');
  } finally {
    cleanup();
  }
});

test('基线变更采集：删除返回 D 与旧内容 diff；改名返回 R 与 origPath', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    initRepo(projectRoot);
    const advanced = await service.advanceBaseline({ projectRoot });
    assert.equal(advanced.ok, true, advanced.error);

    fs.rmSync(path.join(projectRoot, 'sql/postgresql/olist_dwd/dwd_olist_order_d.sql'));
    const renamed = path.join(projectRoot, 'docs/olist/olist_数仓设计_renamed.md');
    fs.renameSync(path.join(projectRoot, 'docs/olist/olist_数仓设计.md'), renamed);

    const changes = await service.baselineChanges({ projectRoot });
    assert.equal(changes.ok, true);
    const deleted = changes.files.find(file => file.path === 'sql/postgresql/olist_dwd/dwd_olist_order_d.sql');
    assert.ok(deleted);
    assert.equal(deleted.status, 'D');
    assert.match(deleted.diff ?? '', /SELECT 1 AS gmv/);
    const renamedFile = changes.files.find(file => file.path === 'docs/olist/olist_数仓设计_renamed.md');
    assert.ok(renamedFile, JSON.stringify(changes.files));
    assert.equal(renamedFile.status, 'R');
    assert.equal(renamedFile.origPath, 'docs/olist/olist_数仓设计.md');
  } finally {
    cleanup();
  }
});

test('advanceBaseline 校验 expectedFingerprint：不一致拒绝，一致后变更清空', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    initRepo(projectRoot);
    assert.equal((await service.advanceBaseline({ projectRoot })).ok, true);
    writeFile(projectRoot, 'docs/olist/olist_数仓设计.md', '# 变更\n');
    const changes = await service.baselineChanges({ projectRoot });
    assert.ok(changes.diffFingerprint);

    const rejected = await service.advanceBaseline({ projectRoot, expectedFingerprint: 'deadbeef' });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error ?? '', /指纹不一致/);

    const accepted = await service.advanceBaseline({ projectRoot, expectedFingerprint: changes.diffFingerprint });
    assert.equal(accepted.ok, true, accepted.error);
    const after = await service.baselineChanges({ projectRoot });
    assert.equal(after.files.length, 0);
    assert.notEqual(after.diffFingerprint, changes.diffFingerprint);
  } finally {
    cleanup();
  }
});

test('无任何提交的仓库：baselineChanges 相对空树全量列出 A（baselineSource=none）', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    initRepo(projectRoot, false);
    writeFile(projectRoot, 'docs/olist/olist_数仓设计.md', '# 初始化\n');
    const changes = await service.baselineChanges({ projectRoot });
    assert.equal(changes.ok, true);
    assert.equal(changes.baselineSource, 'none');
    assert.equal(changes.files.length, 1);
    assert.equal(changes.files[0]!.status, 'A');
    assert.equal(changes.files[0]!.path, 'docs/olist/olist_数仓设计.md');
    assert.match(changes.files[0]!.diff ?? '', /初始化/);

    const advanced = await service.advanceBaseline({ projectRoot });
    assert.equal(advanced.ok, true, advanced.error);
    const after = await service.baselineChanges({ projectRoot });
    assert.equal(after.baselineSource, 'baseline');
    assert.equal(after.files.length, 0);
  } finally {
    cleanup();
  }
});

test('多项目共享仓库：基线按项目隔离，推进 A 不影响 B 的基线状态与变更采集', async () => {
  const { allowedRoot, service, cleanup } = setup();
  try {
    const rootA = path.join(allowedRoot, 'local', 'warehouse', 'proj_a');
    const rootB = path.join(allowedRoot, 'local', 'warehouse', 'proj_b');
    const repoRoot = path.dirname(rootA);
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    gitSync(repoRoot, ['init', '-q', '-b', 'main']);
    writeFile(rootA, 'a.sql', 'select 1;\n');
    writeFile(rootB, 'b.sql', 'select 2;\n');
    gitSync(repoRoot, ['add', '-A']);
    gitSync(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);

    const advA = await service.advanceBaseline({ projectRoot: rootA });
    assert.equal(advA.ok, true, advA.error);
    assert.equal(advA.ref, projectBaselineRef('proj_a'));
    assert.equal((await service.getBaseline({ projectRoot: rootA })).exists, true);
    assert.equal((await service.getBaseline({ projectRoot: rootB })).exists, false);

    writeFile(rootA, 'a.sql', 'select 10;\n');
    writeFile(rootB, 'b.sql', 'select 20;\n');
    const changesA = await service.baselineChanges({ projectRoot: rootA });
    assert.equal(changesA.baselineSource, 'baseline');
    assert.deepEqual(changesA.files.map(file => file.path), ['a.sql']);
    const changesB = await service.baselineChanges({ projectRoot: rootB });
    assert.equal(changesB.baselineSource, 'head');
    assert.deepEqual(changesB.files.map(file => file.path), ['b.sql']);

    // 推进 B 的基线后 B 清空，A 的基线变更仍保留
    const advB = await service.advanceBaseline({ projectRoot: rootB });
    assert.equal(advB.ok, true, advB.error);
    assert.equal((await service.baselineChanges({ projectRoot: rootB })).files.length, 0);
    assert.deepEqual((await service.baselineChanges({ projectRoot: rootA })).files.map(file => file.path), ['a.sql']);
  } finally {
    cleanup();
  }
});

test('路由：/git/baseline* 接线与必填校验', async () => {
  const { allowedRoot, projectRoot, cleanup } = setup();
  try {
    initRepo(projectRoot);
    const router: GitRouter = createGitRouter({ allowedRoot, allowLocalRepo: true });
    const missing = await router('/git/baseline', {});
    assert.equal(missing.status, 400);
    assert.match(String((missing.body as { error?: string }).error ?? ''), /缺少 projectRoot/);
    const baseline = await router('/git/baseline', { projectRoot });
    assert.equal(baseline.status, 200);
    assert.equal((baseline.body as { ok?: boolean }).ok, true);
    const advanced = await router('/git/baseline/advance', { projectRoot });
    assert.equal(advanced.status, 200);
    assert.equal((advanced.body as { ok?: boolean }).ok, true);
    const changes = await router('/git/baseline/changes', { projectRoot });
    assert.equal(changes.status, 200);
    assert.equal((changes.body as { ok?: boolean }).ok, true);
  } finally {
    cleanup();
  }
});
