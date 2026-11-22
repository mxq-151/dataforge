/**
 * Markdown 文档判定：决定文件浏览器点击后是否走「效果预览 / 编辑」文档视图。
 *
 * 这里只测纯函数，不涉及 Theia / React / Monaco：
 * 判定错一次就会把 .txt / .md 之外的文件塞进 Markdown 视图，或者让 .md 落回纯文本编辑器。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { isMarkdownDocument } from '../src/browser/dataforge/editor/markdown-path';

describe('isMarkdownDocument', () => {
  test('识别 Markdown 扩展名', () => {
    assert.equal(isMarkdownDocument('/proj/docs/README.md'), true);
    assert.equal(isMarkdownDocument('/proj/docs/需求文档.markdown'), true);
    assert.equal(isMarkdownDocument('a.md'), true);
  });

  test('大小写不敏感', () => {
    assert.equal(isMarkdownDocument('/proj/docs/README.MD'), true);
    assert.equal(isMarkdownDocument('/proj/docs/ReadMe.MarkDown'), true);
  });

  test('忽略 query / hash 后缀', () => {
    assert.equal(isMarkdownDocument('/proj/docs/README.md?v=2'), true);
    assert.equal(isMarkdownDocument('/proj/docs/README.md#section-1'), true);
  });

  test('非 Markdown 文件不命中', () => {
    assert.equal(isMarkdownDocument('/proj/docs/README.txt'), false);
    assert.equal(isMarkdownDocument('/proj/src/Main.java'), false);
    assert.equal(isMarkdownDocument('/proj/docs/md'), false);
    assert.equal(isMarkdownDocument('/proj/docs/'), false);
  });

  test('目录名里的点不当作扩展名', () => {
    assert.equal(isMarkdownDocument('/proj/v1.0/README'), false);
    assert.equal(isMarkdownDocument('/proj/v1.0/notes.md'), true);
  });

  test('只认最后一段扩展名', () => {
    assert.equal(isMarkdownDocument('/proj/docs/README.md.bak'), false);
    assert.equal(isMarkdownDocument('/proj/docs/README.bak.md'), true);
  });
});
