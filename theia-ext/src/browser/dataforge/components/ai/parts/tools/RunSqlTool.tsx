/**
 * 执行 SQL 过程行（内置校验门禁）：
 * 分段展示 提交校验的 SQL / 校验参数 / 校验结果 / 优化后 SQL（如有）/ 执行结果，
 * 每个文本框右上角带复制图标；数据来自 data_run_sql 返回体（output 为 {ok,data,error} JSON）。
 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIOSection, type TriggerTitle } from '../BasicTool';
import { firstLine, toolDisplayName } from '../tool-presentation';
import type { ToolProps } from '../ToolRegistry';

function parseOutputData(output?: string): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const parsed = JSON.parse(output) as { data?: unknown };
    return parsed && typeof parsed === 'object' && parsed.data && typeof parsed.data === 'object'
      ? (parsed.data as Record<string, unknown>)
      : null;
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
  const execution = data?.execution;
  const issues = data?.issues;
  const optimizedSql = typeof data?.optimizedSql === 'string' ? data.optimizedSql : '';
  const rawOutput = error || output || '';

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
    if (isNonEmptyObject(execution)) return formatJson(execution);
    if (typeof data?.errorMessage === 'string' && data.errorMessage) return data.errorMessage;
    if (typeof data?.message === 'string' && data.message) return data.message;
    return '';
  }, [execution, data?.errorMessage, data?.message]);

  // 输出存在但无法解析时按原始输出展示，避免丢信息。
  const fallbackOutput = !data && rawOutput ? rawOutput : '';
  const hasOptimized = !!optimizedSql && optimizedSql !== submittedSql;
  const hasDetails = !!submittedSql || !!paramsText || !!validationText || hasOptimized || !!executionText || !!fallbackOutput;

  const trigger: TriggerTitle = useMemo(
    () => ({ title: toolDisplayName(tool, '执行 SQL'), subtitle: firstLine(submittedSql) || undefined }),
    [tool, submittedSql]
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
          {fallbackOutput && (
            <>
              {(submittedSql || paramsText || validationText || hasOptimized || executionText) && (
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
