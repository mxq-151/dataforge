/**
 * 执行 SQL 过程行（内置校验门禁）：
 * 分段展示 提交校验的 SQL / 校验参数 / 校验结果 / 优化后 SQL（如有）/ 执行结果，
 * 每个文本框右上角带复制图标；数据来自 data_run_sql 返回体（output 为 {ok,data,error} JSON）。
 *
 * 兼容 dsh-agent 摘要输出：execution 可能只带前 N 行 preview（rowCount/truncated 标记完整行数），
 * 此时展示截断说明，并可按 executionId 加载完整结果（失败降级展示 preview）。
 */
import React, { useMemo, useSyncExternalStore } from 'react';
import BasicTool, { ToolIOSection, type TriggerTitle } from '../BasicTool';
import { firstLine, toolDisplayName } from '../tool-presentation';
import type { ToolProps } from '../ToolRegistry';
import { parseAskDataRunSqlExecution } from '../../../../views/ask-data/ask-data-model';
import {
  getAskDataExecutionCacheVersion,
  getAskDataExecutionError,
  getAskDataExecutionResult,
  isAskDataExecutionLoading,
  loadAskDataExecutionResult,
  reloadAskDataExecutionResult,
  subscribeAskDataExecutionCache
} from '../../../../views/ask-data/ask-data-executions';

function parseOutputData(output?: string): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed = JSON.parse(output) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.data && typeof record.data === 'object' && !Array.isArray(record.data)) {
      return record.data as Record<string, unknown>;
    }
    if ('stage' in record || 'execution' in record || 'validationParams' in record) {
      return record;
    }
    return null;
  } catch {
    return null;
  }
}

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length > 0;
}

const RunSqlTool: React.FC<ToolProps> = ({ tool, input, output, error, status, open, onOpenChange }) => {
  const submittedSql = typeof input.sql === 'string' ? input.sql : '';
  const data = useMemo(() => parseOutputData(output), [output]);
  const validationParams = data?.validationParams;
  const validation = data?.validation;
  const execution = useMemo(() => {
    const value = data?.execution;
    return isNonEmptyObject(value) ? value : null;
  }, [data]);
  const executionSummary = useMemo(() => parseAskDataRunSqlExecution(execution, data), [execution, data]);
  const executionId = executionSummary?.executionId;
  const executionCacheVersion = useSyncExternalStore(
    subscribeAskDataExecutionCache,
    getAskDataExecutionCacheVersion,
    getAskDataExecutionCacheVersion
  );
  const fullResultState = useMemo(
    () => ({
      result: executionId ? getAskDataExecutionResult(executionId) : undefined,
      error: executionId ? getAskDataExecutionError(executionId) : undefined,
      loading: executionId ? isAskDataExecutionLoading(executionId) : false
    }),
    [executionId, executionCacheVersion]
  );
  // 完整结果补拉成功后，用完整 columns/rows 替换摘要 preview 展示。
  const executionValue = useMemo(() => {
    if (execution && fullResultState.result) {
      return {
        ...execution,
        columns: fullResultState.result.columns,
        rows: fullResultState.result.rows,
        truncated: false
      };
    }
    return execution;
  }, [execution, fullResultState.result]);
  const issues = data?.issues;
  const optimizedSql = typeof data?.optimizedSql === 'string' ? data.optimizedSql : '';
  const rawOutput = error || output || '';
  const previewTruncated = !!executionSummary?.truncated;
  const previewNote = useMemo(() => {
    if (!executionSummary) return '';
    if (fullResultState.result) return `已加载完整结果：共 ${fullResultState.result.rows.length} 行`;
    return `仅展示前 ${executionSummary.previewRows.length} 行，共 ${executionSummary.rowCount} 行`;
  }, [executionSummary, fullResultState.result]);

  // 校验参数：优先展示工具返回的实际提交参数（validationParams）；无 output 时回退展示入参 expectations。
  const paramsValue = useMemo(() => {
    if (isNonEmptyObject(validationParams)) return validationParams;
    if (isNonEmptyObject(input.expectations)) return { expectations: input.expectations };
    return null;
  }, [validationParams, input.expectations]);
  const paramsText = useMemo(() => (paramsValue ? formatJson(paramsValue) : ''), [paramsValue]);

  const validationText = useMemo(() => {
    if (isNonEmptyObject(validation)) return formatJson(validation);
    if (isNonEmptyObject(issues)) return formatJson(issues);
    return '';
  }, [validation, issues]);

  const executionText = useMemo(() => {
    if (isNonEmptyObject(executionValue)) return formatJson(executionValue);
    if (typeof data?.errorMessage === 'string' && data.errorMessage) return data.errorMessage;
    if (typeof data?.message === 'string' && data.message) return data.message;
    return '';
  }, [executionValue, data?.errorMessage, data?.message]);

  // 输出存在但无法解析时按原始输出展示，避免丢信息。
  const fallbackOutput = !data && rawOutput ? rawOutput : '';
  const hasOptimized = !!optimizedSql && optimizedSql !== submittedSql;
  const hasDetails =
    !!submittedSql || !!paramsText || !!validationText || hasOptimized || !!executionText || previewTruncated || !!fallbackOutput;

  // 校验门禁未通过（stage=validate / passed=false）或修复轮次耗尽时只做了校验、未执行 SQL，标题显示「校验 SQL」。
  const validationOnly =
    !!data && (data.stage === 'validate' || data.passed === false || (data.repairExhausted === true && !data.execution));
  const trigger: TriggerTitle = useMemo(
    () => ({
      title: validationOnly ? toolDisplayName('data_validate_sql', '校验 SQL') : toolDisplayName(tool, '执行 SQL'),
      subtitle: firstLine(submittedSql) || undefined
    }),
    [tool, submittedSql, validationOnly]
  );

  return (
    <BasicTool
      toolName={tool}
      status={status}
      trigger={trigger}
      errorSummary={error}
      hideDetails={!hasDetails}
      open={open}
      onOpenChange={onOpenChange}
    >
      {hasDetails ? (
        <div className="ai-panel__tool-io">
          {submittedSql && (
            <ToolIOSection label="SQL" copyText={submittedSql} textClassName="ai-panel__tool-io-text--command" />
          )}
          {submittedSql && paramsText && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
          {paramsText && <ToolIOSection label="校验参数" copyText={paramsText} />}
          {paramsText && (validationText || executionText || hasOptimized) && (
            <span className="ai-panel__tool-io-divider" aria-hidden="true" />
          )}
          {validationText && <ToolIOSection label="校验结果" copyText={validationText} />}
          {validationText && (hasOptimized || executionText) && (
            <span className="ai-panel__tool-io-divider" aria-hidden="true" />
          )}
          {hasOptimized && (
            <ToolIOSection label="优化SQL" copyText={optimizedSql} textClassName="ai-panel__tool-io-text--command" />
          )}
          {hasOptimized && executionText && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
          {executionText && <ToolIOSection label="执行结果" copyText={executionText} />}
          {previewTruncated && (
            <>
              {executionText && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
              <div className="ai-panel__tool-io-section">
                <span className="ai-panel__tool-io-label">完整结果</span>
                <div className="ai-panel__tool-io-text">
                  <div>{previewNote}</div>
                  {fullResultState.error && !fullResultState.result && (
                    <div className="ai-panel__tool-io-text--error">
                      完整结果加载失败：{fullResultState.error}（已降级展示前 {executionSummary?.previewRows.length ?? 0} 行）
                    </div>
                  )}
                  {executionId && !fullResultState.result && (
                    <button
                      type="button"
                      className="ai-panel__dock-btn ai-panel__dock-btn--secondary"
                      disabled={fullResultState.loading}
                      onClick={() => {
                        if (fullResultState.error) {
                          void reloadAskDataExecutionResult(executionId);
                        } else {
                          void loadAskDataExecutionResult(executionId);
                        }
                      }}
                    >
                      {fullResultState.loading ? '加载中…' : fullResultState.error ? '重试加载完整结果' : '加载完整结果'}
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
          {fallbackOutput && (
            <>
              {(submittedSql || paramsText || validationText || hasOptimized || executionText || previewTruncated) && (
                <span className="ai-panel__tool-io-divider" aria-hidden="true" />
              )}
              <ToolIOSection
                label="输出"
                copyText={fallbackOutput}
                textClassName={error ? 'ai-panel__tool-io-text--error' : ''}
              />
            </>
          )}
        </div>
      ) : null}
    </BasicTool>
  );
};

export default React.memo(RunSqlTool);
