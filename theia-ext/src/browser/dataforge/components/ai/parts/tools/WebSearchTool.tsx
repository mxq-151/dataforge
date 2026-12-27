/** 网页搜索过程行：查询与结果链接。 */
import React, { useMemo } from 'react';
import BasicTool, { ToolIO, ToolIOSection } from '../BasicTool';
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
          <ToolIOSection label="结果" copyText={links.join('\n')} className="ai-panel__websearch-results">
            <div className="ai-panel__websearch-links">
              {links.map((url, i) => (
                <a key={i} href={url} target="_blank" rel="noopener noreferrer" className="ai-panel__websearch-link">
                  {url}
                </a>
              ))}
            </div>
          </ToolIOSection>
        </div>
      ) : (
        <ToolIO input={input} output={output} error={error} />
      )}
    </BasicTool>
  );
};

export default React.memo(WebSearchTool);
