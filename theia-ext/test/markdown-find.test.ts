/**
 * Markdown 预览内查找的纯文本索引与字面量匹配。
 * DOM 高亮部分依赖浏览器 CSS Custom Highlight API，这里只测与 DOM 无关的算法。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildFindText, escapeRegExp, findLiteralMatches } from '../src/browser/dataforge/editor/markdown-find';

describe('Markdown 预览内查找', () => {
  test('同一块内的行内文本拼接在一起，块与块之间插入换行', () => {
    const index = buildFindText([
      { text: '运费', block: 'p1' },
      { text: '占比说明', block: 'p1' },
      { text: '下一段', block: 'p2' },
      { text: '', block: 'p2' },
      { text: '单元格', block: 'td1' }
    ]);
    assert.equal(index.text, '运费占比说明\n下一段\n单元格');
    assert.deepEqual(
      index.spans.map(span => [span.start, span.end]),
      [
        [0, 2],
        [2, 6],
        [7, 10],
        [11, 14]
      ]
    );
  });

  test('跨行内节点可以命中，但不会跨段落/单元格误匹配', () => {
    const { text } = buildFindText([
      { text: '运费', block: 'p1' },
      { text: '占比说明', block: 'p1' },
      { text: '下一段', block: 'p2' }
    ]);
    assert.deepEqual(findLiteralMatches(text, '占比', false), [{ start: 2, end: 4 }]);
    assert.deepEqual(findLiteralMatches(text, '说明下一', false), []);
    assert.deepEqual(findLiteralMatches(text, '运费占比说明', false), [{ start: 0, end: 6 }]);
  });

  test('默认忽略大小写，可选区分大小写', () => {
    const text = 'Freight_Ratio 与 freight_ratio';
    assert.deepEqual(findLiteralMatches(text, 'freight_ratio', false), [
      { start: 0, end: 13 },
      { start: 16, end: 29 }
    ]);
    assert.deepEqual(findLiteralMatches(text, 'freight_ratio', true), [{ start: 16, end: 29 }]);
  });

  test('正则特殊字符按字面量匹配，空查询没有命中', () => {
    const text = '100.0 * SUM(x) / (a + b) [v1.2]';
    assert.deepEqual(findLiteralMatches(text, '(a + b)', false), [{ start: 17, end: 24 }]);
    assert.deepEqual(findLiteralMatches(text, 'v1.2', false), [{ start: 26, end: 30 }]);
    assert.equal(escapeRegExp('100.0 * (x)'), '100\\.0 \\* \\(x\\)');
    assert.deepEqual(findLiteralMatches(text, '', false), []);
  });
});
