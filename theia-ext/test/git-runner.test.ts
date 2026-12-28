/**
 * git-runner 单测：SSH 命令/引号构造、凭据脱敏、版本检测、参数前缀、错误规整与超时。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  GitCommandError,
  GIT_BASE_ARGS,
  buildGitEnv,
  buildGitSshCommand,
  detectGit,
  execGit,
  gitVersion,
  isGitVersionSupported,
  parseGitVersion,
  quoteShellArg,
  redactSecrets,
  requireGit,
  resetGitDetectionCache,
  resolveGitBin,
  summarizeGitErrorText
} from '../src/node/git/git-runner.js';

// 隔离宿主全局 git 配置，保证测试可重复
process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_TERMINAL_PROMPT = '0';
delete process.env.DATAFORGE_GIT_BIN;

function tmpDir(prefix = 'df-git-runner-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExecutableScript(dir: string, name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

test('quoteShellArg：空格、单引号、空串按 POSIX 单引号规则转义', () => {
  assert.equal(quoteShellArg('/Users/a b/key'), "'/Users/a b/key'");
  assert.equal(quoteShellArg("/Users/it's/key"), `'/Users/it'"'"'s/key'`);
  assert.equal(quoteShellArg(''), "''");
  assert.equal(quoteShellArg('plain'), "'plain'");
});

test('buildGitSshCommand：含空格与单引号的私钥路径安全引用，且带 IdentitiesOnly/accept-new/BatchMode', () => {
  const cmd = buildGitSshCommand("/Users/me/My Keys/it's key");
  assert.ok(cmd.startsWith('ssh -i '), cmd);
  assert.ok(cmd.includes(`'/Users/me/My Keys/it'"'"'s key'`), cmd);
  assert.ok(cmd.includes('-o IdentitiesOnly=yes'));
  assert.ok(cmd.includes('-o StrictHostKeyChecking=accept-new'));
  assert.ok(cmd.includes('-o BatchMode=yes'));
  // 路径在引号内原样保留（空格不会被拆成多个参数）
  assert.equal(cmd.includes('ssh -i /Users'), false);
});

test('buildGitEnv：固定 GIT_TERMINAL_PROMPT=0、注入 GIT_SSH_COMMAND / GIT_INDEX_FILE / GIT_LITERAL_PATHSPECS', () => {
  const base = buildGitEnv();
  assert.equal(base.GIT_TERMINAL_PROMPT, '0');
  assert.equal(base.GIT_INDEX_FILE, undefined);
  assert.equal(base.GIT_LITERAL_PATHSPECS, undefined);

  const env = buildGitEnv({
    sshKeyPath: '/tmp/my key/id_rsa',
    indexFile: '/tmp/df-index-1',
    literalPathspecs: true,
    env: { DATAFORGE_TEST_FLAG: '1' }
  });
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GIT_LITERAL_PATHSPECS, '1');
  assert.equal(env.GIT_INDEX_FILE, '/tmp/df-index-1');
  assert.equal(env.DATAFORGE_TEST_FLAG, '1');
  assert.equal(env.GIT_SSH_COMMAND, buildGitSshCommand('/tmp/my key/id_rsa'));
  assert.ok(String(env.GIT_SSH_COMMAND).includes("'/tmp/my key/id_rsa'"));
});

test('redactSecrets：URL 中的 user:pass@ 脱敏为 ***@，普通文本不变', () => {
  assert.equal(
    redactSecrets('fatal: unable to access https://alice:s3cr3t@git.example.com/team/repo.git/'),
    'fatal: unable to access https://***@git.example.com/team/repo.git/'
  );
  assert.equal(
    redactSecrets('https://u:p@a.com/x and ssh://bob:token@host:22/r'),
    'https://***@a.com/x and ssh://***@host:22/r'
  );
  assert.equal(redactSecrets('fatal: could not read from remote repository'), 'fatal: could not read from remote repository');
  assert.equal(redactSecrets('no credentials here: user@host:path'), 'no credentials here: user@host:path');
});

test('summarizeGitErrorText：优先 fatal/error 行，单行且 ≤ 500 字符并脱敏', () => {
  assert.equal(summarizeGitErrorText('To /tmp/remote.git\n ! [rejected] project/x -> project/x\n'), '! [rejected] project/x -> project/x');
  assert.equal(summarizeGitErrorText('hint: x\nfatal: not a git repository\nmore'), 'fatal: not a git repository');
  assert.equal(summarizeGitErrorText('  \n  plain first line  \nsecond'), 'plain first line');
  const long = `fatal: ${'x'.repeat(900)}`;
  const summary = summarizeGitErrorText(long);
  assert.ok(summary.length <= 500);
  assert.equal(summary.includes('\n'), false);
  assert.equal(summarizeGitErrorText('https://u:p@host/r not found'), 'https://***@host/r not found');
});

test('parseGitVersion / isGitVersionSupported：解析版本并判定 ≥ 2.30', () => {
  assert.deepEqual(parseGitVersion('git version 2.50.1 (Apple Git-155)'), { version: '2.50.1', major: 2, minor: 50, patch: 1 });
  assert.deepEqual(parseGitVersion('git version 2.30.0.windows.1'), { version: '2.30.0', major: 2, minor: 30, patch: 0 });
  assert.equal(parseGitVersion('not a version'), undefined);
  assert.equal(isGitVersionSupported({ major: 2, minor: 30 }), true);
  assert.equal(isGitVersionSupported({ major: 2, minor: 29 }), false);
  assert.equal(isGitVersionSupported({ major: 3, minor: 0 }), true);
  assert.equal(isGitVersionSupported({ major: 1, minor: 99 }), false);
});

test('detectGit / requireGit：真实 git 可用且 ≥ 2.30，结果缓存', async () => {
  resetGitDetectionCache();
  const detection = await detectGit();
  assert.equal(detection.available, true, `检测失败: ${detection.reason ?? ''}`);
  assert.ok(detection.version && /^\d+\.\d+/.test(detection.version));
  assert.equal(await gitVersion(), detection.version);
  const required = await requireGit();
  assert.equal(required.version, detection.version);
  // 缓存命中：返回同一个 Promise
  assert.equal(detectGit(), detectGit());
});

test('detectGit / requireGit：缺失可执行文件与版本过低（伪造 git 脚本）给出明确中文错误', async () => {
  const dir = tmpDir();
  try {
    const missing = await detectGit({ gitBin: path.join(dir, 'no-such-git') });
    assert.equal(missing.available, false);
    assert.ok(missing.reason);
    await assert.rejects(() => requireGit({ gitBin: path.join(dir, 'no-such-git') }), /未检测到 git 命令（要求 2\.30 及以上）/);

    const oldGit = makeExecutableScript(dir, 'old-git', '#!/bin/sh\necho "git version 2.20.1"\n');
    const old = await detectGit({ gitBin: oldGit });
    assert.equal(old.available, false);
    assert.equal(old.version, '2.20.1');
    assert.ok(old.reason?.includes('2.20.1'));
    await assert.rejects(() => requireGit({ gitBin: oldGit }), /未检测到 git 命令（要求 2\.30 及以上）/);
    assert.equal(await gitVersion({ gitBin: oldGit }), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveGitBin：显式参数优先，其次 DATAFORGE_GIT_BIN，否则 git', () => {
  const previous = process.env.DATAFORGE_GIT_BIN;
  try {
    delete process.env.DATAFORGE_GIT_BIN;
    assert.equal(resolveGitBin(), 'git');
    assert.equal(resolveGitBin('/opt/git'), '/opt/git');
    process.env.DATAFORGE_GIT_BIN = '/custom/git';
    assert.equal(resolveGitBin(), '/custom/git');
    assert.equal(resolveGitBin('/opt/git'), '/opt/git');
  } finally {
    if (previous === undefined) {
      delete process.env.DATAFORGE_GIT_BIN;
    } else {
      process.env.DATAFORGE_GIT_BIN = previous;
    }
  }
});

test('execGit：默认参数前缀含 -c protocol.ext.allow=never，且不经 shell（参数原样传递）', async () => {
  const dir = tmpDir();
  try {
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const logFile = path.join(dir, 'args.log');
    const wrapper = makeExecutableScript(
      dir,
      'git-wrapper',
      `#!/bin/sh\n: > "\${FAKE_GIT_LOG}"\nfor a in "$@"; do printf '%s\\n' "$a" >> "\${FAKE_GIT_LOG}"; done\nexec ${JSON.stringify(realGit)} "$@"\n`
    );
    const result = await execGit(['version'], {
      gitBin: wrapper,
      env: { FAKE_GIT_LOG: logFile }
    });
    assert.match(result.stdout, /git version \d+\.\d+/);
    const args = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(args.slice(0, GIT_BASE_ARGS.length), [...GIT_BASE_ARGS]);
    assert.deepEqual(args.slice(GIT_BASE_ARGS.length), ['version']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execGit：失败抛 GitCommandError（含 stderr/stdout/exitCode/args，message 单行 ≤ 500 且取 stderr）', async () => {
  const dir = tmpDir();
  try {
    await assert.rejects(
      () => execGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir }),
      (error: unknown) => {
        assert.ok(error instanceof GitCommandError);
        assert.equal(error.exitCode, 128);
        assert.ok(error.stderr.length > 0);
        assert.ok(error.message.length > 0 && error.message.length <= 500);
        assert.equal(error.message.includes('\n'), false);
        assert.ok(error.args.includes('rev-parse'));
        assert.ok(error.args.includes('protocol.ext.allow=never'));
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execGit：超时用 SIGKILL 终止并标记 timedOut', async () => {
  const started = Date.now();
  await assert.rejects(
    () =>
      execGit(['-c', 'alias.sleepy=!sleep 1', 'sleepy'], {
        timeoutMs: 150
      }),
    (error: unknown) => {
      assert.ok(error instanceof GitCommandError);
      assert.equal(error.timedOut, true);
      assert.ok(error.message.includes('超时'), error.message);
      return true;
    }
  );
  // 即使子进程未立即释放管道，也不应拖到整个 1s 之后太多
  assert.ok(Date.now() - started < 4000);
});
