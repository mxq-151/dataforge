/** 工具失败行：与普通工具共用过程行，错误首行直接显示在摘要中。 */
import React from 'react';
import BasicTool, { ToolIO } from './BasicTool';
import { firstLine, toolDisplayName } from './tool-presentation';

export interface ToolErrorCardProps {
  tool: string;
  error?: string;
  title?: string;
  subtitle?: string;
  defaultOpen?: boolean;
}

const ToolErrorCard: React.FC<ToolErrorCardProps> = ({ tool, error, title, subtitle, defaultOpen = false }) => {
  const message = error || '未知错误';
  const summary = firstLine(subtitle || message.replace(/^Error:\s*/i, ''), 240);
  return (
    <div className="ai-panel__tool-part-wrapper ai-panel__tool-error" data-tool-error={tool}>
      <BasicTool
        toolName={tool}
        status="error"
        defaultOpen={defaultOpen}
        errorSummary={summary}
        trigger={{ title: title || toolDisplayName(tool), subtitle: summary }}
      >
        <ToolIO output={message} error={message} showInput={false} />
      </BasicTool>
    </div>
  );
};

export default React.memo(ToolErrorCard);
