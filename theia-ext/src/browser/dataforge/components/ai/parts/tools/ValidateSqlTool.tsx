/**
 * 校验 SQL 过程行：SQL 用独立代码框展示，其他参数（expectations 等）与输出各自分段展示，
 * 不再把 sql 混在「输入」JSON 中。
 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIOSection, type TriggerTitle } from '../BasicTool';
import { firstLine, splitSqlToolInput, toolDisplayName } from '../tool-presentation';
import type { ToolProps } from '../ToolRegistry';

function formatParams(value: Record<string, unknown>): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

const ValidateSqlTool: React.FC<ToolProps> = ({ tool, input, output, error, status, open, onOpenChange }) => {
  const { sql, params } = useMemo(() => splitSqlToolInput(input), [input]);
  const hasParams = Object.keys(params).length > 0;
  const paramsText = useMemo(() => (hasParams ? formatParams(params) : ''), [hasParams, params]);
  const rawOutput = error || output || '';
  const hasDetails = !!sql || hasParams || !!rawOutput;

  const trigger: TriggerTitle = useMemo(
    () => ({ title: toolDisplayName(tool, '校验 SQL'), subtitle: firstLine(sql) || undefined }),
    [tool, sql]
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
          {sql && (
            <ToolIOSection label="SQL" copyText={sql} textClassName="ai-panel__tool-io-text--command" />
          )}
          {sql && (hasParams || rawOutput) && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
          {hasParams && <ToolIOSection label="参数" copyText={paramsText} />}
          {hasParams && rawOutput && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
          {rawOutput && (
            <ToolIOSection
              label="输出"
              copyText={rawOutput}
              textClassName={error ? 'ai-panel__tool-io-text--error' : ''}
            />
          )}
        </div>
      ) : null}
    </BasicTool>
  );
};

export default React.memo(ValidateSqlTool);
