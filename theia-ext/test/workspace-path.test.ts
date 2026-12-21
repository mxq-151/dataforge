/**
 * 路径桥 homeUriToPath 单测：Windows 的 Theia URI.path 带前导 `/`（/c:/Users/...），
 * 直接拼进会话目录会导致服务端 fs.mkdirSync 解析成 C:\c:\Users\... 并报 ENOENT。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { homeUriToPath } from '../src/browser/dataforge/bridge/path';
import { buildDeBaseDir } from '../src/browser/dataforge/agent/data-explore-session';
import { joinPath } from '../src/browser/dataforge/utils/pathUtils';

describe('homeUriToPath', () => {
  test('Windows home URI 去掉盘符前导斜杠并大写盘符', () => {
    assert.equal(homeUriToPath('file:///C:/Users/57803'), 'C:/Users/57803');
    assert.equal(homeUriToPath('file:///c%3A/Users/57803'), 'C:/Users/57803');
  });

  test('POSIX home URI 保持原样', () => {
    assert.equal(homeUriToPath('file:///home/alice'), '/home/alice');
    assert.equal(homeUriToPath('file:///Users/alice'), '/Users/alice');
  });

  test('数据探索目录不再出现 /c:/ 前缀（Windows 会话目录可被服务端递归创建）', () => {
    const base = joinPath(homeUriToPath('file:///C:/Users/57803'), '.dataforge');
    const dir = buildDeBaseDir(base, 'admin');
    assert.equal(dir, 'C:/Users/57803/.dataforge/admin/individual');
    assert.equal(dir?.startsWith('/'), false);
  });
});
