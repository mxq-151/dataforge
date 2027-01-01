/**
 * 智能问数查询结果补拉缓存（data_run_sql 摘要 → 完整结果）。
 *
 * dsh-agent 的 data_run_sql 摘要只返回前 N 行 preview；看板与工具卡按 executionId
 * 调用 GET /api/development/execution/result/{executionId} 补拉完整 columns/rows。
 * 后端执行结果存放在内存中，服务重启/多实例/权限不足时会失败，因此：
 * - 同一 executionId 并发请求去重（inFlight）；
 * - 成功结果缓存复用；
 * - 失败原因也缓存（不自动重试，避免死循环），由调用方降级展示 preview 并保留行数提示。
 */
import { getExecutionResult, parseSQLResultData } from '../../api/codeExecution';
import type { CodeExecutionResult } from '../../api/codeExecution';
import type { ApiResponse } from '../../api/types';

export interface AskDataFullExecution {
  columns: string[];
  rows: string[][];
}

export type AskDataExecutionFetcher = (executionId: string) => Promise<AskDataFullExecution>;

function normalizeRows(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((row): row is unknown[] => Array.isArray(row))
    .map(row => row.map(cell => (cell === null || cell === undefined ? '' : String(cell))));
}

/** 解析后端 /development/execution/result/{executionId} 响应；失败（过期/无权限/空结果）抛错。 */
export function parseAskDataExecutionResponse(
  response: ApiResponse<CodeExecutionResult> | null | undefined
): AskDataFullExecution {
  if (!response) throw new Error('获取执行结果失败');
  if (response.code !== 200) throw new Error(response.message || `获取执行结果失败（${response.code}）`);
  const data = response.data;
  if (!data) throw new Error('执行结果为空');
  if (data.status === 'FAILED' || data.success === false) {
    throw new Error(data.errorMessage || '执行结果不可用或已过期');
  }
  let columns = Array.isArray(data.columns) ? data.columns.map(column => String(column)) : [];
  let rowsRaw: unknown = data.rows;
  if (columns.length === 0 && data.resultData) {
    const parsed = parseSQLResultData(data.resultData);
    if (parsed && parsed.columns.length > 0) {
      columns = parsed.columns.map(column => String(column));
      rowsRaw = parsed.rows;
    }
  }
  if (columns.length === 0) throw new Error('执行结果为空或不含列信息');
  if (!Array.isArray(rowsRaw)) throw new Error('执行结果不含行数据');
  return { columns, rows: normalizeRows(rowsRaw) };
}

async function fetchAskDataExecutionResult(executionId: string): Promise<AskDataFullExecution> {
  return parseAskDataExecutionResponse(await getExecutionResult(executionId));
}

export class AskDataExecutionCache {
  private readonly results = new Map<string, AskDataFullExecution>();
  private readonly failures = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<AskDataFullExecution | null>>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(private readonly fetcher: AskDataExecutionFetcher = fetchAskDataExecutionResult) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getVersion = (): number => this.version;

  private emit(): void {
    this.version += 1;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (error) {
        console.error('[ask-data-executions] 订阅回调执行失败:', error);
      }
    }
  }

  getResult(executionId: string | undefined): AskDataFullExecution | undefined {
    if (!executionId) return undefined;
    return this.results.get(executionId);
  }

  getError(executionId: string | undefined): string | undefined {
    if (!executionId) return undefined;
    return this.failures.get(executionId);
  }

  isLoading(executionId: string | undefined): boolean {
    if (!executionId) return false;
    return this.inFlight.has(executionId);
  }

  /** 当前已加载的完整结果（只读视图，供 buildAskDataDashboard 合并）。 */
  getResults(): ReadonlyMap<string, AskDataFullExecution> {
    return this.results;
  }

  /** 加载完整结果：已成功/已失败/请求中均复用已有状态，不重复请求。 */
  load(executionId: string): Promise<AskDataFullExecution | null> {
    const id = typeof executionId === 'string' ? executionId.trim() : '';
    if (!id) return Promise.resolve(null);
    const existing = this.results.get(id);
    if (existing) return Promise.resolve(existing);
    if (this.failures.has(id)) return Promise.resolve(null);
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    return this.start(id);
  }

  /** 手动重试：清除失败缓存后重新加载（用于工具卡「重试」按钮）。 */
  reload(executionId: string): Promise<AskDataFullExecution | null> {
    const id = typeof executionId === 'string' ? executionId.trim() : '';
    if (!id) return Promise.resolve(null);
    const existing = this.results.get(id);
    if (existing) return Promise.resolve(existing);
    this.failures.delete(id);
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    return this.start(id);
  }

  private start(id: string): Promise<AskDataFullExecution | null> {
    // 先登记 inFlight 再在微任务中发起请求，避免 fetcher 同步抛错/重入导致 inFlight 残留。
    const task = Promise.resolve()
      .then(() => this.fetcher(id))
      .then(raw => {
        const columns = Array.isArray(raw?.columns) ? raw.columns.map(column => String(column)) : [];
        if (columns.length === 0) throw new Error('执行结果为空或不含列信息');
        const result: AskDataFullExecution = { columns, rows: normalizeRows(raw?.rows) };
        this.results.set(id, result);
        this.failures.delete(id);
        return result as AskDataFullExecution | null;
      })
      .catch(error => {
        this.failures.set(id, error instanceof Error ? error.message : String(error));
        return null;
      })
      .finally(() => {
        this.inFlight.delete(id);
        this.emit();
      });
    this.inFlight.set(id, task);
    this.emit();
    return task;
  }
}

/** 模块级单例：看板（AskDataView）与工具卡（RunSqlTool）共用同一份缓存/去重状态。 */
export const askDataExecutionCache = new AskDataExecutionCache();

export const subscribeAskDataExecutionCache = askDataExecutionCache.subscribe;
export const getAskDataExecutionCacheVersion = askDataExecutionCache.getVersion;
export const getAskDataExecutionResult = (executionId: string | undefined): AskDataFullExecution | undefined =>
  askDataExecutionCache.getResult(executionId);
export const getAskDataExecutionError = (executionId: string | undefined): string | undefined =>
  askDataExecutionCache.getError(executionId);
export const isAskDataExecutionLoading = (executionId: string | undefined): boolean =>
  askDataExecutionCache.isLoading(executionId);
export const getAskDataExecutionResults = (): ReadonlyMap<string, AskDataFullExecution> =>
  askDataExecutionCache.getResults();
export const loadAskDataExecutionResult = (executionId: string): Promise<AskDataFullExecution | null> =>
  askDataExecutionCache.load(executionId);
export const reloadAskDataExecutionResult = (executionId: string): Promise<AskDataFullExecution | null> =>
  askDataExecutionCache.reload(executionId);
