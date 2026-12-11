/**
 * 问数结果卡纯逻辑单测：六段答案解析 + S0~S9 阶段进度。
 *
 * 重点回归：
 * - 口径来源 assetId / queryId / publishVersion 能被回显；
 * - 截断与敏感列掩码必须被解析成独立提示，而不是只留在正文；
 * - 阶段进度来自 qa-* 工具 part，缺失/失败/运行中要如实反映。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildQaStageProgress,
  hasQaToolParts,
  isQaAnswerMarkdown,
  isQaToolPart,
  parseQaAnswerMarkdown,
  parseSensitiveColumns,
  stripCodeFence
} from '../src/browser/dataforge/components/ai/qa/qaResult';

const ANSWER_MARKDOWN = [
  '## 结论',
  '本次查询返回 gmv = 1234.50（共 200 行）。',
  '',
  '## 口径',
  '指标：销售额（gmv）',
  '口径原文：支付金额按订单日期汇总',
  '来源 assetId：metric-sales-gmv',
  '',
  '## SQL',
  '```sql',
  'SELECT region, SUM(pay_amount) AS gmv',
  'FROM dw.orders',
  'WHERE dt BETWEEN \'2026-11-02\' AND \'2026-12-02\'',
  'GROUP BY region',
  'LIMIT 200',
  '```',
  '',
  '## 数据范围',
  '时间窗：2026-11-02 ~ 2026-12-02（dt）',
  '过滤条件：无',
  '行数：200（已截断）',
  'queryId：run-qa-q1',
  'publishVersion：9；schemaVersion：bs-9',
  '',
  '## 假设与限制',
  '- 结果达到行数上限（200），只代表前 200 行',
  '- 敏感列已由后端掩码：phone、id_card',
  '',
  '## 可继续追问',
  '1. 按「region」继续拆分看贡献',
  '2. 对比上一个时间窗，看同比/环比变化',
  '',
  '> 以上结果仅供参考，请下钻核对后再作为结论使用。',
  '',
  '（口径来源：metric-sales-gmv；queryId：run-qa-q1）'
].join('\n');

function toolPart(tool: string, status: string): any {
  return { type: 'tool', tool, state: { status, input: {}, output: status === 'completed' ? '{}' : undefined } };
}

describe('parseQaAnswerMarkdown：固定六段答案', () => {
  test('解析六段、SQL、元信息与列表', () => {
    const answer = parseQaAnswerMarkdown(ANSWER_MARKDOWN);
    assert.ok(answer, '应识别为问数六段答案');
    assert.match(answer.conclusion, /gmv = 1234\.50/);
    assert.match(answer.caliber, /支付金额按订单日期汇总/);
    assert.match(answer.sql, /^SELECT region/);
    assert.doesNotMatch(answer.sql, /```/);
    assert.equal(answer.rowCount, 200);
    assert.equal(answer.truncated, true);
    assert.deepEqual(answer.sensitiveColumns, ['phone', 'id_card']);
    assert.equal(answer.metricAssetId, 'metric-sales-gmv');
    assert.equal(answer.queryId, 'run-qa-q1');
    assert.equal(answer.publishVersion, '9');
    assert.equal(answer.schemaVersion, 'bs-9');
    assert.equal(answer.assumptions.length, 2);
    assert.equal(answer.followUps.length, 2);
    assert.match(answer.disclaimer ?? '', /仅供参考/);
    assert.equal(answer.orderedSections.length, 6);
  });

  test('非六段答案的普通 Markdown 不误判', () => {
    assert.equal(parseQaAnswerMarkdown('## 结论\n随便说说'), null);
    assert.equal(parseQaAnswerMarkdown('## 结论\n有结论\n\n## 口径\n有口径'), null);
    assert.equal(parseQaAnswerMarkdown(''), null);
    assert.equal(parseQaAnswerMarkdown(null), null);
    assert.equal(isQaAnswerMarkdown('普通回答'), false);
    assert.equal(isQaAnswerMarkdown(ANSWER_MARKDOWN), true);
  });

  test('非截断结果不产生截断提示', () => {
    const answer = parseQaAnswerMarkdown(ANSWER_MARKDOWN.replace('（已截断）', '').replace('200 行', '12 行'));
    assert.ok(answer);
    assert.equal(answer.truncated, false);
  });
});

describe('截断与敏感列解析', () => {
  test('stripCodeFence 只去掉围栏，不破坏 SQL', () => {
    assert.equal(stripCodeFence('```sql\nSELECT 1\n```'), 'SELECT 1');
    assert.equal(stripCodeFence('SELECT 2'), 'SELECT 2');
  });

  test('敏感列支持多种分隔符且去重', () => {
    assert.deepEqual(parseSensitiveColumns('敏感列已由后端掩码：phone、phone, id_card / email。'), [
      'phone',
      'id_card',
      'email'
    ]);
    assert.deepEqual(parseSensitiveColumns('没有掩码'), []);
  });
});

describe('buildQaStageProgress：S0~S9 阶段进度', () => {
  test('识别问数工具 part（用于 live 进度条与结果卡）', () => {
    assert.equal(isQaToolPart(toolPart('qa-run', 'running')), true);
    assert.equal(isQaToolPart(toolPart('bash', 'running')), false);
    assert.equal(hasQaToolParts([toolPart('read', 'completed'), toolPart('qa-scope', 'completed')]), true);
    assert.equal(hasQaToolParts([toolPart('read', 'completed')]), false);
    assert.equal(hasQaToolParts(undefined), false);
  });

  test('全链路完成：S0~S9 全部 done', () => {
    const tools = [
      'qa-scope',
      'qa-retrieve',
      'qa-resolve',
      'qa-reason',
      'qa-plan',
      'qa-sql',
      'qa-validate',
      'qa-run',
      'qa-answer'
    ];
    const progress = buildQaStageProgress(tools.map(tool => toolPart(tool, 'completed')));
    assert.equal(progress.length, 10);
    assert.deepEqual(progress.map(item => item.code), ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9']);
    assert.ok(progress.every(item => item.status === 'done'));
  });

  test('执行中：已跑完的阶段 done，当前 running，未来阶段 pending', () => {
    const progress = buildQaStageProgress([
      toolPart('qa-scope', 'completed'),
      toolPart('qa-retrieve', 'completed'),
      toolPart('qa-resolve', 'completed'),
      toolPart('qa-reason', 'running')
    ]);
    assert.deepEqual(
      progress.map(item => item.status),
      ['done', 'done', 'done', 'running', 'pending', 'pending', 'pending', 'pending', 'pending', 'pending']
    );
  });

  test('失败阶段为 error；qa-answer 完成后缺失阶段记为 skipped', () => {
    const progress = buildQaStageProgress([
      toolPart('qa-scope', 'completed'),
      toolPart('qa-retrieve', 'error'),
      toolPart('qa-answer', 'completed')
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S0'), 'done');
    assert.equal(byCode.get('S1'), 'error');
    assert.equal(byCode.get('S2'), 'skipped');
    assert.equal(byCode.get('S8'), 'done');
    assert.equal(byCode.get('S9'), 'done');
  });

  test('qa-answer 运行中：S8 running，S9 pending', () => {
    const progress = buildQaStageProgress([toolPart('qa-answer', 'running')]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S8'), 'running');
    assert.equal(byCode.get('S9'), 'pending');
  });

  test('data 模式：data_* 工具点亮对应阶段，执行完成后 S9 记 skipped', () => {
    const progress = buildQaStageProgress([
      toolPart('data_search_ontology', 'completed'),
      toolPart('data_validate_sql', 'completed'),
      toolPart('data_run_sql', 'completed')
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S1'), 'done');
    assert.equal(byCode.get('S6'), 'done');
    assert.equal(byCode.get('S7'), 'done');
    assert.equal(byCode.get('S9'), 'skipped');
    assert.equal(isQaToolPart(toolPart('data_run_sql', 'completed')), true);
  });

  test('空 parts 不抛异常', () => {
    assert.equal(buildQaStageProgress(undefined).length, 10);
    assert.ok(buildQaStageProgress([]).every(item => item.status === 'pending'));
  });
});
