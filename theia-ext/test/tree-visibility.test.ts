/**
 * 文件浏览器条目屏蔽的单测（纯逻辑）。
 *
 * 覆盖：语言服务 / 工作区缓存目录隐藏，项目根下 sandbox 与旧版 etl 隐藏、
 * 非根层同名目录照常展示、同名文件不隐藏、其余点开头条目与普通目录照常展示。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { HIDDEN_DIR_NAMES, HIDDEN_ROOT_DIR_NAMES, isHiddenEntry } from '../src/browser/dataforge/explorer/tree-visibility';

describe('文件浏览器条目屏蔽', () => {
  test('全局屏蔽名单只包含语言服务与工作区内部缓存目录', () => {
    assert.deepEqual([...HIDDEN_DIR_NAMES].sort(), ['.bloop', '.metals', '.ontology-cache', '.schema-cache', '.semspec-cache', '.vds']);
  });

  test('根级屏蔽名单为 sandbox 与旧版 etl', () => {
    assert.deepEqual([...HIDDEN_ROOT_DIR_NAMES].sort(), ['etl', 'sandbox']);
  });

  test('.metals / .bloop 与内部缓存目录不展示', () => {
    for (const name of ['.metals', '.bloop', '.vds', '.semspec-cache', '.schema-cache', '.ontology-cache']) {
      assert.equal(isHiddenEntry(name, true), true, name);
    }
  });

  test('根下的 sandbox 与 etl 不展示，非根层同名目录照常展示', () => {
    assert.equal(isHiddenEntry('sandbox', true, true), true);
    assert.equal(isHiddenEntry('etl', true, true), true);
    assert.equal(isHiddenEntry('sandbox', true), false);
    assert.equal(isHiddenEntry('sandbox', true, false), false);
    assert.equal(isHiddenEntry('etl', true), false);
    assert.equal(isHiddenEntry('etl', true, false), false);
  });

  test('同名文件不隐藏（只按目录判定）', () => {
    assert.equal(isHiddenEntry('.metals', false, true), false);
    assert.equal(isHiddenEntry('.vds', false, true), false);
    assert.equal(isHiddenEntry('sandbox', false, true), false);
    assert.equal(isHiddenEntry('etl', false, true), false);
  });

  test('其余点开头条目与普通目录照常展示', () => {
    assert.equal(isHiddenEntry('.gitignore', false), false);
    assert.equal(isHiddenEntry('.env', false), false);
    assert.equal(isHiddenEntry('.git', true), false);
    assert.equal(isHiddenEntry('src', true), false);
    assert.equal(isHiddenEntry('metals', true), false);
    assert.equal(isHiddenEntry('sql', true, true), false);
    assert.equal(isHiddenEntry('docs', true, true), false);
  });

  test('名字按原样精确匹配（不忽略大小写）', () => {
    assert.equal(isHiddenEntry('.Metals', true), false);
    assert.equal(isHiddenEntry('.VDS', true), false);
    assert.equal(isHiddenEntry('ETL', true, true), false);
  });
});
