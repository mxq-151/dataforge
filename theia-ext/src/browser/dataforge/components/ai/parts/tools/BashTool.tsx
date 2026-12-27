/** Shell 过程行：描述优先，展开后显示命令与输出。 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIOSection, type TriggerTitle } from '../BasicTool';
import { firstLine } from '../tool-presentation';
import type { ToolProps } from '../ToolRegistry';

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

const BashTool: React.FC<ToolProps> = ({ input, metadata, output, error, status, open, onOpenChange }) => {
  const command = String(input.command ?? metadata.command ?? '');
  const description = firstLine(input.description) || firstLine(command);
  const rawOutput = stripAnsi(output || error || '').replace(/\r\n?/g, '\n');
  const hasDetails = !!command || !!rawOutput;

  const trigger: TriggerTitle = useMemo(
    () => ({ title: '运行命令', subtitle: description || undefined }),
    [description]
  );

  return (
    <BasicTool
      toolName="bash"
      status={status}
      trigger={trigger}
      errorSummary={error}
      hideDetails={!hasDetails}
      open={open}
      onOpenChange={onOpenChange}
    >
      {hasDetails ? (
        <div className="ai-panel__bash-output">
          <div className="ai-panel__tool-io">
            {command && (
              <ToolIOSection label="命令" copyText={command} textClassName="ai-panel__tool-io-text--command" />
            )}
            {command && rawOutput && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
            {rawOutput && (
              <ToolIOSection
                label="输出"
                copyText={rawOutput}
                textClassName={error ? 'ai-panel__tool-io-text--error' : ''}
              />
            )}
          </div>
        </div>
      ) : null}
    </BasicTool>
  );
};

export default React.memo(BashTool);
