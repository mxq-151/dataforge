/** 网页搜索过程行：查询与结果链接。 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIO } from '../BasicTool';
import type { ToolProps } from '../ToolRegistry';

function extractUrls(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"'`)\]]+/g);
  return matches ? Array.from(new Set(matches)) : [];
}

const WebSearchTool: React.FC<ToolProps> = ({ input, metadata, output, error, status, open, onOpenChange }) => {
  const query = String(input.query ?? '');
  const links = useMemo(() => extractUrls(output || ''), [output]);

  return (
    <BasicTool
      toolName="websearch"
      status={status}
      trigger={{ title: '网页搜索', subtitle: query || String(metadata.provider ?? '') || undefined }}
      errorSummary={error}
      open={open}
      onOpenChange={onOpenChange}
    >
      {links.length > 0 ? (
        <div className="ai-panel__tool-io">
          <div className="ai-panel__tool-io-section ai-panel__websearch-results">
            <span className="ai-panel__tool-io-label">结果</span>
            <div className="ai-panel__websearch-links">
              {links.map((url, i) => (
                <a key={i} href={url} target="_blank" rel="noopener noreferrer" className="ai-panel__websearch-link">
                  {url}
                </a>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <ToolIO input={input} output={output} error={error} />
      )}
    </BasicTool>
  );
};

export default React.memo(WebSearchTool);
