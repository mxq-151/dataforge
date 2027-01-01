/**
 * 智能问数看板卡片内容渲染：
 * - table：带滚动与行数上限提示的明细表格；
 * - kpi：单值指标卡；
 * - bar / line / area / pie / scatter：ECharts 渲染（ResizeObserver 自适应容器尺寸）。
 */
import React, { useEffect, useMemo, useRef } from 'react';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import type { AskDataQueryResult, AskDataResolvedView } from './ask-data-model';
import { buildChartOption, isNumericColumn, resolveKpiValue } from './ask-data-chart';

const TABLE_ROW_LIMIT = 200;

const MissingData: React.FC<{ text?: string }> = ({ text }) => (
  <div className="ask-data-card__missing">
    <span>{text ?? '未找到对应的查询结果，请重新提问生成展示方案。'}</span>
  </div>
);

const TableBody: React.FC<{ data: AskDataQueryResult }> = ({ data }) => {
  const visibleRows = useMemo(() => data.rows.slice(0, TABLE_ROW_LIMIT), [data.rows]);
  const numericColumns = useMemo(
    () => data.columns.map((_, index) => isNumericColumn(visibleRows, index)),
    [data.columns, visibleRows]
  );
  const totalRows = data.rowCount ?? data.rows.length;
  const previewOnly = data.truncated === true && totalRows > data.rows.length;
  const showMoreHint = data.rows.length > visibleRows.length || previewOnly;
  return (
    <div className="ask-data-table-wrap">
      <table className="ask-data-table">
        <thead>
          <tr>
            {data.columns.map((column, index) => (
              <th key={`${column}-${index}`} className={numericColumns[index] ? 'ask-data-table__num' : undefined}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {data.columns.map((_, columnIndex) => (
                <td
                  key={columnIndex}
                  className={numericColumns[columnIndex] ? 'ask-data-table__num' : undefined}
                  title={row[columnIndex] ?? ''}
                >
                  {row[columnIndex] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {showMoreHint && (
        <div className="ask-data-table__more">
          仅展示前 {Math.min(visibleRows.length, data.rows.length)} 行，共 {Math.max(totalRows, data.rows.length)} 行
        </div>
      )}
      {data.rows.length === 0 && !previewOnly && <div className="ask-data-table__empty">查询结果为空（0 行）</div>}
    </div>
  );
};

const ChartBody: React.FC<{ option: EChartsOption }> = ({ option }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const observer = new ResizeObserver(() => {
      chart.resize();
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(option, true);
    chart.resize();
  }, [option]);

  return <div ref={containerRef} className="ask-data-chart" />;
};

const KpiBody: React.FC<{ view: AskDataResolvedView; data: AskDataQueryResult }> = ({ view, data }) => {
  const kpi = useMemo(() => resolveKpiValue(view, data), [view, data]);
  if (!kpi) return <MissingData text="查询结果为空，无法展示指标值。" />;
  return (
    <div className="ask-data-kpi">
      <div className="ask-data-kpi__value">
        {kpi.value}
        {kpi.unit && <span className="ask-data-kpi__unit">{kpi.unit}</span>}
      </div>
      {kpi.label && kpi.label !== view.title && <div className="ask-data-kpi__label">{kpi.label}</div>}
      {view.note && <div className="ask-data-kpi__note">{view.note}</div>}
    </div>
  );
};

const AskDataCardBody: React.FC<{ view: AskDataResolvedView }> = ({ view }) => {
  const data = view.data;
  const option = useMemo(() => {
    if (!data) return null;
    if (view.type === 'table' || view.type === 'kpi') return null;
    return buildChartOption(view, data);
  }, [view, data]);

  if (!data) {
    return <MissingData />;
  }
  if (view.type === 'table') {
    return <TableBody data={data} />;
  }
  if (view.type === 'kpi') {
    return <KpiBody view={view} data={data} />;
  }
  if (!option) {
    if (data.rows.length === 0) {
      return <MissingData text="查询结果为空（0 行），无法绘制图表。" />;
    }
    return <MissingData text="当前视图缺少可用的数值列，无法绘制图表。" />;
  }
  return <ChartBody option={option} />;
};

export default React.memo(AskDataCardBody);
