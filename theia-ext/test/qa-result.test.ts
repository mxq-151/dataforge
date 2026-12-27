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
  extractExecutedSql,
  extractPinnedScope,
  hasQaAnswerHeadings,
  hasQaToolParts,
  isQaAnswerMarkdown,
  isQaToolPart,
  parseCaliberOptions,
  parseQaAnswerMarkdown,
  parseSensitiveColumns,
  shouldParseQaSettled,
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

function toolPart(
  tool: string,
  status: string,
  extra?: { input?: Record<string, unknown>; output?: string }
): any {
  return {
    type: 'tool',
    tool,
    state: {
      status,
      input: extra?.input ?? {},
      output: extra?.output ?? (status === 'completed' ? '{}' : undefined)
    }
  };
}

/** data_search_semspec 的真实输出形态：ok + data（publishVersion / datasource 由后端 meta 合入）。 */
function searchOutput(data: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, data });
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

  test('标题被模型粘在上一句末尾时仍能解析（Q4 首跑回归）', () => {
    const glued = [
      '我先检索语义规约，确认三张表以及字段命名。语义规约已返回 publishVersion=2（stale=false）。',
      '执行成功（279 行）。我再跑一个按状态的汇总口径，便于在结论给了明确数值。## 结论',
      '',
      '共 279 组。',
      '## 口径',
      '- 主口径：不含取消单 —— 96,478 单',
      '- 备选口径：含全部状态 —— 98,666 单',
      '## SQL',
      '```sql',
      'SELECT 1',
      '```',
      '## 数据范围',
      '行数：279',
      '## 假设与限制',
      '- 无',
      '## 可继续追问',
      '- 无'
    ].join('\n');
    const answer = parseQaAnswerMarkdown(glued);
    assert.ok(answer, '粘连标题应被补行后解析成六段答案');
    assert.match(answer.conclusion, /共 279 组/);
    assert.equal(answer.caliberOptions.length, 2);
    assert.equal(answer.caliberOptions[1].role, 'alternative');
    assert.equal(hasQaAnswerHeadings(glued), true);
  });

  test('标题两侧加粗也能解析', () => {
    const bold = ANSWER_MARKDOWN.replace('## 结论', '## **结论**').replace('## 口径', '## **口径**');
    assert.ok(parseQaAnswerMarkdown(bold));
  });

  test('口径声明与主/备口径条目可被解析（建议 2）', () => {
    const withCaliber = [
      '## 结论',
      '口径选择：剔除 canceled/unavailable；备选口径：含全部订单',
      '主口径复购率 1.79%，备选口径复购率 1.82%。',
      '',
      '## 口径',
      '- 主口径：剔除 canceled/unavailable —— 活跃客户 94,990',
      '- 备选口径：含全部状态 —— 活跃客户 96,096',
      '- 表：olist_ods.olist_orders',
      '',
      '## SQL',
      '```sql',
      'SELECT 1',
      '```',
      '',
      '## 数据范围',
      '行数：24',
      '',
      '## 假设与限制',
      '- 无',
      '',
      '## 可继续追问',
      '- 无'
    ].join('\n');
    const answer = parseQaAnswerMarkdown(withCaliber);
    assert.ok(answer);
    assert.equal(answer.caliberDeclaration, '剔除 canceled/unavailable；备选口径：含全部订单');
    assert.deepEqual(answer.caliberOptions.map(item => item.role), ['primary', 'alternative']);
    assert.match(answer.caliberOptions[0].text, /94,990/);
    assert.deepEqual(parseCaliberOptions('- 主口径：A —— 1\n- 备选口径：无'), [{ role: 'primary', text: 'A —— 1' }]);
  });

  test('六段骨架 + 文本稳定才允许兜底解析', () => {
    assert.equal(shouldParseQaSettled(ANSWER_MARKDOWN, 0), false);
    assert.equal(shouldParseQaSettled(ANSWER_MARKDOWN, 5000), true);
    assert.equal(shouldParseQaSettled('## 结论\n还没写完', 5000), false);
    assert.equal(hasQaAnswerHeadings('普通回答'), false);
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
      toolPart('data_search_semspec', 'completed'),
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

  test('data_reason_semspec 点亮 S3 推理阶段，但不能代替检索完成 S0 钉版', () => {
    const progress = buildQaStageProgress([
      toolPart('data_reason_semspec', 'completed', {
        input: { intent: 'metric-lineage', seeds: ['metric:m17'] },
        output: JSON.stringify({ ok: true, data: { publishVersion: 2, inferences: [] } })
      }),
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S3'), 'done');
    assert.equal(byCode.get('S0'), 'skipped');
    assert.equal(isQaToolPart(toolPart('data_reason_semspec', 'completed')), true);
  });

  test('data_query_graph 也可点亮 S3 图核查阶段', () => {
    const progress = buildQaStageProgress([
      toolPart('data_query_graph', 'completed', {
        input: { template: 'source-existence-check', keywords: ['退货'] },
        output: JSON.stringify({ ok: true, data: { publishVersion: 2, rows: [] } })
      }),
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S3'), 'done');
    assert.equal(isQaToolPart(toolPart('data_query_graph', 'completed')), true);
  });

  test('模型跳过 data_validate_sql 时，data_run_sql 的内置校验同样点亮 S6（建议 1）', () => {
    const progress = buildQaStageProgress([
      toolPart('data_search_semspec', 'completed'),
      toolPart('data_run_sql', 'completed')
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S6'), 'done');
    assert.equal(byCode.get('S7'), 'done');
  });

  test('空 parts 不抛异常', () => {
    assert.equal(buildQaStageProgress(undefined).length, 10);
    assert.ok(buildQaStageProgress([]).every(item => item.status === 'pending'));
  });

  test('元信息：版本号只接受版本形态，散文里的数量不当版本', () => {
    const prose = [
      '## 结论',
      '共 96,096 人。',
      '',
      '## 口径',
      '口径原文：customer_unique_id 去重',
      '',
      '## SQL',
      '```sql',
      'SELECT COUNT(DISTINCT customer_unique_id) FROM dw.customers',
      '```',
      '',
      '## 数据范围',
      '表/字段/过滤/publishVersion：使用 olist_customers（99,441 行，主键 customer_id）',
      '',
      '## 假设与限制',
      '- 无',
      '',
      '## 可继续追问',
      '1. 按州拆分'
    ].join('\n');
    const answer = parseQaAnswerMarkdown(prose);
    // 散文形态读不到版本 → 交给 S0 产物（检索 meta）兜底，而不是误显示 99。
    assert.equal(answer?.publishVersion, undefined);

    const explicit = prose.replace('publishVersion：使用 olist_customers（99,441 行，主键 customer_id）', 'publishVersion=2（当前版本，stale=false）');
    assert.equal(parseQaAnswerMarkdown(explicit)?.publishVersion, '2');
  });

  test('S0：检索 meta 带 publishVersion 才点亮，并展示钉的版本与数据源', () => {
    const parts = [
      toolPart('data_search_semspec', 'completed', {
        output: searchOutput({ publishVersion: 2, datasource: 'kyuubi_datasource' })
      }),
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })
    ];
    const progress = buildQaStageProgress(parts);
    const s0 = progress.find(item => item.code === 'S0');
    assert.equal(s0?.status, 'done');
    assert.match(s0?.detail ?? '', /publishVersion=2/);
    assert.match(s0?.detail ?? '', /kyuubi_datasource/);
    assert.deepEqual(extractPinnedScope(parts), { publishVersion: 2, datasource: 'kyuubi_datasource' });
  });

  test('S0：检索 meta 缺 publishVersion 时保持未完成，不按工具名点亮', () => {
    const parts = [
      toolPart('data_search_semspec', 'completed', { output: searchOutput({ hits: [] }) }),
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })
    ];
    const progress = buildQaStageProgress(parts);
    const s0 = progress.find(item => item.code === 'S0');
    assert.equal(s0?.status, 'skipped');
    assert.match(s0?.detail ?? '', /缺少 publishVersion/);
    assert.equal(extractPinnedScope(parts), null);
  });

  test('S0：检索未发生时保持未完成', () => {
    const progress = buildQaStageProgress([toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })]);
    assert.equal(progress.find(item => item.code === 'S0')?.status, 'skipped');
  });

  test('S0：检索进行中不点亮', () => {
    const progress = buildQaStageProgress([toolPart('data_search_semspec', 'running')]);
    assert.equal(progress.find(item => item.code === 'S0')?.status, 'running');
  });

  test('S5：data_run_sql 入参有 SQL 才点亮，并与实际提交内容一致', () => {
    const sql = 'WITH base AS (SELECT 1)\nSELECT * FROM base';
    const parts = [
      toolPart('data_search_semspec', 'completed', { output: searchOutput({ publishVersion: 2 }) }),
      toolPart('data_run_sql', 'completed', { input: { sql } })
    ];
    const progress = buildQaStageProgress(parts);
    const s5 = progress.find(item => item.code === 'S5');
    assert.equal(s5?.status, 'done');
    assert.match(s5?.detail ?? '', /1 条语句/);
    assert.deepEqual(extractExecutedSql(parts), { sql, statementCount: 1 });
  });

  test('S5：校验门禁返回优化后 SQL 时，卡片 SQL 段使用实际执行的 executedSql', () => {
    const submitted = 'WITH a AS (SELECT 1) SELECT * FROM a';
    const optimized = 'SELECT 1 AS x';
    const parts = [
      toolPart('data_run_sql', 'completed', {
        input: { sql: submitted },
        output: JSON.stringify({
          ok: true,
          data: { stage: 'execute', submittedSql: submitted, executedSql: optimized, sqlOptimized: true }
        })
      })
    ];
    assert.deepEqual(extractExecutedSql(parts), { sql: optimized, statementCount: 1 });
  });

  test('S5：多语句按实际提交内容计数', () => {
    const parts = [
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1;\nSELECT 2;\n' } })
    ];
    const progress = buildQaStageProgress(parts);
    assert.match(progress.find(item => item.code === 'S5')?.detail ?? '', /2 条语句/);
    assert.equal(extractExecutedSql(parts)?.statementCount, 2);
  });

  test('S5：执行成功但入参没有 SQL 时保持未完成', () => {
    const parts = [toolPart('data_run_sql', 'completed', { input: {} })];
    const progress = buildQaStageProgress(parts);
    const s5 = progress.find(item => item.code === 'S5');
    assert.equal(s5?.status, 'skipped');
    assert.match(s5?.detail ?? '', /缺少实际执行 SQL/);
    assert.equal(extractExecutedSql(parts), null);
  });

  test('S5：SQL 执行失败时记 error，不点亮', () => {
    const parts = [toolPart('data_run_sql', 'error', { input: { sql: 'SELECT * FROM missing' } })];
    const progress = buildQaStageProgress(parts);
    assert.equal(progress.find(item => item.code === 'S5')?.status, 'error');
    assert.equal(extractExecutedSql(parts), null);
  });

  test('S3/S8/S9 判定不变：data 模式仍为 skipped', () => {
    const progress = buildQaStageProgress([
      toolPart('data_search_semspec', 'completed', { output: searchOutput({ publishVersion: 2 }) }),
      toolPart('data_run_sql', 'completed', { input: { sql: 'SELECT 1' } })
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S3'), 'skipped');
    assert.equal(byCode.get('S8'), 'skipped');
    assert.equal(byCode.get('S9'), 'skipped');
  });

  test('qa-* 原生链路不受产物校验影响：S0/S5 仍按工具名点亮', () => {
    const progress = buildQaStageProgress([
      toolPart('qa-scope', 'completed'),
      toolPart('qa-sql', 'completed'),
      toolPart('qa-run', 'completed'),
      toolPart('qa-answer', 'completed')
    ]);
    const byCode = new Map(progress.map(item => [item.code, item.status]));
    assert.equal(byCode.get('S0'), 'done');
    assert.equal(byCode.get('S5'), 'done');
  });
});
