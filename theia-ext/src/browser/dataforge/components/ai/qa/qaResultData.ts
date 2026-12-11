/**
 * 问数结果明细：从本轮 data_run_sql / qa-run 的工具输出里取回完整结果集。
 *
 * 背景（验证报告 8.5 典型失败模式 3）：279 行的结果，模型只在结论里裁剪展示，
 * 用户没有「查看全量 / 导出」的入口。工具输出（data.execution.columns/rows）本身
 * 已经带着执行结果，这里只做纯逻辑解析与行筛选，UI 默认 TopN + 阈值过滤。
 */
import type { Part } from '../../../types/agent-backend';

export interface QaSqlResult {
  columns: string[];
  rows: string[][];
  executionId?: string;
}

/** 默认展示行数（TopN）。 */
export const QA_RESULT_TOP_N = 10;

interface ToolOutputShape {
  data?: {
    execution?: {
      columns?: unknown;
      rows?: unknown;
      executionId?: unknown;
    };
    columns?: unknown;
    rows?: unknown;
    executionId?: unknown;
  };
  execution?: {
    columns?: unknown;
    rows?: unknown;
    executionId?: unknown;
  };
}

function asColumns(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.map(item => String(item ?? ''));
}

function asRows(value: unknown): string[][] | null {
  if (!Array.isArray(value)) return null;
  const rows: string[][] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    rows.push(row.map(cell => (cell === null || cell === undefined ? '' : String(cell))));
  }
  return rows;
}

function parseExecution(output: string | undefined): QaSqlResult | null {
  if (!output) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const shape = parsed as ToolOutputShape;
  const execution = shape.data?.execution ?? shape.execution ?? shape.data;
  if (!execution) return null;
  const columns = asColumns(execution.columns);
  const rows = asRows(execution.rows);
  if (!columns || !rows) return null;
  return {
    columns,
    rows,
    executionId: typeof execution.executionId === 'string' ? execution.executionId : undefined
  };
}

/** 取本轮最后一个成功执行的只读查询结果；没有则返回 null（卡片不显示明细段）。 */
export function extractSqlResult(parts: readonly Part[] | null | undefined): QaSqlResult | null {
  let latest: QaSqlResult | null = null;
  for (const part of parts ?? []) {
    if (part.type !== 'tool') continue;
    const tool = (part as { tool?: string }).tool;
    if (tool !== 'data_run_sql' && tool !== 'qa-run') continue;
    const state = (part as { state?: { status?: string; output?: string } }).state;
    if (!state || state.status !== 'completed') continue;
    const result = parseExecution(state.output);
    if (result) latest = result;
  }
  return latest;
}

/**
 * 取 data_search_ontology 返回的语义资产提示（semanticHint）。
 *
 * 后端在命中里没有 Metric/BusinessTerm/BusinessDomain 时给出该提示，
 * 卡片据此提示「口径由模型定义」，比按阶段状态猜测更准确。
 */
export function extractSemanticHint(parts: readonly Part[] | null | undefined): string | null {
  let hint: string | null = null;
  for (const part of parts ?? []) {
    if (part.type !== 'tool') continue;
    if ((part as { tool?: string }).tool !== 'data_search_ontology') continue;
    const state = (part as { state?: { status?: string; output?: string } }).state;
    if (!state || state.status !== 'completed' || !state.output) continue;
    try {
      const parsed = JSON.parse(state.output) as { data?: { semanticHint?: unknown } };
      const value = parsed.data?.semanticHint;
      if (typeof value === 'string' && value.trim()) hint = value.trim();
    } catch {
      // 输出不是 JSON 时忽略，保持上一次命中结果。
    }
  }
  return hint;
}

/** 数值列下标（与自检的判定一致：该列至少一半单元格可解析为数字）。 */export function numericColumnIndexes(result: QaSqlResult): number[] {
  const indexes: number[] = [];
  for (let column = 0; column < result.columns.length; column++) {
    let numeric = 0;
    for (const row of result.rows) {
      const cell = (row[column] ?? '').replace(/,/g, '').replace(/[％%]/g, '').replace(/\s/g, '');
      if (/^-?\d+(?:\.\d+)?$/.test(cell)) numeric += 1;
    }
    if (result.rows.length > 0 && numeric * 2 >= result.rows.length) indexes.push(column);
  }
  return indexes;
}

/** 按某一列的数值下限过滤（阈值）；列或阈值为空时原样返回。 */
export function filterRowsByThreshold(
  rows: string[][],
  column: number | null,
  min: number | null
): string[][] {
  if (column === null || min === null || !Number.isFinite(min)) return rows;
  return rows.filter(row => {
    const cell = (row[column] ?? '').replace(/,/g, '').replace(/[％%]/g, '').replace(/\s/g, '');
    const value = Number(cell);
    return Number.isFinite(value) && value >= min;
  });
}

function csvCell(value: string): string {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** 导出 CSV（含表头）。 */
export function toCsv(result: QaSqlResult, rows: string[][] = result.rows): string {
  const lines = [result.columns.map(csvCell).join(',')];
  for (const row of rows) {
    lines.push(result.columns.map((_column, index) => csvCell(row[index] ?? '')).join(','));
  }
  return `${lines.join('\n')}\n`;
}
