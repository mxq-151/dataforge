/**
 * 文件浏览器条目屏蔽的单测（纯逻辑）。
 *
 * 覆盖：.metals / .bloop 目录隐藏、同名文件不隐藏、其余点开头条目与普通目录照常展示。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { HIDDEN_DIR_NAMES, isHiddenEntry } from '../src/browser/dataforge/explorer/tree-visibility';

describe('文件浏览器条目屏蔽', () => {
  test('屏蔽名单只有 .metals 与 .bloop', () => {
    assert.deepEqual([...HIDDEN_DIR_NAMES].sort(), ['.bloop', '.metals']);
  });

  test('.metals / .bloop 目录不展示', () => {
    assert.equal(isHiddenEntry('.metals', true), true);
    assert.equal(isHiddenEntry('.bloop', true), true);
  });

  test('同名文件不隐藏（只按目录判定）', () => {
    assert.equal(isHiddenEntry('.metals', false), false);
    assert.equal(isHiddenEntry('.bloop', false), false);
  });

  test('其余点开头条目与普通目录照常展示', () => {
    assert.equal(isHiddenEntry('.gitignore', false), false);
    assert.equal(isHiddenEntry('.env', false), false);
    assert.equal(isHiddenEntry('.git', true), false);
    assert.equal(isHiddenEntry('src', true), false);
    assert.equal(isHiddenEntry('metals', true), false);
  });

  test('名字按原样精确匹配（不忽略大小写）', () => {
    assert.equal(isHiddenEntry('.Metals', true), false);
  });
});
