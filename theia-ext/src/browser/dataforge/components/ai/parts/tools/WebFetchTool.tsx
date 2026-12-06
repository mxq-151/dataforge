/** 网页获取过程行：URL 作为摘要，展开可查看结果。 */
import React from 'react';
import BasicTool, { ToolIO } from '../BasicTool';
import type { ToolProps } from '../ToolRegistry';

const WebFetchTool: React.FC<ToolProps> = ({ input, output, error, status, open, onOpenChange }) => {
  const url = String(input.url ?? '');
  return (
    <BasicTool
      toolName="webfetch"
      status={status}
      trigger={{ title: '网页获取', subtitle: url || undefined }}
      errorSummary={error}
      hideDetails={!output && !error}
      open={open}
      onOpenChange={onOpenChange}
    >
      <ToolIO output={output} error={error} showInput={false} />
    </BasicTool>
  );
};

export default React.memo(WebFetchTool);
