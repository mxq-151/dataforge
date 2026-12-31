/**
 * git-service 集成测试（临时目录 + 真实 git + 本地裸远端，不依赖外网）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  GITIGNORE_BASE_ENTRIES,
  INIT_COMMIT_MESSAGE,
  createGitService,
  mergeGitignoreContent,
  normalizeRepoUrlForCompare,
  parseNameStatusZ,
  parseNumstatZ,
  parsePorcelainStatusZ,
  sanitizeRelPath,
  secretFileReason,
  type GitServiceOptions
} from '../src/node/git/git-service.js';

process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
delete process.env.DATAFORGE_GIT_BIN;

// ============================== 测试辅助 ==============================

function tmpBase(prefix = 'df-git-svc-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function gitTry(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function repoRootOf(projectRoot: string): string {
  return path.dirname(projectRoot);
}

function projectDirOf(projectRoot: string): string {
  return path.basename(projectRoot);
}

/** 仅暂存并提交项目目录内的变更（模拟共享仓库下的项目提交） */
function commitProjectSync(projectRoot: string, message: string): string {
  const repoRoot = repoRootOf(projectRoot);
  gitSync(repoRoot, ['add', '-A', '--', projectDirOf(projectRoot)]);
  gitSync(repoRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', message]);
  return gitSync(repoRoot, ['rev-parse', 'HEAD']);
}

function initBare(base: string, name = 'remote.git'): string {
  const remote = path.join(base, name);
  fs.mkdirSync(remote, { recursive: true });
  gitSync(remote, ['init', '--bare', '-q', '-b', 'main']);
  return remote;
}

let seedSequence = 0;
function uniqueDir(base: string, prefix: string): string {
  seedSequence += 1;
  return path.join(base, `${prefix}-${seedSequence}`);
}

/** 新建独立历史的工作目录并跟踪指定分支（用于往裸远端推首个提交） */
function createRemoteWork(remote: string, branch: string, base: string): string {
  const work = uniqueDir(base, 'seed');
  fs.mkdirSync(work, { recursive: true });
  gitSync(work, ['init', '-q', '-b', branch]);
  gitSync(work, ['remote', 'add', 'origin', remote]);
  return work;
}

/** 克隆裸远端已有分支（保留历史，可继续推送） */
function cloneRemoteBranch(remote: string, branch: string, base: string): string {
  const work = uniqueDir(base, 'clone');
  gitSync(base, ['clone', '-q', '-b', branch, remote, work]);
  return work;
}

function commitAndPush(work: string, files: Record<string, string | Buffer>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    writeFile(work, rel, content);
  }
  gitSync(work, ['add', '-A']);
  gitSync(work, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', message]);
  gitSync(work, ['push', '-q', '-u', 'origin', 'HEAD']);
  return gitSync(work, ['rev-parse', 'HEAD']);
}

function lsRemoteHeads(remote: string): string[] {
  const out = gitSync(os.tmpdir(), ['ls-remote', '--heads', remote]);
  return out
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/)[1])
    .filter((ref): ref is string => !!ref && ref.startsWith('refs/heads/'))
    .map(ref => ref.slice('refs/heads/'.length))
    .sort();
}

function localBranch(root: string): string {
  return gitSync(root, ['symbolic-ref', '--short', 'HEAD']);
}

function setup(extra: Partial<GitServiceOptions> = {}) {
  const base = tmpBase();
  const allowedRoot = path.join(base, 'dataforge');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const service = createGitService({ allowedRoot, allowLocalRepo: true, ...extra });
  const projectRoot = (code: string, container = 'warehouse'): string =>
    path.join(allowedRoot, 'local', container, code);
  const cleanup = (): void => fs.rmSync(base, { recursive: true, force: true });
  return { base, allowedRoot, service, projectRoot, cleanup };
}

// ============================== 纯函数 ==============================

test('mergeGitignoreContent：缺失补齐、不覆盖已有内容、按行去重', () => {
  const fresh = mergeGitignoreContent(undefined);
  assert.equal(fresh, `${GITIGNORE_BASE_ENTRIES.join('\n')}\n`);

  const custom = '# 自定义\n*.log\nfoo/\n';
  const merged = mergeGitignoreContent(custom);
  assert.ok(merged.startsWith('# 自定义\n*.log\nfoo/\n'));
  assert.equal(merged.split('\n').filter(line => line === '*.log').length, 1);
  assert.equal(merged.split('\n').filter(line => line === 'foo/').length, 1);
  for (const entry of GITIGNORE_BASE_ENTRIES) {
    assert.ok(merged.split('\n').includes(entry), `缺少 ${entry}`);
  }
  // 无结尾换行的旧文件也能正确追加
  const noNewline = mergeGitignoreContent('# keep');
  assert.ok(noNewline.startsWith('# keep\n.vds/\n'));
  // 已包含全部条目时原样返回
  const complete = `${GITIGNORE_BASE_ENTRIES.join('\r\n')}\r\n`;
  assert.equal(mergeGitignoreContent(complete), complete);
});

test('secretFileReason：密钥/环境文件拦截，白名单放行', () => {
  for (const name of ['id_rsa', 'id_rsa.pub', 'ID_ED25519', 'id_ecdsa', 'server.pem', 'CERT.KEY', 'a.p12', 'a.pfx', '.env', '.env.local', '.ENV.production']) {
    assert.ok(secretFileReason(name), `应拦截 ${name}`);
  }
  for (const name of ['.env.example', '.env.sample', '.env.template', '.ENV.EXAMPLE', 'readme.md', 'environment.ts', 'key.txt']) {
    assert.equal(secretFileReason(name), undefined, `不应拦截 ${name}`);
  }
  assert.ok(secretFileReason('config/id_rsa')?.includes('id_rsa'));
});

test('normalizeRepoUrlForCompare：去尾斜杠、去 .git、忽略大小写', () => {
  assert.equal(normalizeRepoUrlForCompare(' https://Git.Example.com/Team/Repo.git/ '), 'https://git.example.com/team/repo');
  assert.equal(normalizeRepoUrlForCompare('git@host:team/repo.git'), normalizeRepoUrlForCompare('git@host:team/repo'));
  assert.equal(normalizeRepoUrlForCompare('https://a/b.git') === normalizeRepoUrlForCompare('https://a/c'), false);
});

test('sanitizeRelPath：拒绝绝对路径 / 盘符 / 穿越 / NUL，统一反斜杠', () => {
  assert.equal(sanitizeRelPath('docs\\a b\\c.txt'), 'docs/a b/c.txt');
  assert.equal(sanitizeRelPath('./docs//a.txt'), 'docs/a.txt');
  for (const bad of ['/etc/passwd', 'C:\\Windows\\x', '../a.txt', 'a/../../b', 'a/../b', '', '   ', 'a\0b']) {
    assert.throws(() => sanitizeRelPath(bad), /GitServiceError|相对路径|越出|非法|不能为空/, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

test('parsePorcelainStatusZ / parseNameStatusZ / parseNumstatZ：-z 格式解析（重命名、中文、二进制）', () => {
  const porcelain = parsePorcelainStatusZ(
    [' M sql/a.sql', '?? 中文 文件.txt', 'R  renamed/new 名.txt', 'old/name.txt', 'UU conflict.txt', ''].join('\0')
  );
  assert.equal(porcelain.changes.length, 4);
  assert.deepEqual(
    { path: porcelain.changes[0].path, status: porcelain.changes[0].status, staged: porcelain.changes[0].staged, xy: porcelain.changes[0].xy },
    { path: 'sql/a.sql', status: 'M', staged: false, xy: ' M' }
  );
  assert.deepEqual(
    { path: porcelain.changes[1].path, status: porcelain.changes[1].status, untracked: porcelain.changes[1].untracked, staged: porcelain.changes[1].staged },
    { path: '中文 文件.txt', status: '?', untracked: true, staged: false }
  );
  assert.deepEqual(
    { path: porcelain.changes[2].path, origPath: porcelain.changes[2].origPath, status: porcelain.changes[2].status, staged: porcelain.changes[2].staged },
    { path: 'renamed/new 名.txt', origPath: 'old/name.txt', status: 'R', staged: true }
  );
  assert.equal(porcelain.changes[3].status, 'U');
  assert.deepEqual(porcelain.conflicts, ['conflict.txt']);

  const nameStatus = parseNameStatusZ(['A', 'a.txt', 'R100', 'old 旧.txt', 'new 新.txt', 'M', 'm.txt', ''].join('\0'));
  assert.deepEqual(nameStatus, [
    { status: 'A', path: 'a.txt' },
    { status: 'R', path: 'new 新.txt', origPath: 'old 旧.txt' },
    { status: 'M', path: 'm.txt' }
  ]);

  const numstat = parseNumstatZ(['1\t2\ta b.txt', '-\t-\tbin.dat', '3\t4\t', 'old 旧.txt', 'new 新.txt', ''].join('\0'));
  assert.deepEqual(numstat, [
    { path: 'a b.txt', additions: 1, deletions: 2, binary: false },
    { path: 'bin.dat', additions: 0, deletions: 0, binary: true },
    { path: 'new 新.txt', origPath: 'old 旧.txt', additions: 3, deletions: 4, binary: false }
  ]);
});

// ============================== ensure ==============================

test('ensure 新项目（远端无分支）：共享仓库 main 分支 + 仅含项目 .gitignore 的初始提交；push 后远端出现 main；第二项目共用仓库与分支', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const root = projectRoot('olist');
    const repoRoot = repoRootOf(root);
    const res = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.action, 'initialized');
    assert.equal(res.status.state, 'ready');
    assert.equal(res.status.branch, 'main');
    assert.equal(res.status.upstream, undefined);
    assert.equal(res.status.ahead, 0);
    assert.equal(res.status.behind, 0);
    assert.deepEqual(res.status.changes, []);
    assert.deepEqual(res.status.conflicts, []);
    assert.equal(res.status.operation, null);
    assert.ok(res.status.lastCheckedAt);
    assert.ok(fs.existsSync(path.join(repoRoot, '.git')));
    assert.equal(fs.existsSync(path.join(root, '.git')), false, '项目目录不再是独立 git 仓库根');
    assert.equal(localBranch(repoRoot), 'main');

    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
    for (const entry of GITIGNORE_BASE_ENTRIES) {
      assert.ok(gitignore.split('\n').includes(entry), `缺少 ${entry}`);
    }
    assert.deepEqual(gitSync(repoRoot, ['ls-files']).split(/\r?\n/), ['olist/.gitignore']);
    assert.deepEqual(lsRemoteHeads(remote), []);

    const log = await service.log({ projectRoot: root });
    assert.equal(log.ok, true);
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0].subject, INIT_COMMIT_MESSAGE);
    assert.equal(log.commits[0].author, 'DataForge');
    assert.equal(log.commits[0].email, 'dataforge@local');
    assert.deepEqual(log.commits[0].parents, []);

    // 手动 push 后远端才出现 main
    const push = await service.push({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(push.ok, true, push.error);
    assert.equal(push.message, '已推送到 origin/main');
    assert.deepEqual(lsRemoteHeads(remote), ['main']);
    const afterPush = (await service.getStatus({ projectRoot: root, projectCode: 'olist', repoUrl: remote })).status;
    assert.equal(afterPush.state, 'ready');
    assert.equal(afterPush.upstream, 'origin/main');
    assert.equal(afterPush.ahead, 0);
    assert.equal(afterPush.behind, 0);

    // 第二个项目：共用同一仓库与 main 分支（不独立建分支）
    const rootB = projectRoot('sales_dw');
    const resB = await service.ensureProjectRepo({ projectRoot: rootB, projectCode: 'sales_dw', repoUrl: remote });
    assert.equal(resB.ok, true, resB.error);
    assert.equal(resB.action, 'existing');
    assert.equal(resB.status.branch, 'main');
    assert.equal(fs.realpathSync(path.join(repoRootOf(rootB), '.git')), fs.realpathSync(path.join(repoRoot, '.git')));
    assert.ok(fs.existsSync(path.join(rootB, '.gitignore')), '既有共享仓库下为新项目补齐 .gitignore');

    writeFile(rootB, 'docs/readme.md', '# sales_dw\n');
    const commitB = await service.commit({
      projectRoot: rootB,
      projectCode: 'sales_dw',
      message: '[sales_dw] add readme',
      files: ['.gitignore', 'docs/readme.md']
    });
    assert.equal(commitB.ok, true, commitB.error);
    const detailB = await service.commitDetail({ projectRoot: rootB, hash: commitB.hash as string });
    assert.deepEqual(detailB.files.map(file => file.path).sort(), ['.gitignore', 'docs/readme.md']);
    assert.equal(gitSync(repoRoot, ['rev-list', '--count', 'HEAD']), '2');

    // 项目视角历史互不串扰：A 仍只有自己的初始化提交，B 只有自己的提交
    const statusA = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    assert.deepEqual(statusA.changes, []);
    assert.equal((await service.log({ projectRoot: root })).commits.length, 1);
    const logB = await service.log({ projectRoot: rootB });
    assert.equal(logB.commits.length, 1);
    assert.equal(logB.commits[0].subject, '[sales_dw] add readme');
    assert.deepEqual(lsRemoteHeads(remote), ['main']);

    // 再次 ensure：existing（不重复初始化）
    const again = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(again.ok, true);
    assert.equal(again.action, 'existing');
    assert.equal(again.status.state, 'ready');

    // 未配置远端：初始化到 no-remote
    const rootC = projectRoot('local_only', 'warehouse_local');
    const resC = await service.ensureProjectRepo({ projectRoot: rootC, projectCode: 'local_only' });
    assert.equal(resC.ok, true, resC.error);
    assert.equal(resC.action, 'initialized');
    assert.equal(resC.status.state, 'no-remote');
    assert.ok(resC.status.messages.some(m => m.includes('未配置远端 origin')));
    assert.equal((await service.log({ projectRoot: rootC })).commits.length, 1);
  } finally {
    cleanup();
  }
});

test('ensure 远端已有共享分支：clone --single-branch --branch main 到仓库根；.gitignore 不覆盖；仅列举当前项目变更', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const seed = createRemoteWork(remote, 'main', base);
    commitAndPush(
      seed,
      {
        'olist/docs/设计.md': '# design\n',
        'olist/sql/a.sql': 'select 1;\n',
        'olist/.gitignore': '.vds/\n',
        'other/docs/other.md': 'x\n'
      },
      'seed'
    );
    const root = projectRoot('olist');
    const repoRoot = repoRootOf(root);
    fs.mkdirSync(root, { recursive: true }); // 空目录（resolveProjectWorkspace 已创建的情形）
    const res = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.action, 'cloned');
    assert.equal(res.status.state, 'ready');
    assert.equal(res.status.branch, 'main');
    assert.equal(res.status.upstream, 'origin/main');
    assert.deepEqual(res.status.changes, []);
    assert.equal(fs.readFileSync(path.join(root, 'docs', '设计.md'), 'utf8'), '# design\n');
    assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '.vds/\n');
    assert.equal(fs.readFileSync(path.join(repoRoot, 'other', 'docs', 'other.md'), 'utf8'), 'x\n');

    // 其他项目的变更不列举
    writeFile(repoRoot, 'other/docs/other.md', 'changed by other\n');
    writeFile(repoRoot, 'other/new.txt', 'new\n');
    const statusAfterOther = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    assert.deepEqual(statusAfterOther.changes, []);

    // 单分支克隆：只跟踪 main
    assert.equal(gitSync(repoRoot, ['config', '--get', 'remote.origin.fetch']), '+refs/heads/main:refs/remotes/origin/main');
    const localBranches = gitSync(repoRoot, ['branch', '--format=%(refname:short)']).split(/\r?\n/).filter(Boolean);
    assert.deepEqual(localBranches, ['main']);
    const remoteBranches = gitSync(repoRoot, ['branch', '-r', '--format=%(refname:short)']).split(/\r?\n/).filter(Boolean);
    assert.deepEqual(remoteBranches, ['origin/main']);
  } finally {
    cleanup();
  }
});

test('ensure 存量非 git 目录：只提交项目 .gitignore，既有文件不动且保持未跟踪；远端已有共享分支时提示人工同步', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const root = projectRoot('legacy');
    const repoRoot = repoRootOf(root);
    writeFile(root, 'docs/plan.md', '# my plan\n');
    writeFile(root, 'sql/q.sql', 'select 2;\n');
    writeFile(root, '.vds/index.db', 'internal');

    const res = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'legacy', repoUrl: remote });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.action, 'existing-non-git');
    assert.equal(res.status.state, 'ready');
    assert.equal(res.status.branch, 'main');
    assert.equal(fs.readFileSync(path.join(root, 'docs/plan.md'), 'utf8'), '# my plan\n');
    assert.equal(fs.readFileSync(path.join(root, 'sql/q.sql'), 'utf8'), 'select 2;\n');
    assert.equal(fs.readFileSync(path.join(root, '.vds/index.db'), 'utf8'), 'internal');
    assert.deepEqual(gitSync(repoRoot, ['ls-files']).split(/\r?\n/), ['legacy/.gitignore']);
    assert.equal(gitSync(repoRoot, ['log', '--format=%s']), INIT_COMMIT_MESSAGE);
    assert.deepEqual(lsRemoteHeads(remote), []);
    assert.deepEqual(
      res.status.changes.map(change => change.path).sort(),
      ['docs/plan.md', 'sql/q.sql']
    );
    for (const change of res.status.changes) {
      assert.equal(change.status, '?');
      assert.equal(change.untracked, true);
      assert.equal(change.staged, false);
    }
    assert.equal(fs.existsSync(path.join(root, '.vds/index.db')), true);

    // 远端已有共享分支：仍独立初始化，不拉取、不覆盖本地
    const remote2 = initBare(base, 'remote2.git');
    const seed = createRemoteWork(remote2, 'main', base);
    commitAndPush(seed, { 'other/remote-only.txt': 'remote\n' }, 'remote seed');
    const root2 = projectRoot('legacy2', 'warehouse2');
    writeFile(root2, 'local.txt', 'local\n');
    const res2 = await service.ensureProjectRepo({ projectRoot: root2, projectCode: 'legacy2', repoUrl: remote2 });
    assert.equal(res2.ok, true, res2.error);
    assert.equal(res2.action, 'existing-non-git');
    assert.ok(res2.status.messages.some(m => m.includes('远端已有共享分支 main，本地为独立初始化，请人工同步')), res2.status.messages.join(' | '));
    assert.equal(fs.existsSync(path.join(repoRootOf(root2), 'other/remote-only.txt')), false);
    assert.equal(fs.readFileSync(path.join(root2, 'local.txt'), 'utf8'), 'local\n');
    assert.deepEqual(lsRemoteHeads(remote2), ['main']);

    // 已有自定义 .gitignore：保留原内容、只补缺失条目、仅提交 .gitignore
    const root3 = projectRoot('legacy3', 'warehouse3');
    const repoRoot3 = repoRootOf(root3);
    writeFile(root3, '.gitignore', '# custom\n*.log\nfoo/\n');
    writeFile(root3, 'a.txt', 'a');
    const res3 = await service.ensureProjectRepo({ projectRoot: root3, projectCode: 'legacy3' });
    assert.equal(res3.action, 'existing-non-git');
    assert.equal(res3.status.state, 'no-remote');
    assert.equal(
      fs.readFileSync(path.join(root3, '.gitignore'), 'utf8'),
      mergeGitignoreContent('# custom\n*.log\nfoo/\n')
    );
    assert.equal(fs.readFileSync(path.join(root3, '.gitignore'), 'utf8').split('*.log').length - 1, 1);
    assert.deepEqual(gitSync(repoRoot3, ['ls-files']).split(/\r?\n/), ['legacy3/.gitignore']);
    assert.equal(fs.readFileSync(path.join(root3, 'a.txt'), 'utf8'), 'a');
  } finally {
    cleanup();
  }
});

test('ensure 回退：ls-remote 失败（远端不存在）与 SSH 私钥缺失均回退本地初始化并标 error；并发 ensure 互斥', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const missingRemote = path.join(base, 'no-such-remote.git');
    const root = projectRoot('fallback');
    const repoRoot = repoRootOf(root);
    const res = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'fallback', repoUrl: missingRemote });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.action, 'initialized');
    assert.equal(res.status.state, 'error');
    assert.ok(res.status.error && res.status.error.length > 0);
    assert.equal(gitSync(repoRoot, ['remote', 'get-url', 'origin']), missingRemote);
    assert.equal(gitSync(repoRoot, ['log', '--oneline']).split(/\r?\n/).length, 1);
    assert.ok(fs.existsSync(path.join(root, '.gitignore')));

    // SSH 地址 + 不存在的私钥：不发起网络，回退本地初始化并标 error
    const root2 = projectRoot('badkey', 'warehouse_badkey');
    const res2 = await service.ensureProjectRepo({
      projectRoot: root2,
      projectCode: 'badkey',
      repoUrl: 'git@example.invalid:team/warehouse.git',
      sshKeyPath: path.join(base, 'missing-key')
    });
    assert.equal(res2.ok, true, res2.error);
    assert.equal(res2.action, 'initialized');
    assert.equal(res2.status.state, 'error');
    assert.ok(res2.status.error?.includes('SSH 私钥文件不存在'));

    // 并发 ensure（同项目）：互斥串行，仅一个 initialized
    const remote = initBare(base, 'parallel.git');
    const root3 = projectRoot('parallel', 'warehouse_parallel');
    const [a, b] = await Promise.all([
      service.ensureProjectRepo({ projectRoot: root3, projectCode: 'parallel', repoUrl: remote }),
      service.ensureProjectRepo({ projectRoot: root3, projectCode: 'parallel', repoUrl: remote })
    ]);
    assert.equal(a.ok, true, a.error);
    assert.equal(b.ok, true, b.error);
    assert.deepEqual([a.action, b.action].sort(), ['existing', 'initialized']);
    assert.equal(gitSync(repoRootOf(root3), ['log', '--oneline']).split(/\r?\n/).length, 1);

    // 并发 ensure（同仓库不同项目）：共享仓库互斥，仅一个初始化仓库
    const remote2 = initBare(base, 'parallel2.git');
    const rootA = projectRoot('parallel_a', 'warehouse_shared');
    const rootB = projectRoot('parallel_b', 'warehouse_shared');
    const [pa, pb] = await Promise.all([
      service.ensureProjectRepo({ projectRoot: rootA, projectCode: 'parallel_a', repoUrl: remote2 }),
      service.ensureProjectRepo({ projectRoot: rootB, projectCode: 'parallel_b', repoUrl: remote2 })
    ]);
    assert.equal(pa.ok, true, pa.error);
    assert.equal(pb.ok, true, pb.error);
    assert.deepEqual([pa.action, pb.action].sort(), ['existing', 'initialized']);
    assert.equal(pa.status.branch, 'main');
    assert.equal(pb.status.branch, 'main');
    assert.equal(fs.realpathSync(path.join(repoRootOf(rootA), '.git')), fs.realpathSync(path.join(repoRootOf(rootB), '.git')));
    assert.equal(gitSync(repoRootOf(rootA), ['rev-list', '--count', 'HEAD']), '1');
  } finally {
    cleanup();
  }
});

// ============================== status ==============================

test('status：modified / untracked（中文）/ 重命名解析、ahead/behind、not-initialized', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const seed = createRemoteWork(remote, 'main', base);
    commitAndPush(
      seed,
      {
        'olist/docs/设计 文档.md': '# 设计\n',
        'olist/sql/a.sql': 'select 1;\n',
        'olist/b.txt': 'b\n',
        'olist/old/name.txt': 'rename me\n',
        'olist/.gitignore': `${GITIGNORE_BASE_ENTRIES.join('\n')}\n`
      },
      'seed'
    );
    const root = projectRoot('olist');
    const repoRoot = repoRootOf(root);
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(ensured.action, 'cloned');

    // 工作区修改（仅当前项目）
    writeFile(root, 'sql/a.sql', 'select 1;\nselect 2;\n');
    writeFile(root, '中文 文件.txt', '新文件内容\n');
    fs.mkdirSync(path.join(root, 'renamed'), { recursive: true });
    fs.renameSync(path.join(root, 'old', 'name.txt'), path.join(root, 'renamed', 'new 名.txt'));
    gitSync(repoRoot, ['add', '-A', '--', 'olist/old/name.txt', 'olist/renamed/new 名.txt']);
    // 其他项目目录内的变更不列举
    writeFile(repoRoot, 'other_project/a.txt', 'other\n');

    const res = await service.getStatus({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.status.state, 'ready');
    assert.equal(res.status.branch, 'main');
    assert.equal(res.status.upstream, 'origin/main');
    assert.equal(res.status.lastCheckedAt.length > 0, true);
    const byPath = new Map(res.status.changes.map(change => [change.path, change]));
    assert.equal(res.status.changes.length, 3);

    const modified = byPath.get('sql/a.sql');
    assert.ok(modified);
    assert.equal(modified.status, 'M');
    assert.equal(modified.staged, false);
    assert.equal(modified.xy, ' M');
    assert.equal(typeof modified.size, 'number');

    const untracked = byPath.get('中文 文件.txt');
    assert.ok(untracked, `未解析到中文未跟踪文件: ${[...byPath.keys()].join(', ')}`);
    assert.equal(untracked.status, '?');
    assert.equal(untracked.untracked, true);
    assert.equal(untracked.staged, false);
    assert.equal(untracked.size, Buffer.byteLength('新文件内容\n'));

    const renamed = byPath.get('renamed/new 名.txt');
    assert.ok(renamed, `未解析到重命名文件: ${[...byPath.keys()].join(', ')}`);
    assert.equal(renamed.status, 'R');
    assert.equal(renamed.origPath, 'old/name.txt');
    assert.equal(renamed.staged, true);

    // ahead：本地提交 1 个
    commitProjectSync(root, 'local work');
    let st = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    assert.equal(st.ahead, 1);
    assert.equal(st.behind, 0);
    // 远端前进 1 个（另一工作副本）+ 本地 fetch 后 behind = 1
    commitAndPush(seed, { 'olist/remote.txt': 'remote\n' }, 'remote work');
    gitSync(repoRoot, ['fetch', '-q', 'origin']);
    st = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    assert.equal(st.ahead, 1);
    assert.equal(st.behind, 1);
    assert.equal(st.state, 'ready');

    // 未初始化
    const notYet = projectRoot('notyet', 'warehouse_notyet');
    fs.mkdirSync(notYet, { recursive: true });
    const notInit = await service.getStatus({ projectRoot: notYet, projectCode: 'notyet' });
    assert.equal(notInit.ok, true);
    assert.equal(notInit.status.state, 'not-initialized');
    assert.deepEqual(notInit.status.changes, []);
    assert.deepEqual(notInit.status.conflicts, []);
    assert.deepEqual(notInit.status.messages, []);
    assert.equal(notInit.status.operation, null);
    assert.equal(notInit.status.ahead, 0);
    assert.equal(notInit.status.behind, 0);
    assert.ok(notInit.status.lastCheckedAt);
  } finally {
    cleanup();
  }
});

test('status 状态机：unborn / no-remote / remote-mismatch / branch-mismatch / detached / conflicts', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    // unborn
    const rootU = projectRoot('fresh', 'warehouse_u');
    fs.mkdirSync(rootU, { recursive: true });
    gitSync(repoRootOf(rootU), ['init', '-q', '-b', 'main']);
    const stU = (await service.getStatus({ projectRoot: rootU, projectCode: 'fresh' })).status;
    assert.equal(stU.state, 'unborn');
    assert.equal(stU.branch, 'main');
    assert.equal(stU.upstream, undefined);
    assert.ok(stU.messages.some(m => m.includes('尚无提交')));

    // no-remote → 加 origin 后 ready / remote-mismatch（规范化比较）
    const rootS = projectRoot('states', 'warehouse_s');
    const repoRootS = repoRootOf(rootS);
    const ensured = await service.ensureProjectRepo({ projectRoot: rootS, projectCode: 'states' });
    assert.equal(ensured.status.state, 'no-remote');
    let st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states' })).status;
    assert.equal(st.state, 'no-remote');
    assert.ok(st.messages.some(m => m.includes('未配置远端 origin')));
    // 传了 repoUrl 却没有 origin：仍 no-remote 并有提示
    st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states', repoUrl: 'https://git.example.com/team/repo.git' })).status;
    assert.equal(st.state, 'no-remote');
    assert.ok(st.messages.some(m => m.includes('尚未设置远端 origin')));

    gitSync(repoRootS, ['remote', 'add', 'origin', 'https://git.example.com/team/repo.git']);
    st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states', repoUrl: 'https://git.example.com/team/repo/' })).status;
    assert.equal(st.state, 'ready');
    st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states', repoUrl: 'https://git.example.com/team/other.git' })).status;
    assert.equal(st.state, 'remote-mismatch');
    assert.ok(st.messages.some(m => m.includes('不一致')));

    // branch-mismatch（共享分支 main）
    gitSync(repoRootS, ['checkout', '-q', '-b', 'feature/x']);
    st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states' })).status;
    assert.equal(st.state, 'branch-mismatch');
    assert.equal(st.branch, 'feature/x');
    assert.ok(st.messages.some(m => m.includes('与共享分支 main 不一致')));

    // detached（优先级高于 branch-mismatch）
    gitSync(repoRootS, ['checkout', '-q', '--detach', 'HEAD']);
    st = (await service.getStatus({ projectRoot: rootS, projectCode: 'states' })).status;
    assert.equal(st.state, 'detached');
    assert.equal(st.branch, 'HEAD');
    assert.ok(st.messages.some(m => m.includes('游离 HEAD')));

    // conflicts + operation=merge（冲突路径裁剪为相对项目根）
    const rootC = projectRoot('conflict', 'warehouse_c');
    const repoRootC = repoRootOf(rootC);
    await service.ensureProjectRepo({ projectRoot: rootC, projectCode: 'conflict' });
    writeFile(rootC, 'c.txt', 'base\n');
    commitProjectSync(rootC, 'base');
    gitSync(repoRootC, ['checkout', '-q', '-b', 'other']);
    writeFile(rootC, 'c.txt', 'other\n');
    commitProjectSync(rootC, 'other');
    gitSync(repoRootC, ['checkout', '-q', 'main']);
    writeFile(rootC, 'c.txt', 'mine\n');
    commitProjectSync(rootC, 'mine');
    const merge = gitTry(repoRootC, ['-c', 'user.name=Fixture', '-c', 'user.email=f@e', 'merge', 'other']);
    assert.notEqual(merge.status, 0, 'merge 应该产生冲突');
    const stC = (await service.getStatus({ projectRoot: rootC, projectCode: 'conflict' })).status;
    assert.deepEqual(stC.conflicts, ['c.txt']);
    assert.equal(stC.operation, 'merge');
    const conflictChange = stC.changes.find(change => change.path === 'c.txt');
    assert.ok(conflictChange);
    assert.equal(conflictChange.status, 'U');
    assert.ok(stC.messages.some(m => m.includes('merge')));
  } finally {
    cleanup();
  }
});

// ============================== commit / check ==============================

test('commit 部分提交：临时 index 仅含所选文件、不夹带原有暂存、未选保留工作区；空选择/空信息报错', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const seed = createRemoteWork(remote, 'main', base);
    commitAndPush(
      seed,
      { 'olist/a.txt': 'a1\n', 'olist/b.txt': 'b1\n', 'olist/docs/c.txt': 'c1\n', 'olist/.gitignore': '.vds/\n' },
      'seed'
    );
    const root = projectRoot('olist');
    const repoRoot = repoRootOf(root);
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(ensured.action, 'cloned');

    writeFile(root, 'a.txt', 'a2\n');
    writeFile(root, 'b.txt', 'b2\n'); // 预先暂存的无关文件
    writeFile(root, 'd.txt', 'd new\n');
    gitSync(repoRoot, ['add', '--', 'olist/b.txt']);

    const partial = await service.commit({ projectRoot: root, projectCode: 'olist', message: 'only a', files: ['a.txt'] });
    assert.equal(partial.ok, true, partial.error);
    assert.ok(partial.hash && /^[0-9a-f]{40}$/.test(partial.hash));
    assert.equal(partial.pushed, false);
    assert.deepEqual(partial.warnings, []);

    // 提交内容仅包含 a.txt（不夹带 b.txt / d.txt，也不夹带原有暂存）
    const detail = await service.commitDetail({ projectRoot: root, hash: partial.hash as string });
    assert.equal(detail.ok, true, detail.error);
    assert.deepEqual(detail.files?.map(file => file.path), ['a.txt']);
    assert.equal(detail.files?.[0].status, 'M');
    assert.equal(detail.files?.[0].additions, 1);
    assert.equal(detail.files?.[0].deletions, 1);
    assert.equal(detail.commit?.subject, 'only a');
    assert.equal(detail.commit?.author, 'DataForge');
    assert.equal(detail.commit?.email, 'dataforge@local');
    assert.deepEqual(detail.stats, { additions: 1, deletions: 1, files: 1 });

    // 未选变更保留；已提交文件不再显示为变更
    const afterPartial = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    const remaining = new Map(afterPartial.changes.map(change => [change.path, change]));
    assert.equal(remaining.has('a.txt'), false, '已提交文件不应残留变更');
    assert.equal(remaining.get('b.txt')?.staged, true);
    assert.equal(remaining.get('b.txt')?.xy, 'M ');
    assert.equal(remaining.get('d.txt')?.untracked, true);

    // 空信息 / 空选择 / 无变更路径
    const blankMessage = await service.commit({ projectRoot: root, projectCode: 'olist', message: '   ', files: ['a.txt'] });
    assert.equal(blankMessage.ok, false);
    assert.equal(blankMessage.error, '提交信息不能为空');
    const emptySelection = await service.commit({ projectRoot: root, projectCode: 'olist', message: 'x', files: [] });
    assert.equal(emptySelection.ok, false);
    assert.equal(emptySelection.error, '未选择任何文件');
    const unknownPath = await service.commit({ projectRoot: root, projectCode: 'olist', message: 'x', files: ['nope.txt'] });
    assert.equal(unknownPath.ok, false);
    assert.equal(unknownPath.error, '文件没有可提交的变更: nope.txt');

    // 提交剩余全部（Author 覆盖 + push），远端 ref 同步推进
    const rest = await service.commit({
      projectRoot: root,
      projectCode: 'olist',
      message: 'rest changes',
      author: { name: '张三', email: 'zhangsan@example.com' },
      push: true
    });
    assert.equal(rest.ok, true, rest.error);
    assert.equal(rest.pushed, true);
    assert.ok(rest.hash);
    assert.equal(gitSync(os.tmpdir(), ['ls-remote', '--heads', remote, 'refs/heads/main']).split(/\s+/)[0], rest.hash);
    const afterRest = (await service.getStatus({ projectRoot: root, projectCode: 'olist' })).status;
    assert.deepEqual(afterRest.changes, []);
    assert.equal(afterRest.ahead, 0);
    assert.equal(afterRest.behind, 0);
    const log = await service.log({ projectRoot: root, limit: 5 });
    assert.equal(log.commits[0].hash, rest.hash);
    assert.equal(log.commits[0].author, '张三');
    assert.equal(log.commits[0].email, 'zhangsan@example.com');
    assert.equal(log.commits[0].parents.length, 1);

    // 目录前缀选择：files=['docs'] 提交目录下所有变更
    writeFile(root, 'docs/c.txt', 'c2\n');
    writeFile(root, 'docs/new.txt', 'new\n');
    const dirCommit = await service.commit({ projectRoot: root, projectCode: 'olist', message: 'docs only', files: ['docs'] });
    assert.equal(dirCommit.ok, true, dirCommit.error);
    const dirDetail = await service.commitDetail({ projectRoot: root, hash: dirCommit.hash as string });
    assert.deepEqual(dirDetail.files.map(file => file.path).sort(), ['docs/c.txt', 'docs/new.txt']);

    // 无任何变更时提交
    const nothing = await service.commit({ projectRoot: root, projectCode: 'olist', message: 'nothing' });
    assert.equal(nothing.ok, false);
    assert.equal(nothing.error, '所选文件没有可提交的变更');
  } finally {
    cleanup();
  }
});

test('多项目共用 main 分支：提交仅包含当前项目目录变更，其他项目变更不列举、不提交', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const rootA = projectRoot('project_a');
    const rootB = projectRoot('project_b');
    const repoRoot = repoRootOf(rootA);
    const ensuredA = await service.ensureProjectRepo({ projectRoot: rootA, projectCode: 'project_a', repoUrl: remote });
    assert.equal(ensuredA.action, 'initialized');
    const ensuredB = await service.ensureProjectRepo({ projectRoot: rootB, projectCode: 'project_b', repoUrl: remote });
    assert.equal(ensuredB.action, 'existing');

    writeFile(rootA, 'a.sql', 'select 1;\n');
    writeFile(rootB, 'b.sql', 'select 2;\n');
    writeFile(repoRoot, 'unrelated.txt', 'root-level\n');

    // A 的状态只列出 A 目录内的变更
    const statusA = (await service.getStatus({ projectRoot: rootA, projectCode: 'project_a' })).status;
    assert.deepEqual(statusA.changes.map(change => change.path).sort(), ['a.sql']);
    assert.equal(statusA.changes.some(change => change.path.includes('project_b')), false);

    const commitA = await service.commit({ projectRoot: rootA, projectCode: 'project_a', message: 'A only' });
    assert.equal(commitA.ok, true, commitA.error);
    const detailA = await service.commitDetail({ projectRoot: rootA, hash: commitA.hash as string });
    assert.deepEqual(detailA.files.map(file => file.path).sort(), ['a.sql']);
    assert.equal(gitSync(repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/).some(p => p.startsWith('project_b/') && p !== 'project_b/.gitignore'), false);

    // B 的变更仍保留在工作区未提交（A 提交未夹带 B）
    const statusB = (await service.getStatus({ projectRoot: rootB, projectCode: 'project_b' })).status;
    assert.deepEqual(statusB.changes.map(change => change.path).sort(), ['.gitignore', 'b.sql']);
    const commitB = await service.commit({ projectRoot: rootB, projectCode: 'project_b', message: 'B only' });
    assert.equal(commitB.ok, true, commitB.error);
    const detailB = await service.commitDetail({ projectRoot: rootB, hash: commitB.hash as string });
    assert.deepEqual(detailB.files.map(file => file.path).sort(), ['.gitignore', 'b.sql']);
    // 根目录无关文件未被任何提交夹带
    const tracked = gitSync(repoRoot, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/);
    assert.equal(tracked.includes('unrelated.txt'), false);

    // 远端同一共享分支 main
    const push = await service.push({ projectRoot: rootA, projectCode: 'project_a' });
    assert.equal(push.ok, true, push.error);
    assert.equal(push.message, '已推送到 origin/main');
    assert.deepEqual(lsRemoteHeads(remote), ['main']);

    // 项目视角历史互不串扰
    const logA = await service.log({ projectRoot: rootA });
    assert.deepEqual(logA.commits.map(commit => commit.subject).sort(), ['A only', INIT_COMMIT_MESSAGE].sort());
    const logB = await service.log({ projectRoot: rootB });
    assert.deepEqual(logB.commits.map(commit => commit.subject), ['B only']);
  } finally {
    cleanup();
  }
});

test('commit push 失败：保留本地提交 hash，返回「提交成功但推送失败」，pull 拒绝分叉且不破坏工作区', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const root = projectRoot('reject');
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'reject', repoUrl: remote });
    assert.equal(ensured.action, 'initialized');
    assert.equal((await service.push({ projectRoot: root, projectCode: 'reject' })).ok, true);

    // 远端被另一副本推进
    const seed = cloneRemoteBranch(remote, 'main', base);
    commitAndPush(seed, { 'reject/remote.txt': 'r\n' }, 'remote change');

    writeFile(root, 'local.txt', 'l\n');
    const res = await service.commit({ projectRoot: root, projectCode: 'reject', message: 'local change', files: ['local.txt'], push: true });
    assert.equal(res.ok, false);
    assert.ok(res.hash && /^[0-9a-f]{40}$/.test(res.hash));
    assert.equal(res.pushed, false);
    assert.ok(res.error?.startsWith('提交成功但推送失败：'), res.error);
    const log = await service.log({ projectRoot: root });
    assert.equal(log.commits[0].hash, res.hash);

    // 独立 push 同样被拒（rejected）
    const pushAgain = await service.push({ projectRoot: root, projectCode: 'reject' });
    assert.equal(pushAgain.ok, false);
    assert.equal(pushAgain.rejected, true);

    // 分叉 pull 失败但不破坏本地提交与文件
    const pull = await service.pull({ projectRoot: root, projectCode: 'reject' });
    assert.equal(pull.ok, false);
    assert.equal(pull.updated, false);
    assert.ok(pull.error && pull.error.length > 0);
    assert.equal(fs.readFileSync(path.join(root, 'local.txt'), 'utf8'), 'l\n');
    assert.equal((await service.log({ projectRoot: root })).commits.length, 2);
  } finally {
    cleanup();
  }
});

test('checkFiles：密钥文件与大文件拦截；阻止提交；勾选白名单/普通文件可提交', async () => {
  const { service, projectRoot, cleanup } = setup({ maxFileBytes: 1024 });
  try {
    const root = projectRoot('checks');
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'checks' });
    assert.equal(ensured.ok, true);
    const commitCountBefore = (await service.log({ projectRoot: root })).commits.length;

    writeFile(root, 'id_rsa', 'PRIVATE');
    writeFile(root, 'certs/server.pem', 'pem');
    writeFile(root, '.env', 'SECRET=1\n');
    writeFile(root, '.env.local', 'SECRET=2\n');
    writeFile(root, '.env.example', 'SECRET=\n');
    writeFile(root, 'docs/.env.template', 'SECRET=\n');
    writeFile(root, 'cert.key', 'key');
    writeFile(root, 'archive.p12', 'p12');
    writeFile(root, 'keystore.pfx', 'pfx');
    writeFile(root, 'big.bin', Buffer.alloc(2048, 65));
    writeFile(root, 'normal.txt', 'ok\n');

    const check = await service.checkFiles({ projectRoot: root, projectCode: 'checks' });
    assert.equal(check.ok, true, check.error);
    const blocked = new Map(check.blocked.map(item => [item.path, item]));
    for (const expected of ['id_rsa', 'certs/server.pem', '.env', '.env.local', 'cert.key', 'archive.p12', 'keystore.pfx']) {
      assert.equal(blocked.get(expected)?.kind, 'secret', `应拦截 ${expected}`);
      assert.ok(blocked.get(expected)?.reason);
    }
    assert.equal(blocked.get('big.bin')?.kind, 'large');
    assert.ok(blocked.get('big.bin')?.reason.includes('1024'));
    for (const allowed of ['.env.example', 'docs/.env.template', 'normal.txt']) {
      assert.equal(blocked.has(allowed), false, `不应拦截 ${allowed}`);
    }

    // 仅校验所选文件
    const sub = await service.checkFiles({ projectRoot: root, projectCode: 'checks', files: ['normal.txt', '.env.example'] });
    assert.equal(sub.ok, true, sub.error);
    assert.deepEqual(sub.blocked, []);

    // 不在变更中的路径报错
    const bad = await service.checkFiles({ projectRoot: root, projectCode: 'checks', files: ['missing.txt'] });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, '文件没有可提交的变更: missing.txt');

    // 提交全部变更被拦截（不产生提交）
    const blockedCommit = await service.commit({ projectRoot: root, projectCode: 'checks', message: 'try all' });
    assert.equal(blockedCommit.ok, false);
    assert.equal(blockedCommit.error, '存在不允许提交的文件');
    assert.ok(blockedCommit.blocked && blockedCommit.blocked.length > 0);
    assert.equal((await service.log({ projectRoot: root })).commits.length, commitCountBefore);

    // 只提交安全文件成功
    const safe = await service.commit({
      projectRoot: root,
      projectCode: 'checks',
      message: 'safe files',
      files: ['normal.txt', '.env.example']
    });
    assert.equal(safe.ok, true, safe.error);
    const detail = await service.commitDetail({ projectRoot: root, hash: safe.hash as string });
    assert.deepEqual(detail.files.map(file => file.path).sort(), ['.env.example', 'normal.txt']);
    // 被拦截文件仍在工作区
    assert.ok(fs.existsSync(path.join(root, '.env')));
    assert.ok(fs.existsSync(path.join(root, 'id_rsa')));
  } finally {
    cleanup();
  }
});

// ============================== log / commitDetail ==============================

test('commitDetail：普通提交、根提交、重命名、二进制、中文/空格路径、base 对比、非法 hash', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    const root = projectRoot('detail');
    const repoRoot = repoRootOf(root);
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'detail' });
    assert.equal(ensured.ok, true);
    const initialLog = await service.log({ projectRoot: root });
    const rootHash = initialLog.commits[0].hash;

    // 根提交：仅项目 .gitignore（A，行数 = 基础条目数）
    const rootDetail = await service.commitDetail({ projectRoot: root, hash: rootHash });
    assert.equal(rootDetail.ok, true, rootDetail.error);
    assert.deepEqual(rootDetail.commit?.parents, []);
    assert.deepEqual(
      rootDetail.files.map(file => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions, binary: file.binary })),
      [{ path: '.gitignore', status: 'A', additions: GITIGNORE_BASE_ENTRIES.length, deletions: 0, binary: undefined }]
    );
    assert.deepEqual(rootDetail.stats, { additions: GITIGNORE_BASE_ENTRIES.length, deletions: 0, files: 1 });

    // 新增中文/空格路径文件
    writeFile(root, 'docs/说明 文档.md', 'l1\nl2\nl3\nl4\n');
    const addCommit = await service.commit({ projectRoot: root, projectCode: 'detail', message: 'add doc\n\n详细说明 body', files: ['docs/说明 文档.md'] });
    assert.equal(addCommit.ok, true, addCommit.error);
    const addDetail = await service.commitDetail({ projectRoot: root, hash: addCommit.hash as string });
    assert.equal(addDetail.ok, true, addDetail.error);
    assert.equal(addDetail.commit?.subject, 'add doc');
    assert.equal(addDetail.commit?.body, '详细说明 body');
    assert.deepEqual(addDetail.commit?.parents, [rootHash]);
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(addDetail.commit?.date ?? ''));
    assert.deepEqual(
      addDetail.files.map(file => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions })),
      [{ path: 'docs/说明 文档.md', status: 'A', additions: 4, deletions: 0 }]
    );

    // 修改：+2 -1
    writeFile(root, 'docs/说明 文档.md', 'l1\nL2\nl3\nl4\nl5\n');
    const modCommit = await service.commit({ projectRoot: root, projectCode: 'detail', message: 'modify doc', files: ['docs/说明 文档.md'] });
    assert.equal(modCommit.ok, true, modCommit.error);
    const modDetail = await service.commitDetail({ projectRoot: root, hash: modCommit.hash as string });
    assert.deepEqual(
      modDetail.files.map(file => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions })),
      [{ path: 'docs/说明 文档.md', status: 'M', additions: 2, deletions: 1 }]
    );
    assert.deepEqual(modDetail.stats, { additions: 2, deletions: 1, files: 1 });

    // 重命名（保持内容）通过 service.commit 提交，再由 commitDetail 识别 R + origPath
    gitSync(repoRoot, ['mv', 'detail/docs/说明 文档.md', 'detail/docs/重命名 文档.md']);
    const renameCommit = await service.commit({ projectRoot: root, projectCode: 'detail', message: 'rename doc' });
    assert.equal(renameCommit.ok, true, renameCommit.error);
    const renameDetail = await service.commitDetail({ projectRoot: root, hash: renameCommit.hash as string });
    assert.equal(renameDetail.ok, true, renameDetail.error);
    assert.deepEqual(
      renameDetail.files.map(file => ({ path: file.path, origPath: file.origPath, status: file.status, additions: file.additions, deletions: file.deletions })),
      [{ path: 'docs/重命名 文档.md', origPath: 'docs/说明 文档.md', status: 'R', additions: 0, deletions: 0 }]
    );

    // 二进制（含 NUL）
    writeFile(root, 'assets/logo.bin', Buffer.from([0, 1, 2, 3, 0, 255, 10]));
    const binCommit = await service.commit({ projectRoot: root, projectCode: 'detail', message: 'add binary', files: ['assets/logo.bin'] });
    assert.equal(binCommit.ok, true, binCommit.error);
    const binDetail = await service.commitDetail({ projectRoot: root, hash: binCommit.hash as string });
    assert.deepEqual(
      binDetail.files.map(file => ({ path: file.path, status: file.status, additions: file.additions, deletions: file.deletions, binary: file.binary })),
      [{ path: 'assets/logo.bin', status: 'A', additions: 0, deletions: 0, binary: true }]
    );
    assert.deepEqual(binDetail.stats, { additions: 0, deletions: 0, files: 1 });

    // 多文件提交 + 两提交对比（base）
    writeFile(root, 'docs/重命名 文档.md', 'l1\nL2\nl3\nl4\nl5\nl6\n');
    writeFile(root, 'notes/a b.txt', 'n1\nn2\n');
    const multiCommit = await service.commit({ projectRoot: root, projectCode: 'detail', message: 'multi files' });
    assert.equal(multiCommit.ok, true, multiCommit.error);
    const multiDetail = await service.commitDetail({ projectRoot: root, hash: multiCommit.hash as string });
    assert.deepEqual(multiDetail.files.map(file => file.path).sort(), ['docs/重命名 文档.md', 'notes/a b.txt']);
    assert.deepEqual(multiDetail.stats, { additions: 3, deletions: 0, files: 2 });

    // base = 指定较早提交：跨提交对比（rename → multi 之间只包含本提交文件；base 到 add 包含全部）
    const rangeDetail = await service.commitDetail({ projectRoot: root, hash: multiCommit.hash as string, base: renameCommit.hash });
    assert.deepEqual(rangeDetail.files.map(file => file.path).sort(), ['assets/logo.bin', 'docs/重命名 文档.md', 'notes/a b.txt']);
    assert.equal(rangeDetail.stats?.files, 3);

    // 非法 hash / 不存在的提交
    const illegal = await service.commitDetail({ projectRoot: root, hash: 'not-a-hash!' });
    assert.equal(illegal.ok, false);
    assert.ok(illegal.error?.includes('非法的提交 hash'));
    const illegalBase = await service.commitDetail({ projectRoot: root, hash: multiCommit.hash as string, base: 'zzz' });
    assert.equal(illegalBase.ok, false);
    const missing = await service.commitDetail({ projectRoot: root, hash: 'deadbeef' });
    assert.equal(missing.ok, false);
    assert.ok(missing.error?.includes('未找到提交'));

    // log 分页参数
    const limited = await service.log({ projectRoot: root, limit: 2 });
    assert.equal(limited.commits.length, 2);
    assert.deepEqual(limited.commits[0].hash, multiCommit.hash);
    const clamped = await service.log({ projectRoot: root, limit: 0 });
    assert.equal(clamped.commits.length, 1);
    const all = await service.log({ projectRoot: root, limit: 999 });
    assert.equal(all.commits.length, 6);
  } finally {
    cleanup();
  }
});

// ============================== diff ==============================

test('diff：工作区 vs HEAD、单文件、两提交、未跟踪文件、二进制、截断与参数校验', async () => {
  const { service, projectRoot, cleanup } = setup();
  try {
    const root = projectRoot('diffs');
    const repoRoot = repoRootOf(root);
    await service.ensureProjectRepo({ projectRoot: root, projectCode: 'diffs' });

    writeFile(root, 'docs/中文 文件.md', 'line1\nline2\n');
    const addCommit = await service.commit({ projectRoot: root, projectCode: 'diffs', message: 'add', files: ['docs/中文 文件.md'] });
    assert.equal(addCommit.ok, true, addCommit.error);

    writeFile(root, 'docs/中文 文件.md', 'line1\nline2 changed\nline3\n');
    // 其他项目目录的变更不进入当前项目 diff
    writeFile(repoRoot, 'other_proj/x.txt', 'other\n');
    const worktree = await service.diff({ projectRoot: root });
    assert.equal(worktree.ok, true, worktree.error);
    assert.equal(worktree.binary, false);
    assert.equal(worktree.truncated, false);
    assert.ok(worktree.diff.includes('diff --git a/docs/中文 文件.md b/docs/中文 文件.md'), worktree.diff);
    assert.ok(worktree.diff.includes('-line2'));
    assert.ok(worktree.diff.includes('+line2 changed'));
    assert.ok(worktree.diff.includes('+line3'));
    assert.equal(worktree.diff.includes('other_proj'), false);

    // 单文件（含反斜杠路径规范化）与不存在的路径
    const single = await service.diff({ projectRoot: root, path: 'docs\\中文 文件.md' });
    assert.equal(single.ok, true, single.error);
    assert.ok(single.diff.includes('+line2 changed'));
    const none = await service.diff({ projectRoot: root, path: 'not-changed.txt' });
    assert.equal(none.ok, true, none.error);
    assert.equal(none.diff, '');

    // 未跟踪文件：手工 unified diff
    writeFile(root, 'new file.txt', 'hello\nworld\n');
    const untracked = await service.diff({ projectRoot: root, path: 'new file.txt' });
    assert.equal(untracked.ok, true, untracked.error);
    assert.equal(untracked.binary, false);
    assert.ok(untracked.diff.includes('--- /dev/null'));
    assert.ok(untracked.diff.includes('+++ b/new file.txt'));
    assert.ok(untracked.diff.includes('@@ -0,0 +1,2 @@'));
    assert.ok(untracked.diff.includes('\n+hello\n'));
    assert.ok(untracked.diff.includes('\n+world'));

    // 未跟踪二进制
    writeFile(root, 'new-bin.dat', Buffer.from([1, 0, 2, 3]));
    const untrackedBin = await service.diff({ projectRoot: root, path: 'new-bin.dat' });
    assert.equal(untrackedBin.ok, true, untrackedBin.error);
    assert.equal(untrackedBin.binary, true);
    assert.equal(untrackedBin.diff, '');

    // 未跟踪超大文件（>2MB）按二进制处理
    writeFile(root, 'huge.bin', Buffer.alloc(2 * 1024 * 1024 + 10, 97));
    const huge = await service.diff({ projectRoot: root, path: 'huge.bin' });
    assert.equal(huge.ok, true, huge.error);
    assert.equal(huge.binary, true);
    assert.equal(huge.diff, '');

    // 未跟踪长文本：截断到 200_000 字符
    writeFile(root, 'large.txt', 'a'.repeat(210_000));
    const truncated = await service.diff({ projectRoot: root, path: 'large.txt' });
    assert.equal(truncated.ok, true, truncated.error);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.binary, false);
    assert.equal(truncated.diff.length, 200_000);

    // 提交修改作为第二个提交；两提交对比
    const modCommit = await service.commit({ projectRoot: root, projectCode: 'diffs', message: 'modify', files: ['docs/中文 文件.md'] });
    assert.equal(modCommit.ok, true, modCommit.error);
    const between = await service.diff({ projectRoot: root, from: addCommit.hash, to: modCommit.hash });
    assert.equal(between.ok, true, between.error);
    assert.ok(between.diff.includes('-line2'));
    assert.ok(between.diff.includes('+line2 changed'));
    assert.equal(between.diff.includes('new file.txt'), false);
    const reverse = await service.diff({ projectRoot: root, from: modCommit.hash, to: addCommit.hash });
    assert.equal(reverse.ok, true, reverse.error);
    assert.ok(reverse.diff.includes('-line2 changed'));
    assert.ok(reverse.diff.includes('+line2'));
    const same = await service.diff({ projectRoot: root, from: 'HEAD', to: modCommit.hash });
    assert.equal(same.ok, true);
    assert.equal(same.diff, '');

    // 已跟踪二进制修改
    writeFile(root, 'img.bin', Buffer.from([0, 1, 2]));
    const imgAdd = await service.commit({ projectRoot: root, projectCode: 'diffs', message: 'img', files: ['img.bin'] });
    assert.equal(imgAdd.ok, true, imgAdd.error);
    writeFile(root, 'img.bin', Buffer.from([0, 9, 9, 2]));
    const trackedBin = await service.diff({ projectRoot: root, path: 'img.bin' });
    assert.equal(trackedBin.ok, true, trackedBin.error);
    assert.equal(trackedBin.binary, true);
    assert.equal(trackedBin.diff, '');

    // 参数校验
    const badFrom = await service.diff({ projectRoot: root, from: 'WORKTREE' });
    assert.equal(badFrom.ok, false);
    const badTo = await service.diff({ projectRoot: root, to: 'HEAD~1' });
    assert.equal(badTo.ok, false);
    const badHash = await service.diff({ projectRoot: root, from: 'abc' });
    assert.equal(badHash.ok, false);
    const traversal = await service.diff({ projectRoot: root, path: '../outside.txt' });
    assert.equal(traversal.ok, false);
    const absolute = await service.diff({ projectRoot: root, path: '/etc/passwd' });
    assert.equal(absolute.ok, false);

    // unborn HEAD + 未跟踪文件：仍可生成手工 diff
    const rootU = projectRoot('diffunborn');
    fs.mkdirSync(rootU, { recursive: true });
    gitSync(repoRootOf(rootU), ['init', '-q', '-b', 'main']);
    writeFile(rootU, 'u.txt', 'u\n');
    const unbornDiff = await service.diff({ projectRoot: rootU, path: 'u.txt' });
    assert.equal(unbornDiff.ok, true, unbornDiff.error);
    assert.ok(unbornDiff.diff.includes('+u'));
  } finally {
    cleanup();
  }
});

// ============================== pull / push ==============================

test('pull：ff-only 成功更新 / 再次拉取无更新 / 脏工作区拒绝 / 无远端拒绝', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const seed = createRemoteWork(remote, 'main', base);
    commitAndPush(seed, { 'olist/docs/readme.md': 'v1\n', 'olist/.gitignore': `${GITIGNORE_BASE_ENTRIES.join('\n')}\n` }, 'v1');
    const root = projectRoot('olist');
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(ensured.action, 'cloned');

    // 远端前进
    commitAndPush(seed, { 'olist/docs/readme.md': 'v2\n', 'olist/docs/new.md': 'new\n' }, 'v2');
    const pull1 = await service.pull({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(pull1.ok, true, pull1.error);
    assert.equal(pull1.updated, true);
    assert.equal(fs.readFileSync(path.join(root, 'docs', 'readme.md'), 'utf8'), 'v2\n');
    assert.equal(fs.existsSync(path.join(root, 'docs', 'new.md')), true);
    assert.equal(pull1.message, '已从 origin/main 拉取更新');

    const pull2 = await service.pull({ projectRoot: root, projectCode: 'olist' });
    assert.equal(pull2.ok, true, pull2.error);
    assert.equal(pull2.updated, false);
    assert.equal(pull2.message, '已是最新，无需更新');

    // 脏工作区（未跟踪文件）→ 拒绝
    writeFile(root, 'dirty.txt', 'dirty\n');
    const pullDirty = await service.pull({ projectRoot: root, projectCode: 'olist' });
    assert.equal(pullDirty.ok, false);
    assert.equal(pullDirty.updated, false);
    assert.equal(pullDirty.error, '工作区有未提交的改动，请先提交后再拉取');
    fs.rmSync(path.join(root, 'dirty.txt'));

    // 脏工作区（已跟踪文件修改）→ 拒绝
    writeFile(root, 'docs/readme.md', 'local dirty\n');
    const pullDirtyTracked = await service.pull({ projectRoot: root, projectCode: 'olist' });
    assert.equal(pullDirtyTracked.ok, false);
    assert.equal(pullDirtyTracked.error, '工作区有未提交的改动，请先提交后再拉取');
    writeFile(root, 'docs/readme.md', 'v2\n');

    // 无远端
    const rootN = projectRoot('nolocal', 'warehouse_n');
    await service.ensureProjectRepo({ projectRoot: rootN, projectCode: 'nolocal' });
    const pullN = await service.pull({ projectRoot: rootN, projectCode: 'nolocal' });
    assert.equal(pullN.ok, false);
    assert.equal(pullN.error, '未配置远端 origin');

    // 无 origin 的 push
    const pushN = await service.push({ projectRoot: rootN, projectCode: 'nolocal' });
    assert.equal(pushN.ok, false);
    assert.equal(pushN.error, '未配置远端 origin');
  } finally {
    cleanup();
  }
});

test('pull：本地仅独立初始化提交时自动对齐远端无关历史并设置 upstream；本地有额外提交则仍报分叉', async () => {
  const { base, service, projectRoot, cleanup } = setup();
  try {
    const remote = initBare(base);
    const root = projectRoot('olist');
    const repoRoot = repoRootOf(root);
    // 远端尚无共享分支时先本地独立初始化
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(ensured.action, 'initialized');
    assert.equal(gitSync(repoRoot, ['rev-list', '--count', 'HEAD']), '1');

    // 另一工作区后向远端推送共享分支（无关历史）
    const seed = createRemoteWork(remote, 'main', base);
    commitAndPush(seed, { 'olist/docs/readme.md': 'remote\n', 'olist/.gitignore': `${GITIGNORE_BASE_ENTRIES.join('\n')}\n` }, 'remote seed');

    const pulled = await service.pull({ projectRoot: root, projectCode: 'olist', repoUrl: remote });
    assert.equal(pulled.ok, true, pulled.error);
    assert.equal(pulled.updated, true);
    assert.equal(pulled.message, '本地为独立初始化，已对齐远端 origin/main');
    assert.equal(fs.readFileSync(path.join(root, 'docs', 'readme.md'), 'utf8'), 'remote\n');
    assert.equal(gitSync(repoRoot, ['rev-parse', '--abbrev-ref', '@{upstream}']), 'origin/main');
    assert.equal(gitSync(repoRoot, ['status', '--porcelain']), '');

    const again = await service.pull({ projectRoot: root, projectCode: 'olist' });
    assert.equal(again.ok, true, again.error);
    assert.equal(again.updated, false);
    assert.equal(again.message, '已是最新，无需更新');

    // 本地有初始化之外的提交：不自动对齐，保留本地提交并报分叉
    const remote2 = initBare(base, 'remote2.git');
    const root2 = projectRoot('keep', 'warehouse2');
    const repoRoot2 = repoRootOf(root2);
    const ensured2 = await service.ensureProjectRepo({ projectRoot: root2, projectCode: 'keep', repoUrl: remote2 });
    assert.equal(ensured2.action, 'initialized');
    writeFile(root2, 'local.txt', 'local\n');
    gitSync(repoRoot2, ['add', '-A', '--', 'keep']);
    gitSync(repoRoot2, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-q', '-m', 'local work']);
    const localHead = gitSync(repoRoot2, ['rev-parse', 'HEAD']);
    const seed2 = createRemoteWork(remote2, 'main', base);
    commitAndPush(seed2, { 'keep/remote.txt': 'remote\n' }, 'remote seed');

    const forked = await service.pull({ projectRoot: root2, projectCode: 'keep', repoUrl: remote2 });
    assert.equal(forked.ok, false);
    assert.equal(forked.updated, false);
    assert.equal(forked.message, '本地与远端已分叉，无法快进合并，请人工处理');
    assert.equal(gitSync(repoRoot2, ['rev-parse', 'HEAD']), localHead);
    assert.equal(fs.readFileSync(path.join(root2, 'local.txt'), 'utf8'), 'local\n');
    assert.equal(fs.existsSync(path.join(root2, 'remote.txt')), false);
  } finally {
    cleanup();
  }
});

// ============================== testConnection ==============================

test('testConnection：返回远端分支列表与 branchExists；空远端 / 非法地址 / 私钥缺失 / 不可达', async () => {
  const { base, allowedRoot, service, cleanup } = setup();
  try {
    const remote = initBare(base);
    const w1 = createRemoteWork(remote, 'main', base);
    commitAndPush(w1, { 'a.txt': 'a\n' }, 'a');
    const w2 = createRemoteWork(remote, 'feature/other', base);
    commitAndPush(w2, { 'b.txt': 'b\n' }, 'b');
    const w3 = createRemoteWork(remote, 'release/1.0', base);
    commitAndPush(w3, { 'README.md': 'r\n' }, 'm');

    const all = await service.testConnection({ repoUrl: remote });
    assert.equal(all.ok, true, all.error);
    assert.deepEqual([...(all.branches ?? [])].sort(), ['feature/other', 'main', 'release/1.0']);
    assert.equal(all.branchExists, undefined);
    assert.equal(all.message, '连接成功，远端共有 3 个分支');

    const exists = await service.testConnection({ repoUrl: remote, branch: 'main' });
    assert.equal(exists.ok, true, exists.error);
    assert.equal(exists.branchExists, true);

    const notExists = await service.testConnection({ repoUrl: remote, branch: 'project/missing' });
    assert.equal(notExists.ok, true, notExists.error);
    assert.equal(notExists.branchExists, false);

    const emptyRemote = initBare(base, 'empty.git');
    const empty = await service.testConnection({ repoUrl: emptyRemote });
    assert.equal(empty.ok, true, empty.error);
    assert.deepEqual(empty.branches, []);
    assert.equal(empty.message, '连接成功，远端共有 0 个分支');

    const invalid = await service.testConnection({ repoUrl: 'ftp://example.com/repo.git' });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.error?.includes('不合法'));

    // 默认（非测试）配置不接受本地路径
    const strict = createGitService({ allowedRoot, allowLocalRepo: false });
    const rejectedLocal = await strict.testConnection({ repoUrl: remote });
    assert.equal(rejectedLocal.ok, false);
    assert.ok(rejectedLocal.error?.includes('不合法'));

    const missingKey = await service.testConnection({ repoUrl: 'git@example.invalid:team/repo.git', sshKeyPath: path.join(base, 'no-key') });
    assert.equal(missingKey.ok, false);
    assert.ok(missingKey.error?.includes('SSH 私钥文件不存在'));

    const unreachable = await service.testConnection({ repoUrl: path.join(base, 'no-such-remote.git') });
    assert.equal(unreachable.ok, false);
    assert.ok(unreachable.error && unreachable.error.length > 0);
  } finally {
    cleanup();
  }
});

// ============================== 路径校验 / git 不可用 ==============================

test('路径与参数校验：projectRoot 越界 / 目录名不匹配 / 非法 projectCode / 非法 repoUrl；git 不可用返回 ok:false', async () => {
  const { base, allowedRoot, service, projectRoot, cleanup } = setup();
  try {
    const outside = path.join(base, 'outside', 'olist');
    fs.mkdirSync(outside, { recursive: true });
    let res = await service.ensureProjectRepo({ projectRoot: outside, projectCode: 'olist' });
    assert.equal(res.ok, false);
    assert.equal(res.action, 'failed');
    assert.ok(res.error?.includes('必须位于'));
    assert.equal(res.status.state, 'error');

    // 与 allowedRoot 相等（不产生相对路径）
    res = await service.ensureProjectRepo({ projectRoot: allowedRoot, projectCode: 'dataforge' });
    assert.equal(res.ok, false);

    // 层级不足：仓库根与 allowedRoot 相等
    res = await service.ensureProjectRepo({ projectRoot: path.join(allowedRoot, 'direct'), projectCode: 'direct' });
    assert.equal(res.ok, false);
    assert.ok(res.error?.includes('项目目录必须位于仓库子目录中'));

    // 目录名 ≠ projectCode
    res = await service.ensureProjectRepo({ projectRoot: projectRoot('alpha'), projectCode: 'beta' });
    assert.equal(res.ok, false);
    assert.ok(res.error?.includes('项目编码一致'));

    // 非法 projectCode
    for (const badCode of ['1abc', 'abc def', '../x', '']) {
      res = await service.ensureProjectRepo({ projectRoot: projectRoot('abc'), projectCode: badCode });
      assert.equal(res.ok, false, `应拒绝 projectCode=${JSON.stringify(badCode)}`);
    }

    // 非法 repoUrl
    res = await service.ensureProjectRepo({ projectRoot: projectRoot('badurl'), projectCode: 'badurl', repoUrl: 'ftp://x/y' });
    assert.equal(res.ok, false);
    assert.ok(res.error?.includes('不合法'));

    // 正常仓库内路径校验
    const root = projectRoot('safe');
    const ensured = await service.ensureProjectRepo({ projectRoot: root, projectCode: 'safe' });
    assert.equal(ensured.ok, true, ensured.error);
    writeFile(root, 'in.txt', 'x\n');
    for (const badPath of ['../outside.txt', '/etc/passwd', '..\\outside.txt', 'a/../../b.txt', '']) {
      const attempt = await service.commit({ projectRoot: root, projectCode: 'safe', message: 'x', files: [badPath] });
      assert.equal(attempt.ok, false, `应拒绝路径 ${JSON.stringify(badPath)}`);
    }
    const okCommit = await service.commit({ projectRoot: root, projectCode: 'safe', message: 'add in', files: ['in.txt'] });
    assert.equal(okCommit.ok, true, okCommit.error);
    writeFile(root, 'dir/a.txt', 'a\n');
    const backslashCommit = await service.commit({ projectRoot: root, projectCode: 'safe', message: 'add a', files: ['dir\\a.txt'] });
    assert.equal(backslashCommit.ok, true, backslashCommit.error);

    // 其它接口同样校验 projectRoot
    const st = await service.getStatus({ projectRoot: outside, projectCode: 'olist' });
    assert.equal(st.ok, false);
    assert.equal(st.status.state, 'error');
    assert.ok(st.error);
    const log = await service.log({ projectRoot: outside });
    assert.equal(log.ok, false);
    assert.deepEqual(log.commits, []);
    const diff = await service.diff({ projectRoot: outside });
    assert.equal(diff.ok, false);
    const detail = await service.commitDetail({ projectRoot: outside, hash: 'deadbeef' });
    assert.equal(detail.ok, false);
    const check = await service.checkFiles({ projectRoot: outside, projectCode: 'olist' });
    assert.equal(check.ok, false);
    assert.deepEqual(check.blocked, []);

    // git 不可用：所有操作返回 ok:false + 中文错误，不抛异常
    const broken = createGitService({ allowedRoot, allowLocalRepo: true, gitBin: path.join(base, 'no-git-bin') });
    const e1 = await broken.ensureProjectRepo({ projectRoot: projectRoot('late'), projectCode: 'late' });
    assert.equal(e1.ok, false);
    assert.ok(e1.error?.includes('未检测到 git 命令'));
    const e2 = await broken.getStatus({ projectRoot: root, projectCode: 'safe' });
    assert.equal(e2.ok, false);
    assert.ok(e2.error?.includes('未检测到 git 命令'));
    const e3 = await broken.log({ projectRoot: root });
    assert.equal(e3.ok, false);
    assert.ok(e3.error?.includes('未检测到 git 命令'));
    const e4 = await broken.testConnection({ repoUrl: path.join(base, 'some-remote') });
    assert.equal(e4.ok, false);
    assert.ok(e4.error?.includes('未检测到 git 命令'));
    const e5 = await broken.diff({ projectRoot: root });
    assert.equal(e5.ok, false);
    assert.ok(e5.error?.includes('未检测到 git 命令'));
    const e6 = await broken.commit({ projectRoot: root, projectCode: 'safe', message: 'x', files: ['in.txt'] });
    assert.equal(e6.ok, false);
    assert.ok(e6.error?.includes('未检测到 git 命令'));
    const e7 = await broken.push({ projectRoot: root, projectCode: 'safe' });
    assert.equal(e7.ok, false);
    const e8 = await broken.pull({ projectRoot: root, projectCode: 'safe' });
    assert.equal(e8.ok, false);
    const e9 = await broken.checkFiles({ projectRoot: root, projectCode: 'safe' });
    assert.equal(e9.ok, false);
    const e10 = await broken.commitDetail({ projectRoot: root, hash: 'deadbeef' });
    assert.equal(e10.ok, false);
  } finally {
    cleanup();
  }
});
