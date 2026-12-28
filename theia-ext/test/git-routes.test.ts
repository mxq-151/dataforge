/**
 * /git/* 路由测试：参数校验（400）、未知路径（404）、契约字段、越界拒绝、业务失败统一 200。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createDefaultGitRouter,
  createGitRouter,
  defaultGitRouter,
  type GitRouter,
  type GitRouterResult
} from '../src/node/git/git-routes.js';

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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'df-git-routes-'));
  const allowedRoot = path.join(base, 'dataforge');
  fs.mkdirSync(allowedRoot, { recursive: true });
  const router: GitRouter = createGitRouter({ allowedRoot, allowLocalRepo: true });
  const projectRoot = (code: string): string => path.join(allowedRoot, 'local', 'warehouse', code);
  const initBare = (name: string): string => {
    const remote = path.join(base, name);
    fs.mkdirSync(remote, { recursive: true });
    gitSync(remote, ['init', '--bare', '-q', '-b', 'main']);
    return remote;
  };
  const cleanup = (): void => fs.rmSync(base, { recursive: true, force: true });
  return { base, allowedRoot, router, projectRoot, initBare, cleanup };
}

async function post(router: GitRouter, pathname: string, body: unknown): Promise<GitRouterResult> {
  return router(pathname, body);
}

function expectStatus(result: GitRouterResult, status: number): Record<string, any> {
  assert.equal(result.status, status, `expected HTTP ${status}, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result.body as Record<string, any>;
}

test('路由参数校验：缺必填字段返回 400 与明确中文错误', async () => {
  const { router, cleanup } = setup();
  try {
    const cases: Array<[string, unknown, string]> = [
      ['/git/ensure', {}, '缺少 projectRoot 字段'],
      ['/git/ensure', { projectRoot: '/x' }, '缺少 projectCode 字段'],
      ['/git/status', {}, '缺少 projectRoot 字段'],
      ['/git/status', { projectRoot: '/x' }, '缺少 projectCode 字段'],
      ['/git/check', {}, '缺少 projectRoot 字段'],
      ['/git/commit', {}, '缺少 projectRoot 字段'],
      ['/git/push', {}, '缺少 projectRoot 字段'],
      ['/git/pull', {}, '缺少 projectRoot 字段'],
      ['/git/log', {}, '缺少 projectRoot 字段'],
      ['/git/diff', {}, '缺少 projectRoot 字段'],
      ['/git/commit-detail', { projectRoot: '/x' }, '缺少 hash 字段'],
      ['/git/commit-detail', {}, '缺少 projectRoot 字段'],
      ['/git/test-connection', {}, '缺少 repoUrl 字段']
    ];
    for (const [route, body, expected] of cases) {
      const result = await post(router, route, body);
      const payload = expectStatus(result, 400);
      assert.equal(payload.ok, false);
      assert.equal(payload.error, expected, `${route} ${JSON.stringify(body)}`);
    }
    // 空字符串 / 非对象 body 同样视为缺失
    expectStatus(await post(router, '/git/status', { projectRoot: '  ', projectCode: 'olist' }), 400);
    expectStatus(await post(router, '/git/ensure', null), 400);
    expectStatus(await post(router, '/git/ensure', 'not-an-object'), 400);
  } finally {
    cleanup();
  }
});

test('未知路由返回 404；默认路由器工厂可创建', async () => {
  const { router, cleanup } = setup();
  try {
    for (const unknown of ['/git/unknown', '/git/ensure/extra', '/other']) {
      const result = await post(router, unknown, { projectRoot: '/x' });
      const payload = expectStatus(result, 404);
      assert.equal(payload.ok, false);
      assert.ok(String(payload.error).includes('未知接口'));
    }
    const createdDefault = createDefaultGitRouter();
    assert.equal(typeof createdDefault, 'function');
    const r1 = await createdDefault('/git/does-not-exist', {});
    expectStatus(r1, 404);
    const r2 = await defaultGitRouter('/git/does-not-exist', {});
    expectStatus(r2, 404);
    const r3 = await defaultGitRouter('/git/status', {});
    expectStatus(r3, 400);
  } finally {
    cleanup();
  }
});

test('路由全流程：ensure → status → log → check → commit → diff → detail → push → pull → test-connection', async () => {
  const { router, projectRoot, initBare, cleanup } = setup();
  try {
    const remote = initBare('remote.git');
    const root = projectRoot('olist');

    // ensure
    const ensureResult = await post(router, '/git/ensure', { projectRoot: root, projectCode: 'olist', repoUrl: remote });
    const ensured = expectStatus(ensureResult, 200);
    assert.equal(ensured.ok, true);
    assert.equal(ensured.action, 'initialized');
    assert.equal(ensured.status.state, 'ready');
    assert.equal(ensured.status.branch, 'project/olist');

    // status：契约字段齐全
    const statusResult = await post(router, '/git/status', { projectRoot: root, projectCode: 'olist', repoUrl: remote });
    const statusBody = expectStatus(statusResult, 200);
    assert.equal(statusBody.ok, true);
    const status = statusBody.status;
    assert.equal(status.state, 'ready');
    assert.equal(status.branch, 'project/olist');
    assert.equal(typeof status.ahead, 'number');
    assert.equal(typeof status.behind, 'number');
    assert.ok(Array.isArray(status.changes));
    assert.ok(Array.isArray(status.conflicts));
    assert.ok(Array.isArray(status.messages));
    assert.equal(status.operation, null);
    assert.ok(!Number.isNaN(Date.parse(status.lastCheckedAt)));
    // 带查询串也能正确路由
    const withQuery = await post(router, '/git/status?ts=1', { projectRoot: root, projectCode: 'olist' });
    expectStatus(withQuery, 200);

    // log
    const logBody = expectStatus(await post(router, '/git/log', { projectRoot: root, limit: 10 }), 200);
    assert.equal(logBody.ok, true);
    assert.equal(logBody.commits.length, 1);
    const rootHash = logBody.commits[0].hash as string;
    assert.ok(/^[0-9a-f]{40}$/.test(rootHash));

    // check
    writeFile(root, 'docs/readme.md', '# hello\n');
    const checkBody = expectStatus(await post(router, '/git/check', { projectRoot: root, projectCode: 'olist' }), 200);
    assert.equal(checkBody.ok, true);
    assert.deepEqual(checkBody.blocked, []);
    assert.deepEqual(checkBody.warnings, []);

    // diff（未跟踪文件）
    const diffBody = expectStatus(await post(router, '/git/diff', { projectRoot: root, path: 'docs/readme.md' }), 200);
    assert.equal(diffBody.ok, true);
    assert.ok(String(diffBody.diff).includes('+# hello'));

    // commit
    const commitBody = expectStatus(
      await post(router, '/git/commit', { projectRoot: root, projectCode: 'olist', message: 'add readme', files: ['docs/readme.md'] }),
      200
    );
    assert.equal(commitBody.ok, true, commitBody.error);
    assert.ok(/^[0-9a-f]{40}$/.test(commitBody.hash));
    assert.equal(commitBody.pushed, false);

    // commit-detail
    const detailBody = expectStatus(await post(router, '/git/commit-detail', { projectRoot: root, hash: commitBody.hash }), 200);
    assert.equal(detailBody.ok, true, detailBody.error);
    assert.equal(detailBody.commit.hash, commitBody.hash);
    assert.deepEqual(detailBody.files.map((file: any) => file.path), ['docs/readme.md']);
    assert.deepEqual(detailBody.stats, { additions: 1, deletions: 0, files: 1 });

    // test-connection
    const connBody = expectStatus(await post(router, '/git/test-connection', { repoUrl: remote, branch: 'project/olist' }), 200);
    assert.equal(connBody.ok, true, connBody.error);
    assert.deepEqual(connBody.branches, []);
    assert.equal(connBody.branchExists, false);
    assert.equal(connBody.message, '连接成功，远端共有 0 个分支');

    // push
    const pushBody = expectStatus(await post(router, '/git/push', { projectRoot: root, projectCode: 'olist' }), 200);
    assert.equal(pushBody.ok, true, pushBody.error);
    assert.equal(pushBody.message, '已推送到 origin/project/olist');
    const connAfterPush = expectStatus(await post(router, '/git/test-connection', { repoUrl: remote, branch: 'project/olist' }), 200);
    assert.deepEqual(connAfterPush.branches, ['project/olist']);
    assert.equal(connAfterPush.branchExists, true);

    // pull（无新提交）
    const pullBody = expectStatus(await post(router, '/git/pull', { projectRoot: root, projectCode: 'olist' }), 200);
    assert.equal(pullBody.ok, true, pullBody.error);
    assert.equal(pullBody.updated, false);
  } finally {
    cleanup();
  }
});

test('路径越界拒绝：projectRoot 不在 allowedRoot 下 / 目录名不匹配 → 200 + ok:false 与 error', async () => {
  const { base, allowedRoot, router, projectRoot, cleanup } = setup();
  try {
    const outside = path.join(base, 'outside', 'olist');
    fs.mkdirSync(outside, { recursive: true });

    const statusBody = expectStatus(await post(router, '/git/status', { projectRoot: outside, projectCode: 'olist' }), 200);
    assert.equal(statusBody.ok, false);
    assert.ok(String(statusBody.error).includes('必须位于'));
    assert.equal(statusBody.status.state, 'error');
    assert.equal(statusBody.status.error, statusBody.error);

    const ensureBody = expectStatus(await post(router, '/git/ensure', { projectRoot: outside, projectCode: 'olist' }), 200);
    assert.equal(ensureBody.ok, false);
    assert.equal(ensureBody.action, 'failed');
    assert.equal(ensureBody.status.state, 'error');

    // 与 allowedRoot 相等
    const equalRoot = expectStatus(await post(router, '/git/ensure', { projectRoot: allowedRoot, projectCode: 'dataforge' }), 200);
    assert.equal(equalRoot.ok, false);

    // 目录名 ≠ projectCode
    const mismatch = expectStatus(await post(router, '/git/status', { projectRoot: projectRoot('alpha'), projectCode: 'beta' }), 200);
    assert.equal(mismatch.ok, false);
    assert.ok(String(mismatch.error).includes('项目编码一致'));

    // log / diff / commit-detail 的 projectRoot 同样校验
    const logBody = expectStatus(await post(router, '/git/log', { projectRoot: outside }), 200);
    assert.equal(logBody.ok, false);
    assert.deepEqual(logBody.commits, []);
    const diffBody = expectStatus(await post(router, '/git/diff', { projectRoot: outside }), 200);
    assert.equal(diffBody.ok, false);
    const detailBody = expectStatus(await post(router, '/git/commit-detail', { projectRoot: outside, hash: 'deadbeef' }), 200);
    assert.equal(detailBody.ok, false);
    const traversalDiff = expectStatus(await post(router, '/git/diff', { projectRoot: projectRoot('alpha'), path: '../x' }), 200);
    assert.equal(traversalDiff.ok, false);
  } finally {
    cleanup();
  }
});

test('业务失败统一 200：空提交信息 / 空选择 / 无远端 push / 非法 hash；未捕获异常兜底 500', async () => {
  const { router, projectRoot, cleanup } = setup();
  try {
    const root = projectRoot('biz');
    expectStatus(await post(router, '/git/ensure', { projectRoot: root, projectCode: 'biz' }), 200);

    const blank = expectStatus(await post(router, '/git/commit', { projectRoot: root, projectCode: 'biz', message: '  ' }), 200);
    assert.equal(blank.ok, false);
    assert.equal(blank.error, '提交信息不能为空');

    const none = expectStatus(await post(router, '/git/commit', { projectRoot: root, projectCode: 'biz', message: 'x', files: [] }), 200);
    assert.equal(none.ok, false);
    assert.equal(none.error, '未选择任何文件');

    const push = expectStatus(await post(router, '/git/push', { projectRoot: root, projectCode: 'biz' }), 200);
    assert.equal(push.ok, false);
    assert.equal(push.error, '未配置远端 origin');

    const pull = expectStatus(await post(router, '/git/pull', { projectRoot: root, projectCode: 'biz' }), 200);
    assert.equal(pull.ok, false);
    assert.equal(pull.error, '未配置远端 origin');

    const badHash = expectStatus(await post(router, '/git/commit-detail', { projectRoot: root, hash: 'zzz' }), 200);
    assert.equal(badHash.ok, false);
    assert.ok(String(badHash.error).includes('非法的提交 hash'));

    const badUrl = expectStatus(await post(router, '/git/test-connection', { repoUrl: 'ftp://x/y' }), 200);
    assert.equal(badUrl.ok, false);
    assert.ok(String(badUrl.error).includes('不合法'));

    // 路由层兜底：body getter 抛异常 → 500
    const hostile = {
      get projectRoot(): string {
        throw new Error('boom');
      }
    };
    const crash = await post(router, '/git/status', hostile);
    const crashBody = expectStatus(crash, 500);
    assert.equal(crashBody.ok, false);
    assert.equal(crashBody.error, 'boom');
  } finally {
    cleanup();
  }
});
