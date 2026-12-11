/**
 * 问数答案自检单测：结论句「合计」与表格数值一致性（Q4 回归）+ 口径静默收窄（Q2 回归）。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { checkQaAnswer, parseMarkdownTables, toNumber } from '../src/browser/dataforge/components/ai/qa/qaSelfCheck';

const Q4_CONCLUSION = [
  '按「订单状态 × 商品品类」共得到 **279 组**结果（7 种订单状态 × 约 70 个品类）。核心数值如下（全量数据，未限时间）：',
  '',
  '| 订单状态 | 订单数 | 商品件数 | 平均每单件数 | 平均商品单价( BRL ) |',
  '|---|---|---|---|---|',
  '| delivered 已送达 | 96,478 | 110,197 | **1.14** | **119.98** |',
  '| shipped 已发货 | 1,106 | 1,185 | 1.07 | 127.20 |',
  '| canceled 已取消 | 461 | 542 | 1.18 | 175.71 |',
  '| invoiced 已开票 | 312 | 359 | 1.15 | 171.38 |',
  '| processing 处理中 | 301 | 357 | 1.19 | 169.30 |',
  '| unavailable 不可售 | 6 | 7 | 1.17 | 286.81 |',
  '| approved 已批准 | 2 | 3 | 1.50 | 69.87 |',
  '',
  '- **已送达订单总体：平均 1.14 件/单，平均单价 119.98 BRL**（合计 98,666 单 / 112,650 件）。'
].join('\n');

const CONSISTENT_CONCLUSION = [
  '| 订单状态 | 订单数 | 商品件数 |',
  '|---|---|---|',
  '| delivered 已送达 | 96,478 | 110,197 |',
  '| shipped 已发货 | 1,106 | 1,185 |',
  '',
  '- 已送达订单合计 96,478 单 / 110,197 件。'
].join('\n');

describe('checkQaAnswer：结论与表格数值自检', () => {
  test('识别「全量合计挂在某一行名下」（Q4）', () => {
    const issues = checkQaAnswer({
      conclusion: Q4_CONCLUSION,
      sql: 'select 1',
      assumptions: [],
      caliberOptions: []
    });
    const target = issues.find(issue => issue.code === 'conclusion-total-row-mismatch');
    assert.ok(target, '应提示结论合计与行值不一致');
    assert.match(target.message, /delivered/);
    assert.match(target.message, /98,666/);
  });

  test('一致的结论句不产生误报', () => {
    const issues = checkQaAnswer({
      conclusion: CONSISTENT_CONCLUSION,
      sql: 'select 1',
      assumptions: [],
      caliberOptions: []
    });
    assert.equal(issues.filter(issue => issue.code === 'conclusion-total-row-mismatch').length, 0);
  });

  test('SQL 剔除取消单但未声明口径（Q2）时提示', () => {
    const issues = checkQaAnswer({
      conclusion: '| 月份 | 复购率 |\n|---|---|\n| 2017-08 | 1.79% |',
      sql: "select * from orders where order_status not in ('canceled','unavailable')",
      assumptions: ['已剔除取消与不可用订单'],
      caliberOptions: []
    });
    assert.ok(issues.some(issue => issue.code === 'caliber-silent-narrowing'));
    const disclosed = checkQaAnswer({
      conclusion: '| 月份 | 复购率 |\n|---|---|\n| 2017-08 | 1.79% |',
      sql: "select * from orders where order_status not in ('canceled','unavailable')",
      assumptions: ['已剔除取消与不可用订单'],
      caliberOptions: [{ role: 'primary', text: '剔除' }, { role: 'alternative', text: '含全部' }]
    });
    assert.equal(disclosed.some(issue => issue.code === 'caliber-silent-narrowing'), false);
  });

  test('表格与数字解析工具', () => {
    const tables = parseMarkdownTables('| a | b |\n|---|---|\n| 1 | x |');
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0].header, ['a', 'b']);
    assert.deepEqual(tables[0].rows, [['1', 'x']]);
    assert.equal(toNumber('1,441,248.07'), 1441248.07);
    assert.equal(toNumber('12.5%'), 12.5);
    assert.equal(toNumber('delivered'), null);
  });
});
