/**
 * 问数结果明细单测：从 data_run_sql 工具输出提取结果集、阈值过滤、CSV 导出。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  extractSemanticHint,
  extractSqlResult,
  filterRowsByThreshold,
  numericColumnIndexes,
  toCsv
} from '../src/browser/dataforge/components/ai/qa/qaResultData';

function toolPart(tool: string, status: string, output?: string): any {
  return { type: 'tool', tool, state: { status, input: {}, output } };
}

const RUN_OUTPUT = JSON.stringify({
  ok: true,
  data: {
    ok: true,
    datasource: 'kyuubi_datasource',
    execution: {
      success: true,
      executionId: 'EXEC_1',
      status: 'SUCCESS',
      affectedRows: 3,
      columns: ['category_name', 'order_status', 'order_cnt'],
      rows: [
        ['bed_bath_table', 'delivered', '9272'],
        ['health_beauty', 'delivered', '8647'],
        ['moveis', 'delivered', '58']
      ]
    }
  }
});

describe('extractSqlResult', () => {
  test('从最后一个成功的 data_run_sql 输出里取 columns/rows', () => {
    const parts = [
      toolPart('data_search_ontology', 'completed', '{}'),
      toolPart('data_run_sql', 'error', '{"ok":false}'),
      toolPart('data_run_sql', 'completed', RUN_OUTPUT)
    ];
    const result = extractSqlResult(parts as any);
    assert.ok(result);
    assert.deepEqual(result.columns, ['category_name', 'order_status', 'order_cnt']);
    assert.equal(result.rows.length, 3);
    assert.equal(result.executionId, 'EXEC_1');
  });

  test('没有执行结果或输出不是 JSON 时返回 null', () => {
    assert.equal(extractSqlResult(undefined), null);
    assert.equal(extractSqlResult([toolPart('data_run_sql', 'running')] as any), null);
    assert.equal(extractSqlResult([toolPart('data_run_sql', 'completed', 'not-json')] as any), null);
  });
});

describe('语义资产提示', () => {
  test('从 data_search_ontology 输出里取 semanticHint（建议 6）', () => {
    const parts = [
      toolPart('data_search_ontology', 'completed', JSON.stringify({ ok: true, data: { semanticHint: '本次检索未命中已发布语义资产（Metric）' } }))
    ];
    assert.equal(extractSemanticHint(parts as any), '本次检索未命中已发布语义资产（Metric）');
    assert.equal(extractSemanticHint([toolPart('data_search_ontology', 'completed', '{}')] as any), null);
  });
});

describe('阈值过滤与导出', () => {  const result = {
    columns: ['category_name', 'order_status', 'order_cnt'],
    rows: [
      ['bed_bath_table', 'delivered', '9272'],
      ['health_beauty', 'delivered', '8647'],
      ['moveis', 'delivered', '58']
    ]
  };

  test('数值列识别与阈值过滤（订单数 ≥ 100）', () => {
    assert.deepEqual(numericColumnIndexes(result), [2]);
    assert.deepEqual(filterRowsByThreshold(result.rows, 2, 100).map(row => row[0]), ['bed_bath_table', 'health_beauty']);
    assert.equal(filterRowsByThreshold(result.rows, 2, null).length, 3);
  });

  test('CSV 导出含表头并转义逗号/引号', () => {
    const csv = toCsv({ columns: ['name', 'note'], rows: [['a,b', 'he said "hi"']] });
    assert.equal(csv, 'name,note\n"a,b","he said ""hi"""\n');
  });
});
