/**
 * 连续的 read/glob/grep/list 合并为一个上下文过程组。
 * 折叠头：正在读取上下文 / 已读取上下文 + 数量；展开后是普通工具子行。
 */

import React, { useState, useMemo, useCallback } from 'react';
import CollapsibleHeader from './CollapsibleHeader';
import TextShimmer from './TextShimmer';
import ToolIcon from './ToolIcon';
import type { ToolPart } from '../../../types/agent-backend';
import { summarizeToolInput, toolDisplayName } from './tool-presentation';

export interface ContextToolGroupProps {
  parts: ToolPart[];
  busy?: boolean;
  onSizeChange?: () => void;
}

function contextToolSummary(parts: ToolPart[]): string {
  let read = 0;
  let search = 0;
  let list = 0;
  for (const part of parts) {
    if (part.tool === 'read') read++;
    else if (part.tool === 'glob' || part.tool === 'grep') search++;
    else if (part.tool === 'list') list++;
  }
  return [read ? `${read} 次读取` : '', search ? `${search} 次搜索` : '', list ? `${list} 个目录` : '']
    .filter(Boolean)
    .join(' · ');
}

const ContextToolGroup: React.FC<ContextToolGroupProps> = ({ parts, busy, onSizeChange }) => {
  const [open, setOpen] = useState(false);
  const pending = useMemo(
    () => !!busy || parts.some(p => p.state.status === 'pending' || p.state.status === 'running'),
    [busy, parts]
  );
  const summary = useMemo(() => contextToolSummary(parts), [parts]);
  const title = pending ? '正在读取上下文' : '已读取上下文';

  const handleToggle = useCallback(() => {
    setOpen(prev => !prev);
    onSizeChange?.();
  }, [onSizeChange]);

  return (
    <div
      className={`ai-panel__context-tool-group ${open ? 'ai-panel__context-tool-group--expanded' : ''}`}
      data-timeline-part-ids={parts.map(p => p.id).join(',')}
    >
      <CollapsibleHeader
        open={open}
        onToggle={handleToggle}
        leadingIcon={<ToolIcon tool="read" />}
        className="ai-panel__context-tool-group-trigger"
      >
        <span className="ai-panel__context-tool-group-label">
          <TextShimmer text={title} active={pending} />
        </span>
        {!pending && summary && (
          <>
            <span className="ai-panel__basic-tool-separator" aria-hidden="true" />
            <span className="ai-panel__context-tool-group-summary">{summary}</span>
          </>
        )}
      </CollapsibleHeader>
      {open && (
        <div className="ai-panel__context-tool-group-list">
          {parts.map((part, idx) => {
            const state = part.state as any;
            const input = (state.input ?? {}) as Record<string, unknown>;
            const isRunning = state.status === 'pending' || state.status === 'running';
            const subtitle = summarizeToolInput(part.tool, input, state.metadata);
            return (
              <div className="ai-panel__context-tool-group-item" key={part.id || idx} data-state={state.status}>
                <span className="ai-panel__context-tool-group-icon"><ToolIcon tool={part.tool} /></span>
                <span className="ai-panel__basic-tool-title">
                  <TextShimmer text={toolDisplayName(part.tool)} active={isRunning} />
                </span>
                {subtitle && (
                  <>
                    <span className="ai-panel__basic-tool-separator" aria-hidden="true" />
                    <span className="ai-panel__basic-tool-subtitle">
                      <TextShimmer text={subtitle} active={isRunning} />
                    </span>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default React.memo(ContextToolGroup);
