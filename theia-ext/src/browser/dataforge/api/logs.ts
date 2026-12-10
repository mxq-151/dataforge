/**
 * 统一日志访问层（dataforge-server /api/telemetry/v1/logs/query）。
 *
 * 服务端 `telemetry` 重组后不再提供 `/api/logs/*`；这里保留原 `queryLogs`
 * 的调用形状，内部映射到 v1 契约，调用方（任务实例详情、诊断入口）无需改动。
 *
 * v1 日志查询必须显式给出：
 * - `target`：serviceType / componentId / hostId；
 * - `dataType`：log.service（服务自身日志）或 log.task（任务日志）；
 * - `stream`：stdout / stderr / slowquery。
 */

import { request } from './index';
import type { ApiResponse } from './types';

export interface LogQueryParams {
  sourceId?: string;
  serviceType?: string;
  cluster?: string;
  componentRole?: string;
  logKind?: string;
  ref?: Record<string, string>;
  timeRange?: { start?: string; end?: string };
  keyword?: string;
  cursor?: string;
  limit?: number;
  maxBytes?: number;
}

export interface LogQueryResultVO {
  sourceId: string;
  serviceType: string;
  cluster: string;
  componentRole: string;
  logKind: string;
  content: string;
  lines: string[];
  lineCount: number;
  byteSize: number;
  nextCursor?: string;
  hasMore: boolean;
  truncated: boolean;
  degraded: boolean;
  degradationReason?: string;
  errorCode?: string;
  resolvedHost?: string;
  resolvedPath?: string;
  elapsedMs: number;
  message?: string;
}

type TelemetryOutcome = 'ok' | 'unavailable' | 'not_implemented' | 'failed';

interface TelemetryLogEntry {
  timestamp?: string | null;
  stream?: string;
  hostId?: string;
  message?: string;
  fields?: Record<string, string>;
}

interface TelemetryLogData {
  dataType?: string;
  stream?: string;
  resultState?: string;
  entries?: TelemetryLogEntry[];
  entryCount?: number;
}

interface TelemetryLogResponse {
  outcome: TelemetryOutcome;
  retryable?: boolean;
  data?: TelemetryLogData | null;
  error?: {
    code?: string;
    message?: string;
    /** 后端 telemetry 错误字段名固定为 requirements。 */
    requirements?: { kind?: string; key?: string; description?: string }[];
  } | null;
  meta?: {
    elapsedMs?: number;
    degraded?: boolean;
    truncated?: boolean;
    cursor?: string | null;
    scan?: { bytes?: number; lines?: number } | null;
    warnings?: { code?: string; message?: string }[];
  } | null;
}

const COMPONENT_BY_ROLE: Record<string, string> = {
  worker: 'ds.worker',
  driver: 'spark.driver',
  executor: 'spark.executor',
  job_manager: 'flink.jobmanager',
  task_manager: 'flink.taskmanager',
  fe: 'doris.fe',
  be: 'doris.be',
  cn: 'starrocks.cn',
  server: 'clickhouse.server',
  master: 'hbase.master',
  regionserver: 'hbase.regionserver',
  broker: 'kafka.broker',
  controller: 'kafka.controller',
  bookkeeper: 'pulsar.bookkeeper',
  proxy: 'pulsar.proxy'
};

function componentIdOf(serviceType: string, componentRole?: string): string {
  if (!componentRole) return `${serviceType}.server`;
  if (serviceType === 'flink') {
    if (componentRole === 'job_manager') return 'flink.jobmanager';
    if (componentRole === 'task_manager') return 'flink.taskmanager';
  }
  if (serviceType === 'starrocks' && componentRole === 'fe') return 'starrocks.fe';
  if (serviceType === 'starrocks' && componentRole === 'be') return 'starrocks.be';
  return COMPONENT_BY_ROLE[componentRole] ?? `${serviceType}.${componentRole}`;
}

function dataTypeOf(serviceType: string, logKind?: string): { dataType: string; stream: string } {
  const kind = (logKind ?? 'runtime').toLowerCase();
  if (kind === 'slowquery' || kind === 'audit') return { dataType: 'log.service', stream: 'slowquery' };
  if (kind === 'stderr') return { dataType: 'log.service', stream: 'stderr' };
  if (kind === 'aggregate' || serviceType === 'ds') return { dataType: 'log.task', stream: 'stdout' };
  // runtime / stdout / exception 一律先按服务 stdout 取；异常摘要请走由诊断 agent 的 exceptions 通道。
  return { dataType: 'log.service', stream: 'stdout' };
}

function refsOf(params: LogQueryParams, serviceType: string): Record<string, string> {
  const refs = { ...(params.ref ?? {}) };
  if (serviceType === 'ds') {
    if (refs.taskInstanceId && !refs.jobId) refs.jobId = refs.taskInstanceId;
    delete refs.taskInstanceId;
  }
  return refs;
}

function degradationMessage(response: TelemetryLogResponse): string {
  const code = response.error?.code ? `${response.error.code}: ` : '';
  const message = response.error?.message || '上游日志源不可用';
  const missingRequirements = (response.error?.requirements ?? []).map(item => item.description || item.key || '').filter(Boolean);
  return `日志暂不可用: ${code}${message}${missingRequirements.length > 0 ? `（${missingRequirements.join('；')}）` : ''}`;
}

/** 统一检索：内部走 telemetry v1，返回原 LogQueryResultVO 形状。 */
export async function queryLogs(params: LogQueryParams): Promise<ApiResponse<LogQueryResultVO>> {
  const serviceType = params.serviceType || 'ds';
  const componentRole = params.componentRole || '';
  const logKind = params.logKind || 'runtime';
  const { dataType, stream } = dataTypeOf(serviceType, logKind);
  const body = {
    mode: 'data',
    dataType,
    stream,
    target: {
      serviceType,
      componentId: componentIdOf(serviceType, componentRole),
      hostId: 'cluster'
    },
    ref: refsOf(params, serviceType),
    keywords: params.keyword ? [params.keyword] : undefined,
    timeRange: params.timeRange,
    cursor: params.cursor,
    limit: params.limit,
    maxBytes: params.maxBytes,
    includeBackendCandidates: true
  };

  try {
    const envelope = await request<ApiResponse<TelemetryLogResponse>>('/api/telemetry/v1/logs/query', {
      method: 'POST',
      body: JSON.stringify(body),
      suppressError: true
    });
    const response = envelope?.data;
    const base: LogQueryResultVO = {
      sourceId: '',
      serviceType,
      cluster: params.cluster || 'default',
      componentRole,
      logKind,
      content: '',
      lines: [],
      lineCount: 0,
      byteSize: 0,
      nextCursor: undefined,
      hasMore: false,
      truncated: false,
      degraded: false,
      elapsedMs: response?.meta?.elapsedMs ?? 0
    };

    if (!response || response.outcome !== 'ok' || !response.data) {
      const message = response ? degradationMessage(response) : '日志查询失败：响应为空';
      return {
        code: 200,
        message: 'success',
        data: {
          ...base,
          content: message,
          lines: [message],
          lineCount: 1,
          degraded: true,
          degradationReason: response?.error?.message,
          errorCode: response?.error?.code,
          message: response?.error?.message
        }
      };
    }

    const lines = (response.data.entries ?? []).map(entry => entry.message ?? '').filter(line => line.length > 0);
    const host = (response.data.entries ?? []).find(entry => entry.hostId)?.hostId;
    return {
      code: 200,
      message: 'success',
      data: {
        ...base,
        content: lines.join('\n'),
        lines,
        lineCount: lines.length,
        byteSize: response.meta?.scan?.bytes ?? 0,
        nextCursor: response.meta?.cursor ?? undefined,
        hasMore: Boolean(response.meta?.cursor),
        truncated: Boolean(response.meta?.truncated),
        degraded: Boolean(response.meta?.degraded),
        degradationReason:
          response.meta?.warnings
            ?.map(item => item.message)
            .filter(Boolean)
            .join('; ') || undefined,
        resolvedHost: host
      }
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      code: 200,
      message: 'success',
      data: {
        sourceId: '',
        serviceType,
        cluster: params.cluster || 'default',
        componentRole,
        logKind,
        content: `日志暂不可用: ${message}`,
        lines: [`日志暂不可用: ${message}`],
        lineCount: 1,
        byteSize: 0,
        hasMore: false,
        truncated: false,
        degraded: true,
        degradationReason: message,
        elapsedMs: 0,
        message
      }
    };
  }
}
