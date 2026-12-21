/**
 * repo-root 解析回归：opencode 二进制「未找到可执行文件」的根因是
 * electron bundle（electron-app/lib/backend/main.js，ESM）里固定层数向上跳转
 * 会落到用户家目录。两种布局都必须解析到仓库根，打包环境返回 null。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findRepoRoot, moduleDir } from '../src/node/repo-root.js';

function makeRepoLayout(root: string): void {
  fs.mkdirSync(path.join(root, 'electron-app', 'lib', 'backend'), { recursive: true });
  fs.mkdirSync(path.join(root, 'theia-ext', 'lib', 'node', 'agent', 'engines'), { recursive: true });
}

test('findRepoRoot：tsc 布局与 electron bundle 布局都解析到仓库根', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-reporoot-'));
  const noRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'dataforge-norepo-'));
  try {
    makeRepoLayout(root);
    assert.equal(findRepoRoot(path.join(root, 'theia-ext', 'lib', 'node', 'agent', 'engines')), root);
    assert.equal(findRepoRoot(path.join(root, 'electron-app', 'lib', 'backend')), root);
    assert.equal(findRepoRoot(root), root);
    // 祖先链上没有 electron-app 时返回 null，不乱跳层数（noRepo 与 root 互不为祖先）
    assert.equal(findRepoRoot(path.join(noRepo, 'deep', 'deeper')), null);
    assert.equal(findRepoRoot(null), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(noRepo, { recursive: true, force: true });
  }
});

test('findRepoRoot：真实仓库的 bundle 目录解析到仓库根', () => {
  const repo = path.resolve(process.cwd(), '..');
  const bundleDir = path.join(repo, 'electron-app', 'lib', 'backend');
  if (!fs.existsSync(bundleDir)) {
    return; // 未构建过 electron-app 时跳过
  }
  assert.equal(findRepoRoot(bundleDir), repo);
});

test('moduleDir：CJS bundle 没有 import.meta 时返回 null 而不是抛错', () => {
  // 测试本身跑在 esbuild CJS bundle 里，import.meta 被替换成空对象。
  assert.equal(moduleDir((import.meta as { url?: string }).url), null);
  // 用 pathToFileURL 构造平台合法的 file URL（Windows 的 file:///tmp 无盘符会抛错）。
  const fakeMod = path.join(process.cwd(), 'tmp', 'fake', 'dir', 'mod.js');
  const fakeUrl = pathToFileURL(fakeMod).href;
  assert.equal(moduleDir(fakeUrl), path.dirname(fakeMod));
  assert.equal(moduleDir(undefined), null);
});
