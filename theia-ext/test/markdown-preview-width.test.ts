/**
 * Markdown 效果预览必须铺满编辑框宽度。
 *
 * 回归点：正文容器曾被限定为 max-width: 880px + margin: 0 auto，
 * 在宽编辑框里会居中收窄，两侧留下大块空白（截图中的现象）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// npm test --prefix theia-ext 的 cwd 是 theia-ext。
const cssPath = path.resolve(process.cwd(), 'src/browser/dataforge/editor/markdown-document.css');

/** 提取单条 CSS 规则的声明体，避免整文件字符串匹配带来的误判。 */
function ruleBody(selector: string): string {
  const css = fs.readFileSync(cssPath, 'utf8');
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  assert.ok(match, `找不到 CSS 规则 ${selector}`);
  return match![1];
}

describe('Markdown 效果预览宽度', () => {
  test('正文容器铺满预览面板，不再固定宽度居中', () => {
    const body = ruleBody('.df-md-doc__markdown');
    assert.match(body, /width:\s*100%\s*;/);
    assert.match(body, /margin:\s*0\s*;/);
    assert.match(body, /box-sizing:\s*border-box\s*;/);
    assert.doesNotMatch(body, /max-width\s*:/);
    assert.doesNotMatch(body, /margin:\s*0\s+auto\s*;/);
  });

  test('预览面板保持可滚动，正文仍保留内边距', () => {
    assert.match(ruleBody('.df-md-doc__pane--preview'), /overflow:\s*auto\s*;/);
    assert.match(ruleBody('.df-md-doc__markdown'), /padding:\s*24px 32px 72px\s*;/);
  });
});

/**
 * 回归点：多列表格曾被压进容器宽度，长文本列被挤成每行 1~2 个字，
 * 单行撑成很高的长柱，短列反而被拉宽。
 */
describe('Markdown 表格列宽与行高', () => {
  test('宽表格按内容展开并横向滚动，不再压缩到面板宽度', () => {
    const table = ruleBody('.df-md-doc__markdown table');
    assert.match(table, /width:\s*max-content\s*;/);
    assert.match(table, /min-width:\s*100%\s*;/);
    assert.match(table, /table-layout:\s*auto\s*;/);
    assert.match(ruleBody('.df-md-doc__table-wrap'), /overflow-x:\s*auto\s*;/);
  });

  test('单元格有列宽上限，长文本在格内折行', () => {
    const body = ruleBody('.df-md-doc__markdown th,\n.df-md-doc__markdown td');
    assert.match(body, /max-width:\s*340px\s*;/);
    assert.match(body, /overflow-wrap:\s*break-word\s*;/);
    assert.match(body, /word-break:\s*normal\s*;/);
  });
});
