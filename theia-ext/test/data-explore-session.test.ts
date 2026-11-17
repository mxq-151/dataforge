/**
 * 数据探索会话目录计算（hooks/opencode/dataExploreSessionService）单测。
 *
 * 只覆盖纯函数部分：buildDeBaseDir 的路径拼装与缺失参数兜底、默认 SQL 内容常量。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { DE_DEFAULT_SQL, buildDeBaseDir } from '../src/browser/dataforge/hooks/opencode/dataExploreSessionService';

describe('buildDeBaseDir', () => {
  test('baseWorkspace / username 都存在时拼成 <ws>/<user>/individual', () => {
    assert.equal(buildDeBaseDir('/ws', 'alice'), '/ws/alice/individual');
    assert.equal(buildDeBaseDir('/ws/demo', 'bob'), '/ws/demo/bob/individual');
  });

  test('路径末尾分隔符被归一化（不多出空段）', () => {
    assert.equal(buildDeBaseDir('/ws/', 'alice'), '/ws/alice/individual');
    assert.equal(buildDeBaseDir('/ws///', 'alice'), '/ws/alice/individual');
  });

  test('Windows 反斜杠统一转换为正斜杠', () => {
    assert.equal(buildDeBaseDir('C:\\ws', 'alice'), 'C:/ws/alice/individual');
  });

  test('缺少 baseWorkspace 或 username（含空串）时返回 null', () => {
    assert.equal(buildDeBaseDir(undefined, 'alice'), null);
    assert.equal(buildDeBaseDir('', 'alice'), null);
    assert.equal(buildDeBaseDir('/ws', undefined), null);
    assert.equal(buildDeBaseDir('/ws', ''), null);
    assert.equal(buildDeBaseDir(undefined, undefined), null);
  });

  test('默认 SQL 内容为可直接编辑的注释行', () => {
    assert.equal(DE_DEFAULT_SQL, '-- 输入 SQL 查询语句\n');
  });
});
