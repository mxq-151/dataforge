/**
 * 数据画像只读 SQL 执行器（前端渲染进程）。
 *
 * 复用平台代码执行接口，仅提交规划器生成的聚合 SELECT；按查询逐个执行、支持超时与降级，
 * 任何单条查询失败只记录错误，不阻断建模主流程。
 */
import {
  executeCode,
  getEngineTypeByDatasourceType,
  parseSQLResultData,
  pollUntilComplete
} from '../api/codeExecution';
import type { CodeExecutionResult } from '../api/codeExecution';
import { fetchAllDataSources } from '../api/datasource';
import type { DataProfileQuery, DataProfileQueryResult, DdlContext } from '@dataforge/contracts/ontology';

export interface DataProfileDatasourceInfo {
  datasourceId?: number
  datasourceName?: string
  datasourceType?: string
  engineType?: string
  databaseName?: string
}

export interface DataProfileQueryLog {
  profileId: string
  template: string
  ok: boolean
  error?: string
  elapsedMs?: number
}

export interface RunDataProfileOptions {
  context: DdlContext
  queries: DataProfileQuery[]
  datasourceId?: number
  datasourceName?: string
  engineType?: string
  databaseName?: string
  timeoutMs?: number
  concurrency?: number
  signal?: AbortSignal
  onLog?: (log: DataProfileQueryLog) => void
}

export interface RunDataProfileResult {
  results: DataProfileQueryResult[]
  datasource?: DataProfileDatasourceInfo
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

async function resolveDatasource(options: RunDataProfileOptions): Promise<DataProfileDatasourceInfo> {
  const datasourceId = options.datasourceId ?? options.context.datasourceId
  if (datasourceId === undefined || datasourceId === null) {
    throw new Error('DDL 上下文缺少 datasourceId，无法执行数据画像查询');
  }
  const response = await fetchAllDataSources()
  const list = response?.data ?? []
  const matched = list.find(item => Number(item.id) === Number(datasourceId))
  if (!matched) throw new Error(`未找到数据源 id=${datasourceId}，无法执行数据画像查询`)
  const datasourceType = matched.datasourceType ?? matched.connectionType ?? ''
  return {
    datasourceId: Number(matched.id),
    datasourceName: options.datasourceName || matched.datasourceName,
    datasourceType,
    engineType: options.engineType || getEngineTypeByDatasourceType(datasourceType),
    databaseName: options.databaseName || options.context.databaseName || matched.databaseName?.[0] || ''
  }
}

function coerceCell(value: unknown): string | number | boolean | null | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'number' || typeof value === 'boolean') return value
  const text = String(value).trim()
  if (!text) return undefined
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text)
    if (Number.isFinite(num)) return num
  }
  return text
}

function parseMetrics(result: CodeExecutionResult): { metrics: Record<string, unknown>; rowCount?: number } {
  let columns: string[] = []
  let rows: string[][] = []
  const parsed = parseSQLResultData(result.resultData ?? null)
  if (parsed) {
    columns = parsed.columns
    rows = parsed.rows
  } else if (Array.isArray(result.columns) && Array.isArray(result.rows)) {
    columns = result.columns.map(String)
    rows = result.rows.map(row => (Array.isArray(row) ? row.map(String) : []))
  }
  if (columns.length === 0 || rows.length === 0) return { metrics: {} }
  const first = rows[0]
  const metrics: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    const key = String(column ?? '').trim().toLowerCase()
    if (!key) return
    const value = coerceCell(first[index])
    if (value !== undefined) metrics[key] = value
  })
  return { metrics, rowCount: rows.length }
}

function withQueryTimeout<T>(
  timeoutMs: number,
  parentSignal: AbortSignal | undefined,
  worker: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onParentAbort = (): void => controller.abort()
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  return worker(controller.signal).catch(error => {
    if (timedOut) throw new Error(`数据画像查询超时（${Math.round(timeoutMs / 1000)} 秒）`)
    throw error
  }).finally(() => {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  })
}

async function executeSingleQuery(
  query: DataProfileQuery,
  datasource: DataProfileDatasourceInfo,
  timeoutMs: number,
  parentSignal: AbortSignal | undefined
): Promise<DataProfileQueryResult> {
  const startedAt = Date.now()
  try {
    const result = await withQueryTimeout(timeoutMs, parentSignal, async signal => {
      const body = {
        codeContent: query.sql,
        codeType: 'sql',
        engineType: datasource.engineType || getEngineTypeByDatasourceType(datasource.datasourceType),
        datasources: datasource.datasourceName ? [datasource.datasourceName] : [],
        remark: `ontology data profile ${query.profileId}`
      }
      const res = await executeCode(body, signal)
      if (res.code !== 200 || !res.data) {
        throw new Error(`执行失败：${res.message || `code=${res.code}`}`)
      }
      let data = res.data
      if (data.status === 'RUNNING' && data.executionId) {
        const polled = await pollUntilComplete(data.executionId, undefined, signal, 800, 300)
        data = polled.result
      }
      if (data.status !== 'SUCCESS') {
        const detail = data.errorMessage || data.outputLog?.split('\n').slice(-3).join(' ') || data.status
        throw new Error(String(detail).slice(0, 300))
      }
      const { metrics, rowCount } = parseMetrics(data)
      return { metrics, executionId: data.executionId, rowCount }
    })
    return {
      profileId: query.profileId,
      ok: true,
      ...(result.executionId ? { executionId: result.executionId } : {}),
      metrics: result.metrics,
      ...(result.rowCount !== undefined ? { rowCount: result.rowCount } : {})
    }
  } catch (error) {
    void startedAt
    return {
      profileId: query.profileId,
      ok: false,
      error: errorText(error).slice(0, 400)
    }
  }
}

export async function runDataProfileQueries(options: RunDataProfileOptions): Promise<RunDataProfileResult> {
  if (!options.queries || options.queries.length === 0) return { results: [] }
  let datasource: DataProfileDatasourceInfo
  try {
    datasource = await resolveDatasource(options)
  } catch (error) {
    return {
      results: options.queries.map(query => ({
        profileId: query.profileId,
        ok: false,
        error: errorText(error)
      }))
    }
  }
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 20_000)
  const concurrency = Math.max(1, Math.min(options.queries.length, options.concurrency ?? 2))
  const results: DataProfileQueryResult[] = new Array(options.queries.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= options.queries.length) return
      const query = options.queries[index]
      const startedAt = Date.now()
      const result = await executeSingleQuery(query, datasource, timeoutMs, options.signal)
      results[index] = result
      options.onLog?.({
        profileId: query.profileId,
        template: query.template,
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        elapsedMs: Date.now() - startedAt
      })
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return { results, datasource }
}
