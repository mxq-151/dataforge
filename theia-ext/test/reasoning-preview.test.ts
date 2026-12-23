/**
 * 思考行折叠摘要：决定折叠状态下标题栏里展示的那行文本。
 *
 * 这里只测纯函数：旧实现会把 snake_case 标识符里的下划线当 Markdown 删掉、
 * 按固定字符数硬截断，标题看起来就是一堆糊在一起的半截英文。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  cleanReasoningLine,
  reasoningPreview,
  truncateReasoningPreview
} from '../src/browser/dataforge/components/ai/parts/reasoningPreview';
import { reasoningHeading } from '../src/browser/dataforge/components/ai/timeline/projection';

describe('cleanReasoningLine', () => {
  test('保留下划线标识符，不把 snake_case 压成连写的怪词', () => {
    assert.equal(
      cleanReasoningLine('So call `data_table_context` for dwd_olist_review_fact_d only'),
      'So call data_table_context for dwd_olist_review_fact_d only'
    );
    assert.equal(cleanReasoningLine('check user_id and order_id'), 'check user_id and order_id');
  });

  test('剥离成对强调标记，但保留算式中的 *', () => {
    assert.equal(
      cleanReasoningLine('**Step 1** check `a_b` and _maybe_ 2 * 3 * 4'),
      'Step 1 check a_b and maybe 2 * 3 * 4'
    );
  });

  test('去掉行首标题、列表和链接语法', () => {
    assert.equal(cleanReasoningLine('### Next step'), 'Next step');
    assert.equal(cleanReasoningLine('- 查看 [文档](https://example.com)'), '查看 文档');
    assert.equal(cleanReasoningLine('1. First item'), 'First item');
  });
});

describe('reasoningHeading', () => {
  test('标题里的下划线标识符保持原样', () => {
    assert.equal(reasoningHeading('## Check dwd_olist_review_fact_d\nmore text'), 'Check dwd_olist_review_fact_d');
  });
});

describe('truncateReasoningPreview', () => {
  test('不足上限时原样返回', () => {
    assert.equal(truncateReasoningPreview('short text'), 'short text');
  });

  test('超长时在词边界截断并补省略号', () => {
    const preview = truncateReasoningPreview(
      'So call data_table_context for dwd_olist_review_fact_d only (plus maybe ADS/DWS for 降层 proof already?)'
    );
    assert.ok(preview.endsWith('…'));
    assert.ok(preview.length <= 96);
    assert.ok(!/ [a-z]{1,3}…$/.test(preview), `不应把英文单词截成半截: ${preview}`);
  });
});

describe('reasoningPreview', () => {
  test('流式时取最近完成的一行，完成后取最后一行', () => {
    assert.equal(reasoningPreview('line one\nline two', true), 'line one');
    assert.equal(reasoningPreview('line one\nline two', false), 'line two');
  });

  test('跳过代码围栏与表格分隔行', () => {
    assert.equal(reasoningPreview('Plan\n| --- | --- |\n```json\n{"a":1}\n```', false), '{"a":1}');
  });
});
