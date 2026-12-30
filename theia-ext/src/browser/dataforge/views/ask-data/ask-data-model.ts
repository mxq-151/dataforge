/**
 * 智能问数看板模型（纯函数，不依赖 React）。
 *
 * 从当前会话消息中提取 data-agent 通过 data_present_result 提交的展示方案
 * （视图类型、编码、12 列网格布局），并按 executionId / SQL 文本把视图关联到
 * data_run_sql 的查询结果（columns / rows）。若尚无展示方案但已成功执行查询，
 * 回退为单张表格展示最新结果，保证右侧结果区不会停留在空白。
 */
import type { MessageEntry, Part, ToolPart } from '../../types/agent-backend';

export type AskDataViewType = 'table' | 'bar' | 'line' | 'area' | 'pie' | 'scatter' | 'kpi';

const VIEW_TYPES: readonly AskDataViewType[] = ['table', 'bar', 'line', 'area', 'pie', 'scatter', 'kpi'];

export const ASK_DATA_VIEW_TYPE_LABELS: Record<AskDataViewType, string> = {
  table: '表格',
  bar: '柱状图',
  line: '折线图',
  area: '面积图',
  pie: '饼图',
  scatter: '散点图',
  kpi: '指标卡'
};

export const ASK_DATA_GRID_COLUMNS = 12;

export interface AskDataLayout {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AskDataEncoding {
  x?: string;
  y?: string[];
  series?: string;
  name?: string;
  value?: string;
  unit?: string;
}

export interface AskDataViewSpec {
  id: string;
  type: AskDataViewType;
  title?: string;
  sql: string;
  executionId?: string;
  layout: AskDataLayout;
  encoding?: AskDataEncoding;
  note?: string;
}

export interface AskDataQueryResult {
  executionId?: string;
  /** 该次执行可匹配的 SQL 文本（executedSql / submittedSql / optimizedSql / 入参 sql） */
  sqls: string[];
  columns: string[];
  rows: string[][];
}

export interface AskDataResolvedView extends AskDataViewSpec {
  data: AskDataQueryResult | null;
}

export interface AskDataDashboard {
  title?: string;
  views: AskDataResolvedView[];
  /** 展示方案所在 part 的标识，用于外部按 revision 判断是否需要重置视图状态 */
  revision: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function parseJsonRecord(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return null;
  }
}

/** 仅用于匹配同一 SQL 文本：去首尾空白、末尾分号与多余空白。 */
export function normalizeSqlText(sql: string): string {
  return String(sql ?? '')
    .trim()
    .replace(/;\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function asToolPart(part: Part): ToolPart | null {
  return part && part.type === 'tool' ? (part as ToolPart) : null;
}

function stateOf(part: ToolPart): {
  status?: string;
  input: Record<string, unknown>;
  output?: string;
  error?: string;
} {
  const state = (part as unknown as { state?: Record<string, unknown> }).state ?? {};
  return {
    status: typeof state.status === 'string' ? state.status : undefined,
    input: asRecord(state.input) ?? {},
    output: typeof state.output === 'string' ? state.output : undefined,
    error: typeof state.error === 'string' ? state.error : undefined
  };
}

interface QueryEvent {
  kind: 'query';
  seq: number;
  partId: string;
  query: AskDataQueryResult;
}

interface PresentEvent {
  kind: 'present';
  seq: number;
  partId: string;
  title?: string;
  rawViews: unknown[];
}

type DashboardEvent = QueryEvent | PresentEvent;

function normalizeType(value: unknown): AskDataViewType {
  const type = typeof value === 'string' ? value.trim() : '';
  return (VIEW_TYPES as readonly string[]).includes(type) ? (type as AskDataViewType) : 'table';
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  if (!Array.isArray(value)) return undefined;
  const list: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim() && !list.includes(item.trim())) list.push(item.trim());
  }
  return list.length > 0 ? list : undefined;
}

function normalizeEncoding(value: unknown): AskDataEncoding | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const out: AskDataEncoding = {};
  for (const key of ['x', 'series', 'name', 'value', 'unit'] as const) {
    const item = record[key];
    if (typeof item === 'string' && item.trim()) out[key] = item.trim();
  }
  const y = normalizeStringList(record.y);
  if (y) out.y = y;
  return Object.keys(out).length > 0 ? out : undefined;
}

function toInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Math.trunc(Number(value));
  return null;
}

function normalizeLayout(value: unknown): AskDataLayout | null {
  const record = asRecord(value);
  if (!record) return null;
  const x = toInt(record.x);
  const y = toInt(record.y);
  const w = toInt(record.w);
  const h = toInt(record.h);
  if (x === null || y === null || w === null || h === null) return null;
  const clampedX = Math.min(Math.max(x, 0), ASK_DATA_GRID_COLUMNS - 1);
  const clampedW = Math.min(Math.max(w, 1), ASK_DATA_GRID_COLUMNS - clampedX);
  return {
    x: clampedX,
    y: Math.max(y, 0),
    w: clampedW,
    h: Math.min(Math.max(h, 1), 12)
  };
}

function overlaps(a: AskDataLayout, b: AskDataLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * 解析视图列表：缺失/非法布局回退为顺序纵向堆叠（整行宽、高 6），
 * 重叠布局按声明顺序向下顺延，避免渲染时卡片互相覆盖。
 */
function normalizeViewSpecs(rawViews: unknown[]): AskDataViewSpec[] {
  const specs: AskDataViewSpec[] = [];
  let cursorY = 0;
  rawViews.forEach((raw, index) => {
    const record = asRecord(raw);
    if (!record) return;
    const fallbackLayout: AskDataLayout = { x: 0, y: cursorY, w: ASK_DATA_GRID_COLUMNS, h: 6 };
    const layout = normalizeLayout(record.layout) ?? fallbackLayout;
    const id =
      typeof record.id === 'string' && record.id.trim() ? record.id.trim() : `view-${index + 1}`;
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : undefined;
    const sql = typeof record.sql === 'string' ? record.sql.trim() : '';
    const executionId =
      typeof record.executionId === 'string' && record.executionId.trim() ? record.executionId.trim() : undefined;
    const note = typeof record.note === 'string' && record.note.trim() ? record.note.trim() : undefined;
    const encoding = normalizeEncoding(record.encoding);
    const spec: AskDataViewSpec = {
      id,
      type: normalizeType(record.type),
      ...(title ? { title } : {}),
      sql,
      ...(executionId ? { executionId } : {}),
      layout,
      ...(encoding ? { encoding } : {}),
      ...(note ? { note } : {})
    };
    specs.push(spec);
    cursorY = Math.max(cursorY, layout.y + layout.h);
  });

  // 消除重叠：按声明顺序依次放置，冲突时下移到所有重叠卡片底部之下
  const placed: AskDataViewSpec[] = [];
  for (const spec of specs) {
    let layout = { ...spec.layout };
    let guard = 0;
    while (placed.some(item => overlaps(item.layout, layout)) && guard < specs.length * 2) {
      const bottom = Math.max(
        ...placed.filter(item => overlaps(item.layout, layout)).map(item => item.layout.y + item.layout.h)
      );
      layout = { ...layout, y: bottom };
      guard += 1;
    }
    placed.push({ ...spec, layout });
  }
  return placed;
}

function collectEvents(messages: MessageEntry[]): DashboardEvent[] {
  const events: DashboardEvent[] = [];
  let seq = 0;
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      const toolPart = asToolPart(part);
      if (!toolPart) continue;
      const tool = typeof toolPart.tool === 'string' ? toolPart.tool : '';
      const state = stateOf(toolPart);
      const partId = toolPart.id || `${toolPart.messageID ?? message.info?.id ?? 'part'}-${seq}`;
      if (tool === 'data_run_sql' || tool === 'data-run-sql') {
        const root = parseJsonRecord(state.output);
        const data = asRecord(root?.data);
        const execution = asRecord(data?.execution);
        if (!data || data.ok === false || !execution) {
          seq += 1;
          continue;
        }
        if (execution.success === false || execution.status === 'FAILED') {
          seq += 1;
          continue;
        }
        const columns = Array.isArray(execution.columns) ? execution.columns.map(column => String(column)) : [];
        const rowsRaw = Array.isArray(execution.rows) ? execution.rows : [];
        const rows = rowsRaw
          .filter((row): row is unknown[] => Array.isArray(row))
          .map(row => row.map(cell => (cell === null || cell === undefined ? '' : String(cell))));
        if (columns.length === 0) {
          seq += 1;
          continue;
        }
        const sqls: string[] = [];
        for (const candidate of [data.executedSql, data.submittedSql, data.optimizedSql, state.input.sql]) {
          if (typeof candidate === 'string' && candidate.trim() && !sqls.includes(candidate)) sqls.push(candidate);
        }
        const executionIdCandidate = execution.executionId ?? data.executionId;
        const executionId =
          typeof executionIdCandidate === 'string' && executionIdCandidate.trim()
            ? executionIdCandidate.trim()
            : undefined;
        events.push({
          kind: 'query',
          seq,
          partId,
          query: {
            ...(executionId ? { executionId } : {}),
            sqls,
            columns,
            rows
          }
        });
        seq += 1;
        continue;
      }
      if (tool === 'data_present_result' || tool === 'data-present-result') {
        const completed = state.status === 'completed' || Boolean(state.output);
        if (!completed || state.status === 'error') {
          seq += 1;
          continue;
        }
        const root = parseJsonRecord(state.output);
        const data = asRecord(root?.data);
        const outputViews = Array.isArray(data?.views) ? data.views : undefined;
        const inputViews = Array.isArray(state.input.views) ? state.input.views : undefined;
        const rawViews = outputViews ?? inputViews;
        if (!rawViews || rawViews.length === 0) {
          seq += 1;
          continue;
        }
        const titleCandidate = data?.title ?? state.input.title;
        const title = typeof titleCandidate === 'string' && titleCandidate.trim() ? titleCandidate.trim() : undefined;
        events.push({ kind: 'present', seq, partId, ...(title ? { title } : {}), rawViews });
        seq += 1;
        continue;
      }
      seq += 1;
    }
  }
  return events;
}

function resolveQueryForView(spec: AskDataViewSpec, queries: QueryEvent[]): AskDataQueryResult | null {
  const reversed = [...queries].reverse();
  if (spec.executionId) {
    const hit = reversed.find(event => event.query.executionId === spec.executionId);
    if (hit) return hit.query;
  }
  const normalized = normalizeSqlText(spec.sql);
  if (normalized) {
    const hit = reversed.find(event => event.query.sqls.some(sql => normalizeSqlText(sql) === normalized));
    if (hit) return hit.query;
  }
  return null;
}

/**
 * 轻量签名：仅包含与看板相关的工具 part 的 id / 状态 / 输出长度。
 * 消息流式增量（文本 delta）不会改变签名，调用方可用它避免每个 token 都重新解析大段查询结果 JSON。
 */
export function askDataDashboardSignature(messages: MessageEntry[] | undefined | null): string {
  const tokens: string[] = [];
  for (const message of messages ?? []) {
    for (const part of message.parts ?? []) {
      const toolPart = asToolPart(part);
      if (!toolPart) continue;
      const tool = typeof toolPart.tool === 'string' ? toolPart.tool : '';
      if (tool !== 'data_run_sql' && tool !== 'data-run-sql' && tool !== 'data_present_result' && tool !== 'data-present-result') {
        continue;
      }
      const state = stateOf(toolPart);
      tokens.push(`${toolPart.id}|${tool}|${state.status ?? ''}|${state.output?.length ?? 0}`);
    }
  }
  return tokens.join(';');
}

/**
 * 从会话消息构建右侧看板。
 *
 * 规则：取最后一条完成的展示方案；若其后又有更新的成功查询（智能体未提交新方案），
 * 回退为最新查询结果的表格展示。没有任何可用结果时返回 null。
 */
export function buildAskDataDashboard(messages: MessageEntry[] | undefined | null): AskDataDashboard | null {
  const events = collectEvents(messages ?? []);
  const queries = events.filter((event): event is QueryEvent => event.kind === 'query');
  const presentations = events.filter((event): event is PresentEvent => event.kind === 'present');
  const lastPresentation = presentations.at(-1);
  const lastQuery = queries.at(-1);

  if (lastPresentation && (!lastQuery || lastPresentation.seq > lastQuery.seq)) {
    const specs = normalizeViewSpecs(lastPresentation.rawViews);
    const views: AskDataResolvedView[] = specs.map(spec => ({
      ...spec,
      data: resolveQueryForView(spec, queries)
    }));
    return {
      ...(lastPresentation.title ? { title: lastPresentation.title } : {}),
      views,
      revision: lastPresentation.partId
    };
  }

  if (lastQuery) {
    const fallbackSql = lastQuery.query.sqls[0] ?? '';
    const view: AskDataResolvedView = {
      id: 'latest-query',
      type: 'table',
      title: '查询结果',
      sql: fallbackSql,
      ...(lastQuery.query.executionId ? { executionId: lastQuery.query.executionId } : {}),
      layout: { x: 0, y: 0, w: ASK_DATA_GRID_COLUMNS, h: 8 },
      data: lastQuery.query
    };
    return { views: [view], revision: lastQuery.partId };
  }

  return null;
}
