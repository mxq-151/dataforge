/**
 * 智能问数看板单测：展示方案提取、查询结果关联、布局规范化与图表 option 构建。
 */
import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  askDataDashboardSignature,
  buildAskDataDashboard,
  collectAskDataPendingExecutions,
  normalizeSqlText,
  parseAskDataRunSqlExecution
} from '../src/browser/dataforge/views/ask-data/ask-data-model';
import {
  buildChartOption,
  isNumericColumn,
  resolveKpiValue,
  toNumber
} from '../src/browser/dataforge/views/ask-data/ask-data-chart';

const SQL_TREND = 'SELECT order_month, avg_delivery_days, late_delivery_rate FROM ads_demo ORDER BY order_month';

function runOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ok: true,
    data: {
      ok: true,
      stage: 'execute',
      executedSql: SQL_TREND,
      submittedSql: SQL_TREND,
      ...overrides,
      execution: {
        success: true,
        executionId: 'EXEC_TREND',
        status: 'SUCCESS',
        columns: ['order_month', 'avg_delivery_days', 'late_delivery_rate'],
        rows: [
          ['2017-01', '12.8', '3.07'],
          ['2017-02', '13.3', '3.21'],
          ['2017-03', '13.0', '5.58']
        ],
        ...((overrides.execution as Record<string, unknown>) ?? {})
      }
    }
  });
}

function presentOutput(views: unknown[], title = '配送时效趋势'): string {
  return JSON.stringify({ ok: true, data: { ok: true, stage: 'present', title, views } });
}

function messages(...parts: Array<{ id: string; tool: string; state: Record<string, unknown> }>): any[] {
  return parts.map(part => ({
    info: { id: `msg-${part.id}`, role: 'assistant', sessionID: 's1' },
    parts: [{ type: 'tool', id: part.id, tool: part.tool, messageID: `msg-${part.id}`, state: part.state }]
  }));
}

describe('智能问数看板：展示方案与查询结果关联', () => {
  test('按 executionId 关联 data_run_sql 结果并保留布局与编码', () => {
    const view = {
      id: 'trend',
      type: 'line',
      title: '超时率趋势',
      sql: SQL_TREND,
      executionId: 'EXEC_TREND',
      layout: { x: 0, y: 0, w: 12, h: 6 },
      encoding: { x: 'order_month', y: ['late_delivery_rate'] }
    };
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        { id: 'p-present', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput([view]) } }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.title, '配送时效趋势');
    assert.equal(dashboard.views.length, 1);
    const resolved = dashboard.views[0];
    assert.equal(resolved.type, 'line');
    assert.deepEqual(resolved.layout, { x: 0, y: 0, w: 12, h: 6 });
    assert.ok(resolved.data);
    assert.equal(resolved.data.columns.length, 3);
    assert.equal(resolved.data.rows.length, 3);
    assert.equal(resolved.data.rows[0][1], '12.8');
  });

  test('仅在 SQL 文本一致时关联结果（忽略空白/末尾分号）', () => {
    const view = {
      id: 'table',
      type: 'table',
      sql: `  ${SQL_TREND.replace(/ /g, '\n  ')};  `,
      layout: { x: 0, y: 0, w: 12, h: 6 }
    };
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput({ executionId: undefined, execution: { executionId: undefined } }) } },
        { id: 'p-present', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput([view]) } }
      )
    );
    assert.ok(dashboard);
    assert.ok(dashboard.views[0].data);
    assert.equal(normalizeSqlText(` ${SQL_TREND}; `), normalizeSqlText(SQL_TREND));
  });

  test('SQL 不匹配时视图保留但 data 为 null（不假装有数据）', () => {
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        {
          id: 'p-present',
          tool: 'data_present_result',
          state: {
            status: 'completed',
            input: {},
            output: presentOutput([{ id: 'x', type: 'bar', sql: 'SELECT 1', layout: { x: 0, y: 0, w: 6, h: 4 } }])
          }
        }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views[0].data, null);
  });

  test('取最后一条完成的展示方案，忽略未完成/错误调用', () => {
    const first = { id: 'v1', type: 'table', sql: SQL_TREND, layout: { x: 0, y: 0, w: 12, h: 6 } };
    const second = { id: 'v2', type: 'bar', sql: SQL_TREND, layout: { x: 0, y: 0, w: 12, h: 6 }, encoding: { x: 'order_month', y: ['avg_delivery_days'] } };
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        { id: 'p-present-1', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput([first], '旧看板') } },
        { id: 'p-present-2', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput([second], '新看板') } },
        { id: 'p-present-3', tool: 'data_present_result', state: { status: 'error', input: {}, output: presentOutput([first], '失败调用') } }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.title, '新看板');
    assert.equal(dashboard.views[0].type, 'bar');
  });

  test('尚未提交展示方案时回退为最新查询结果的表格', () => {
    const dashboard = buildAskDataDashboard(
      messages({
        id: 'p-run',
        tool: 'data_run_sql',
        state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() }
      })
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views.length, 1);
    assert.equal(dashboard.views[0].type, 'table');
    assert.ok(dashboard.views[0].data);
    assert.equal(dashboard.views[0].data.rows.length, 3);
  });

  test('新查询晚于旧展示方案时回退展示最新查询（不展示过期看板）', () => {
    const oldView = { id: 'old', type: 'kpi', sql: SQL_TREND, layout: { x: 0, y: 0, w: 3, h: 2 }, encoding: { value: 'avg_delivery_days' } };
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run-1', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        { id: 'p-present', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput([oldView]) } },
        { id: 'p-run-2', tool: 'data_run_sql', state: { status: 'completed', input: { sql: 'SELECT 1' }, output: runOutput({ executedSql: 'SELECT 1', execution: { executionId: 'EXEC_NEW' } }) } }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views[0].id, 'latest-query');
    assert.equal(dashboard.views[0].type, 'table');
    assert.equal(dashboard.views[0].executionId, 'EXEC_NEW');
  });

  test('无任何工具结果时返回 null', () => {
    assert.equal(buildAskDataDashboard([]), null);
    assert.equal(buildAskDataDashboard(undefined), null);
  });

  test('看板签名忽略无关文本 part，工具输出变化时签名变化', () => {
    const base: any[] = messages({
      id: 'p-run',
      tool: 'data_run_sql',
      state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() }
    });
    const withText = [
      ...base,
      {
        info: { id: 'msg-text', role: 'assistant', sessionID: 's1' },
        parts: [{ type: 'text', id: 't1', text: '流式正文增量', messageID: 'msg-text', sessionID: 's1' }]
      }
    ];
    assert.equal(askDataDashboardSignature(withText), askDataDashboardSignature(base));
    const updated = messages({
      id: 'p-run',
      tool: 'data_run_sql',
      state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput({ executedSql: SQL_TREND + ' LIMIT 10' }) }
    });
    assert.notEqual(askDataDashboardSignature(updated), askDataDashboardSignature(base));
  });
});

describe('智能问数看板：布局规范化', () => {
  test('重叠布局按声明顺序向下顺延，缺失布局纵向堆叠', () => {
    const views = [
      { id: 'a', type: 'kpi', sql: SQL_TREND, layout: { x: 0, y: 0, w: 6, h: 2 } },
      { id: 'b', type: 'kpi', sql: SQL_TREND, layout: { x: 3, y: 1, w: 6, h: 2 } },
      { id: 'c', type: 'table', sql: SQL_TREND }
    ];
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        { id: 'p-present', tool: 'data_present_result', state: { status: 'completed', input: {}, output: presentOutput(views) } }
      )
    );
    assert.ok(dashboard);
    const [a, b, c] = dashboard.views;
    assert.deepEqual(a.layout, { x: 0, y: 0, w: 6, h: 2 });
    assert.ok(b.layout.y >= a.layout.y + a.layout.h, 'b 应下移到 a 下方');
    assert.ok(c.layout.y >= Math.max(a.layout.y + a.layout.h, b.layout.y + b.layout.h), 'c 应排在已有卡片下方');
    assert.equal(c.layout.w, 12);
  });

  test('越界布局被裁剪到 12 列网格范围内', () => {
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        {
          id: 'p-present',
          tool: 'data_present_result',
          state: {
            status: 'completed',
            input: {},
            output: presentOutput([{ id: 'wide', type: 'table', sql: SQL_TREND, layout: { x: 10, y: -3, w: 8, h: 99 } }])
          }
        }
      )
    );
    assert.ok(dashboard);
    const layout = dashboard.views[0].layout;
    assert.equal(layout.x, 10);
    assert.equal(layout.w, 2);
    assert.equal(layout.y, 0);
    assert.equal(layout.h, 12);
  });
});

describe('智能问数看板：图表 option 与 KPI', () => {
  const data = {
    executionId: 'EXEC_TREND',
    sqls: [SQL_TREND],
    columns: ['order_month', 'avg_delivery_days', 'late_delivery_rate'],
    rows: [
      ['2017-01', '12.8', '3.07'],
      ['2017-02', '13.3', '3.21'],
      ['2017-03', '13.0', '5.58']
    ]
  };

  test('数值解析与数值列判断', () => {
    assert.equal(toNumber('1,234.5'), 1234.5);
    assert.equal(toNumber('12.5%'), 12.5);
    assert.ok(Number.isNaN(toNumber('2017-01')));
    assert.equal(isNumericColumn(data.rows, 0), false);
    assert.equal(isNumericColumn(data.rows, 1), true);
  });

  test('折线图按 encoding 生成系列，面积图带 areaStyle', () => {
    const lineView: any = {
      id: 'l',
      type: 'line',
      sql: SQL_TREND,
      layout: { x: 0, y: 0, w: 12, h: 6 },
      encoding: { x: 'order_month', y: ['late_delivery_rate'] }
    };
    const option = buildChartOption(lineView, data) as any;
    assert.ok(option);
    assert.equal(option.xAxis.data.length, 3);
    assert.equal(option.series[0].type, 'line');
    assert.deepEqual(option.series[0].data, [3.07, 3.21, 5.58]);
    assert.equal(option.series[0].areaStyle, undefined);

    const areaOption = buildChartOption({ ...lineView, type: 'area' }, data) as any;
    assert.ok(areaOption.series[0].areaStyle);
  });

  test('柱状图多数值列生成多条系列，分组列拆分系列', () => {
    const barView: any = {
      id: 'b',
      type: 'bar',
      sql: SQL_TREND,
      layout: { x: 0, y: 0, w: 6, h: 4 },
      encoding: { x: 'order_month', y: ['avg_delivery_days', 'late_delivery_rate'] }
    };
    const option = buildChartOption(barView, data) as any;
    assert.equal(option.series.length, 2);
    assert.equal(option.series[0].type, 'bar');

    const groupedData = {
      ...data,
      columns: ['month', 'channel', 'sales'],
      rows: [
        ['2017-01', 'web', '10'],
        ['2017-01', 'app', '15'],
        ['2017-02', 'web', '20']
      ]
    };
    const groupedOption = buildChartOption(
      { ...barView, encoding: { x: 'month', y: ['sales'], series: 'channel' } },
      groupedData
    ) as any;
    assert.equal(groupedOption.series.length, 2);
    assert.deepEqual(groupedOption.xAxis.data, ['2017-01', '2017-02']);
    assert.deepEqual(groupedOption.series[0].data, [10, 20]);
    assert.deepEqual(groupedOption.series[1].data, [15, null]);
  });

  test('饼图按 name/value 生成数据，散点图按 x/y 生成坐标对', () => {
    const pieView: any = {
      id: 'p',
      type: 'pie',
      sql: SQL_TREND,
      layout: { x: 0, y: 0, w: 4, h: 4 },
      encoding: { name: 'order_month', value: 'avg_delivery_days' }
    };
    const pieOption = buildChartOption(pieView, data) as any;
    assert.equal(pieOption.series[0].type, 'pie');
    assert.deepEqual(pieOption.series[0].data[0], { name: '2017-01', value: 12.8 });

    const scatterView: any = {
      id: 's',
      type: 'scatter',
      sql: SQL_TREND,
      layout: { x: 0, y: 0, w: 6, h: 4 },
      encoding: { x: 'avg_delivery_days', y: ['late_delivery_rate'] }
    };
    const scatterOption = buildChartOption(scatterView, data) as any;
    assert.equal(scatterOption.series[0].type, 'scatter');
    assert.deepEqual(scatterOption.series[0].data[0], [12.8, 3.07]);
  });

  test('KPI 指标卡取指定数值列首行值', () => {
    const kpiView: any = {
      id: 'k',
      type: 'kpi',
      title: '平均配送天数',
      sql: SQL_TREND,
      layout: { x: 0, y: 0, w: 3, h: 2 },
      encoding: { value: 'avg_delivery_days', unit: '天' }
    };
    assert.deepEqual(resolveKpiValue(kpiView, data), { label: '平均配送天数', value: '12.8', unit: '天' });
  });
});

const SUMMARY_COLUMNS = ['order_month', 'avg_delivery_days', 'late_delivery_rate'];
const SUMMARY_PREVIEW_ROWS = [
  ['2017-01', '12.8', '3.07'],
  ['2017-02', '13.3', '3.21']
];

function runSummaryOutput(overrides: Record<string, unknown> = {}): string {
  const { execution: executionOverrides, ...rest } = overrides;
  return JSON.stringify({
    ok: true,
    data: {
      ok: true,
      stage: 'execute',
      executedSql: SQL_TREND,
      columns: SUMMARY_COLUMNS,
      ...rest,
      execution: {
        success: true,
        executionId: 'EXEC_SUMMARY',
        status: 'SUCCESS',
        columns: SUMMARY_COLUMNS,
        rows: SUMMARY_PREVIEW_ROWS,
        rowCount: 120,
        truncated: { rows: true, previewRows: 2 },
        ...((executionOverrides as Record<string, unknown>) ?? {})
      }
    }
  });
}

describe('智能问数看板：data_run_sql 摘要与完整结果补拉', () => {
  test('解析摘要 preview 并记录 rowCount/previewRowCount/truncated，同时收集待补拉 executionId', () => {
    const dashboard = buildAskDataDashboard(
      messages({
        id: 'p-run',
        tool: 'data_run_sql',
        state: { status: 'completed', input: { sql: SQL_TREND }, output: runSummaryOutput() }
      })
    );
    assert.ok(dashboard);
    const data = dashboard.views[0].data;
    assert.ok(data);
    assert.equal(data.executionId, 'EXEC_SUMMARY');
    assert.equal(data.columns.length, 3);
    assert.deepEqual(data.rows, SUMMARY_PREVIEW_ROWS);
    assert.equal(data.rowCount, 120);
    assert.equal(data.previewRowCount, 2);
    assert.equal(data.truncated, true);
    assert.deepEqual(collectAskDataPendingExecutions(dashboard), [
      { executionId: 'EXEC_SUMMARY', rowCount: 120, previewRowCount: 2 }
    ]);
  });

  test('传入完整结果 map 后替换 preview 行并清除截断标记', () => {
    const fullRows = Array.from({ length: 120 }, (_, index) => [
      `2017-${String(index + 1).padStart(2, '0')}`,
      String(index),
      '1.0'
    ]);
    const fullResults = new Map([
      ['EXEC_SUMMARY', { columns: SUMMARY_COLUMNS, rows: fullRows }]
    ]);
    const dashboard = buildAskDataDashboard(
      messages({
        id: 'p-run',
        tool: 'data_run_sql',
        state: { status: 'completed', input: { sql: SQL_TREND }, output: runSummaryOutput() }
      }),
      fullResults
    );
    assert.ok(dashboard);
    const data = dashboard.views[0].data;
    assert.ok(data);
    assert.equal(data.rows.length, 120);
    assert.equal(data.rows[119][0], '2017-120');
    assert.equal(data.rowCount, 120);
    assert.equal(data.previewRowCount, 2);
    assert.equal(data.truncated, undefined);
    assert.deepEqual(collectAskDataPendingExecutions(dashboard), []);
  });

  test('展示方案引用 executionId 时同样关联摘要 preview 并待补拉', () => {
    const view = {
      id: 'trend',
      type: 'line',
      title: '超时率趋势',
      sql: SQL_TREND,
      executionId: 'EXEC_SUMMARY',
      layout: { x: 0, y: 0, w: 12, h: 6 },
      encoding: { x: 'order_month', y: ['late_delivery_rate'] }
    };
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runSummaryOutput() } },
        { id: 'p-present', tool: 'data_present_result', state: { status: 'completed', input: { views: [view] }, output: presentOutput([view]) } }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views.length, 1);
    assert.ok(dashboard.views[0].data);
    assert.equal(dashboard.views[0].data.rows.length, 2);
    assert.equal(dashboard.views[0].data.rowCount, 120);
    assert.deepEqual(collectAskDataPendingExecutions(dashboard), [
      { executionId: 'EXEC_SUMMARY', rowCount: 120, previewRowCount: 2 }
    ]);
  });

  test('旧版完整输出（无 rowCount/truncated）保持兼容且不触发补拉', () => {
    const dashboard = buildAskDataDashboard(
      messages({
        id: 'p-run',
        tool: 'data_run_sql',
        state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() }
      })
    );
    assert.ok(dashboard);
    const data = dashboard.views[0].data;
    assert.ok(data);
    assert.equal(data.rows.length, 3);
    assert.equal(data.rowCount, 3);
    assert.equal(data.previewRowCount, 3);
    assert.equal(data.truncated, undefined);
    assert.deepEqual(collectAskDataPendingExecutions(dashboard), []);
  });

  test('parseAskDataRunSqlExecution 兼容 data.columns 回退、字符串 rowCount 与顶层 truncated', () => {
    const summary = parseAskDataRunSqlExecution(
      { executionId: 'EXEC_X', status: 'SUCCESS', rows: [['a']], rowCount: '5' },
      { columns: ['c1'], truncated: { rows: true, previewRows: 1 } }
    );
    assert.ok(summary);
    assert.equal(summary.executionId, 'EXEC_X');
    assert.deepEqual(summary.columns, ['c1']);
    assert.equal(summary.rowCount, 5);
    assert.equal(summary.previewRowCount, 1);
    assert.equal(summary.truncated, true);
    assert.equal(parseAskDataRunSqlExecution(null), null);
  });
});

describe('智能问数看板：data_present_result 摘要输出回退 input.views', () => {
  const view = {
    id: 'trend',
    type: 'line',
    title: '超时率趋势',
    sql: SQL_TREND,
    executionId: 'EXEC_TREND',
    layout: { x: 0, y: 0, w: 12, h: 6 },
    encoding: { x: 'order_month', y: ['late_delivery_rate'] }
  };

  test('输出摘要无 views 时回退 state.input.views 并保留标题', () => {
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        {
          id: 'p-present',
          tool: 'data_present_result',
          state: {
            status: 'completed',
            input: { title: '配送时效趋势', views: [view] },
            output: JSON.stringify({
              ok: true,
              data: { ok: true, stage: 'present', viewCount: 1, executionIds: ['EXEC_TREND'], warnings: [] }
            })
          }
        }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.title, '配送时效趋势');
    assert.equal(dashboard.views.length, 1);
    assert.equal(dashboard.views[0].id, 'trend');
    assert.ok(dashboard.views[0].data);
    assert.equal(dashboard.views[0].data.rows.length, 3);
  });

  test('输出摘要 views 为空数组时仍回退 state.input.views', () => {
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        {
          id: 'p-present',
          tool: 'data_present_result',
          state: {
            status: 'completed',
            input: { views: [view] },
            output: JSON.stringify({ ok: true, data: { ok: true, stage: 'present', viewCount: 1, executionIds: ['EXEC_TREND'], views: [] } })
          }
        }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views.length, 1);
    assert.equal(dashboard.views[0].id, 'trend');
    assert.ok(dashboard.views[0].data);
  });

  test('输出摘要与入参均无 views 时不产生展示方案（回退最新查询而非报错）', () => {
    const dashboard = buildAskDataDashboard(
      messages(
        { id: 'p-run', tool: 'data_run_sql', state: { status: 'completed', input: { sql: SQL_TREND }, output: runOutput() } },
        {
          id: 'p-present',
          tool: 'data_present_result',
          state: {
            status: 'completed',
            input: {},
            output: JSON.stringify({ ok: true, data: { ok: true, stage: 'present', viewCount: 0, executionIds: [] } })
          }
        }
      )
    );
    assert.ok(dashboard);
    assert.equal(dashboard.views.length, 1);
    assert.equal(dashboard.views[0].id, 'latest-query');
    assert.equal(dashboard.views[0].type, 'table');
  });
});
