/**
 * 智能问数看板图表构建（纯函数，便于单测）：
 * 依据视图 type + encoding + 查询结果 columns/rows 生成 ECharts option。
 * 支持 bar / line / area / pie / scatter；table / kpi 由组件层直接渲染。
 */
import type { EChartsOption } from 'echarts';
import type { AskDataQueryResult, AskDataViewSpec } from './ask-data-model';

export const ASK_DATA_PALETTE = [
  '#4ea1ff',
  '#4ec9b0',
  '#e2a03f',
  '#f48771',
  '#c586c0',
  '#dcdcaa',
  '#9cdcfe',
  '#ce9178',
  '#6a9955',
  '#b5cea8'
];

const AXIS_LABEL_COLOR = '#a5a5a5';
const SPLIT_LINE_COLOR = '#2f2f2f';
const AXIS_LINE_COLOR = '#3c3c3c';
const LEGEND_TEXT_COLOR = '#cccccc';
const TOOLTIP_STYLE = {
  backgroundColor: '#252526',
  borderColor: '#3c3c3c',
  borderWidth: 1,
  textStyle: { color: '#e6e6e6', fontSize: 12 }
};

/** 将单元格字符串解析为数值（兼容千分位与百分号），失败返回 NaN。 */
export function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const text = String(value ?? '').trim();
  if (!text) return NaN;
  const cleaned = text.replace(/[,，%\s]/g, '');
  if (!cleaned) return NaN;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** 判断某列是否为数值列（可解析为数字的非空单元格占比 >= 60%）。 */
export function isNumericColumn(rows: string[][], columnIndex: number): boolean {
  if (columnIndex < 0) return false;
  const values = rows
    .map(row => row[columnIndex])
    .filter(value => value !== null && value !== undefined && String(value).trim() !== '');
  if (values.length === 0) return false;
  const numeric = values.filter(value => Number.isFinite(toNumber(value))).length;
  return numeric / values.length >= 0.6;
}

function indexOfColumn(columns: string[], name: string | undefined): number {
  if (!name) return -1;
  return columns.indexOf(name);
}

function pickCategoryIndex(spec: AskDataViewSpec, data: AskDataQueryResult): number {
  const explicit = indexOfColumn(data.columns, spec.encoding?.x);
  if (explicit >= 0) return explicit;
  const nonNumeric = data.columns.findIndex((_, index) => !isNumericColumn(data.rows, index));
  return nonNumeric >= 0 ? nonNumeric : 0;
}

function pickValueIndexes(spec: AskDataViewSpec, data: AskDataQueryResult, categoryIndex: number): number[] {
  const explicit = (spec.encoding?.y ?? [])
    .map(name => indexOfColumn(data.columns, name))
    .filter(index => index >= 0);
  if (explicit.length > 0) return explicit;
  const numeric = data.columns
    .map((_, index) => index)
    .filter(index => index !== categoryIndex && isNumericColumn(data.rows, index));
  if (numeric.length > 0) return numeric;
  return data.columns.map((_, index) => index).filter(index => index !== categoryIndex);
}

function darkLegend(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'scroll',
    textStyle: { color: LEGEND_TEXT_COLOR, fontSize: 11 },
    pageTextStyle: { color: LEGEND_TEXT_COLOR },
    pageIconColor: '#cccccc',
    pageIconInactiveColor: '#5a5a5a',
    ...extra
  };
}

function buildCartesianOption(spec: AskDataViewSpec, data: AskDataQueryResult): EChartsOption | null {
  if (spec.type !== 'bar' && spec.type !== 'line' && spec.type !== 'area') return null;
  if (data.rows.length === 0) return null;
  const categoryIndex = pickCategoryIndex(spec, data);
  const valueIndexes = pickValueIndexes(spec, data, categoryIndex);
  if (valueIndexes.length === 0) return null;

  const seriesType = spec.type === 'bar' ? 'bar' : 'line';
  const seriesColumnIndex = indexOfColumn(data.columns, spec.encoding?.series);
  let xAxisData: string[] = data.rows.map(row => String(row[categoryIndex] ?? ''));
  const seriesList: Array<Record<string, unknown>> = [];

  const makeSeries = (name: string, values: Array<number | null>, colorIndex: number): Record<string, unknown> => {
    const item: Record<string, unknown> = {
      name,
      type: seriesType,
      data: values,
      itemStyle: { color: ASK_DATA_PALETTE[colorIndex % ASK_DATA_PALETTE.length] }
    };
    if (seriesType === 'bar') {
      item.barMaxWidth = 36;
    } else {
      item.smooth = true;
      item.symbolSize = 5;
      item.lineStyle = { width: 2 };
      if (spec.type === 'area') item.areaStyle = { opacity: 0.16 };
    }
    return item;
  };

  if (seriesColumnIndex >= 0 && valueIndexes.length >= 1) {
    // 分组列：按分组值拆成多条系列，与单个数值列搭配
    const valueIndex = valueIndexes[0];
    const categories: string[] = [];
    const groups: string[] = [];
    for (const row of data.rows) {
      const category = String(row[categoryIndex] ?? '');
      if (!categories.includes(category)) categories.push(category);
      const group = String(row[seriesColumnIndex] ?? '');
      if (!groups.includes(group)) groups.push(group);
    }
    xAxisData = categories;
    groups.forEach((group, groupIndex) => {
      const lookup = new Map<string, number>();
      for (const row of data.rows) {
        if (String(row[seriesColumnIndex] ?? '') !== group) continue;
        const category = String(row[categoryIndex] ?? '');
        const numeric = toNumber(row[valueIndex]);
        if (Number.isFinite(numeric)) lookup.set(category, (lookup.get(category) ?? 0) + numeric);
      }
      const values = categories.map(category => (lookup.has(category) ? (lookup.get(category) as number) : null));
      seriesList.push(makeSeries(group || data.columns[valueIndex], values, groupIndex));
    });
  } else {
    valueIndexes.forEach((valueIndex, index) => {
      const values = data.rows.map(row => {
        const numeric = toNumber(row[valueIndex]);
        return Number.isFinite(numeric) ? numeric : null;
      });
      seriesList.push(makeSeries(data.columns[valueIndex] ?? `系列${index + 1}`, values, index));
    });
  }

  return {
    color: ASK_DATA_PALETTE,
    tooltip: { trigger: 'axis', ...TOOLTIP_STYLE },
    legend: darkLegend({ show: seriesList.length > 1, top: 0 }),
    grid: { left: 8, right: 16, top: seriesList.length > 1 ? 34 : 14, bottom: 6, containLabel: true },
    xAxis: {
      type: 'category',
      data: xAxisData,
      boundaryGap: spec.type === 'bar',
      axisLabel: { color: AXIS_LABEL_COLOR, fontSize: 11, hideOverlap: true },
      axisLine: { lineStyle: { color: AXIS_LINE_COLOR } },
      axisTick: { show: false }
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: AXIS_LABEL_COLOR, fontSize: 11 },
      splitLine: { lineStyle: { color: SPLIT_LINE_COLOR } }
    },
    series: seriesList
  } as EChartsOption;
}

function buildPieOption(spec: AskDataViewSpec, data: AskDataQueryResult): EChartsOption | null {
  if (spec.type !== 'pie' || data.rows.length === 0) return null;
  const nameIndexRaw =
    indexOfColumn(data.columns, spec.encoding?.name) >= 0
      ? indexOfColumn(data.columns, spec.encoding?.name)
      : indexOfColumn(data.columns, spec.encoding?.x);
  const valueIndexRaw =
    indexOfColumn(data.columns, spec.encoding?.value) >= 0
      ? indexOfColumn(data.columns, spec.encoding?.value)
      : indexOfColumn(data.columns, spec.encoding?.y?.[0]);
  const nameIndex = nameIndexRaw >= 0 ? nameIndexRaw : pickCategoryIndex(spec, data);
  const valueIndex = valueIndexRaw >= 0 ? valueIndexRaw : (pickValueIndexes(spec, data, nameIndex)[0] ?? -1);
  if (valueIndex < 0 || valueIndex === nameIndex) return null;
  const pieData = data.rows
    .map(row => {
      const numeric = toNumber(row[valueIndex]);
      return {
        name: String(row[nameIndex] ?? ''),
        value: Number.isFinite(numeric) ? numeric : 0
      };
    })
    .filter(item => item.name !== '' || item.value !== 0);
  if (pieData.length === 0) return null;
  return {
    color: ASK_DATA_PALETTE,
    tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)', ...TOOLTIP_STYLE },
    legend: darkLegend({ bottom: 0, left: 'center' }),
    series: [
      {
        type: 'pie',
        radius: ['38%', '68%'],
        center: ['50%', '44%'],
        data: pieData,
        label: { color: LEGEND_TEXT_COLOR, fontSize: 11, formatter: '{b}' },
        labelLine: { lineStyle: { color: '#555555' } },
        itemStyle: { borderColor: '#252526', borderWidth: 1 }
      }
    ]
  } as EChartsOption;
}

function buildScatterOption(spec: AskDataViewSpec, data: AskDataQueryResult): EChartsOption | null {
  if (spec.type !== 'scatter' || data.rows.length === 0) return null;
  let xIndex = indexOfColumn(data.columns, spec.encoding?.x);
  let yIndex = indexOfColumn(data.columns, spec.encoding?.y?.[0]);
  if (xIndex < 0 || yIndex < 0) {
    const numeric = data.columns
      .map((_, index) => index)
      .filter(index => isNumericColumn(data.rows, index));
    if (xIndex < 0 && numeric.length > 0) xIndex = numeric[0];
    if (yIndex < 0) yIndex = numeric.find(index => index !== xIndex) ?? -1;
  }
  if (xIndex < 0 || yIndex < 0 || xIndex === yIndex) return null;
  const points: Array<[number, number]> = [];
  for (const row of data.rows) {
    const x = toNumber(row[xIndex]);
    const y = toNumber(row[yIndex]);
    if (Number.isFinite(x) && Number.isFinite(y)) points.push([x, y]);
  }
  if (points.length === 0) return null;
  return {
    color: ASK_DATA_PALETTE,
    tooltip: { trigger: 'item', ...TOOLTIP_STYLE },
    grid: { left: 8, right: 16, top: 16, bottom: 6, containLabel: true },
    xAxis: {
      type: 'value',
      name: data.columns[xIndex],
      nameTextStyle: { color: AXIS_LABEL_COLOR, fontSize: 11 },
      axisLabel: { color: AXIS_LABEL_COLOR, fontSize: 11 },
      axisLine: { lineStyle: { color: AXIS_LINE_COLOR } },
      splitLine: { lineStyle: { color: SPLIT_LINE_COLOR } }
    },
    yAxis: {
      type: 'value',
      name: data.columns[yIndex],
      nameTextStyle: { color: AXIS_LABEL_COLOR, fontSize: 11 },
      axisLabel: { color: AXIS_LABEL_COLOR, fontSize: 11 },
      splitLine: { lineStyle: { color: SPLIT_LINE_COLOR } }
    },
    series: [
      {
        type: 'scatter',
        symbolSize: 7,
        data: points,
        itemStyle: { color: ASK_DATA_PALETTE[0], opacity: 0.8 }
      }
    ]
  } as EChartsOption;
}

/** 生成图表 option；非图表类型或数据不足时返回 null。 */
export function buildChartOption(spec: AskDataViewSpec, data: AskDataQueryResult): EChartsOption | null {
  switch (spec.type) {
    case 'bar':
    case 'line':
    case 'area':
      return buildCartesianOption(spec, data);
    case 'pie':
      return buildPieOption(spec, data);
    case 'scatter':
      return buildScatterOption(spec, data);
    default:
      return null;
  }
}

/** 解析 KPI 指标卡要展示的值（取第一行的目标数值列）。 */
export function resolveKpiValue(
  spec: AskDataViewSpec,
  data: AskDataQueryResult
): { label: string; value: string; unit?: string } | null {
  if (data.rows.length === 0) return null;
  let valueIndex = indexOfColumn(data.columns, spec.encoding?.value);
  if (valueIndex < 0) valueIndex = indexOfColumn(data.columns, spec.encoding?.y?.[0]);
  if (valueIndex < 0) valueIndex = 0;
  const raw = data.rows[0][valueIndex];
  return {
    label: spec.title || data.columns[valueIndex] || '',
    value: raw === null || raw === undefined || raw === '' ? '—' : String(raw),
    ...(spec.encoding?.unit ? { unit: spec.encoding.unit } : {})
  };
}
