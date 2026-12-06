/**
 * 思考过程行：与工具行共用 24px 过程记录样式。
 * 折叠时显示最近一段摘要，展开后显示完整 Markdown；不再使用紫色卡片和徽章。
 */

import React, { useState, useMemo, useCallback, useSyncExternalStore } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import PacedMarkdown from './PacedMarkdown';
import { markdownComponents } from './markdownComponents';
import { usePartsData } from './PartsDataContext';
import TextShimmer from './TextShimmer';
import ToolIcon from './ToolIcon';
import type { ReasoningPart, AssistantMessage } from '../../../types/agent-backend';
import type { MessagePartProps } from './ToolPartDisplay';
import CollapsibleHeader from './CollapsibleHeader';

const REMARK_PLUGINS = [remarkGfm];
const NOOP_UNSUBSCRIBE = () => undefined;

function cleanLine(value: string): string {
  return value
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function reasoningPreview(text: string, streaming: boolean): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(cleanLine).filter(Boolean);
  if (lines.length === 0) return '';
  // 流式时优先展示最近完成的一行，避免半句话长时间停留在标题中。
  const candidate = streaming && lines.length > 1 ? lines[lines.length - 2] : lines[lines.length - 1];
  return (candidate ?? '').slice(0, 260);
}

const ReasoningPartDisplay: React.FC<MessagePartProps> = ({ part, message }) => {
  const reasoningPart = part as ReasoningPart;
  const { readPartText, subscribePartText } = usePartsData();
  const [expanded, setExpanded] = useState(false);

  const streaming = useMemo(() => {
    if (message.role !== 'assistant') return false;
    return typeof (message as AssistantMessage).time.completed !== 'number';
  }, [message]);

  const streamID = reasoningPart.id;
  const subscribe = useCallback(
    (onChange: () => void) => subscribePartText?.(streamID, onChange) ?? NOOP_UNSUBSCRIBE,
    [subscribePartText, streamID]
  );
  const getText = useCallback(
    () => readPartText?.(streamID, reasoningPart) ?? (reasoningPart as any).text ?? '',
    [readPartText, streamID, reasoningPart]
  );
  const text = useSyncExternalStore(subscribe, getText, getText);
  const preview = useMemo(() => reasoningPreview(text, streaming), [text, streaming]);
  const label = streaming ? '正在思考' : '思考';

  if (!text) return null;

  return (
    <div
      className={`ai-panel__reasoning-part ${expanded ? 'ai-panel__reasoning-part--expanded' : ''}`}
      data-timeline-part-id={reasoningPart.id}
    >
      <CollapsibleHeader
        open={expanded}
        onToggle={() => setExpanded(prev => !prev)}
        leadingIcon={<ToolIcon tool="reasoning" />}
        className="ai-panel__reasoning-header"
      >
        <span className="ai-panel__reasoning-label">
          <TextShimmer text={label} active={streaming} />
        </span>
        {!expanded && preview && (
          <>
            <span className="ai-panel__basic-tool-separator" aria-hidden="true" />
            <span className="ai-panel__reasoning-preview">{preview}</span>
          </>
        )}
      </CollapsibleHeader>
      {expanded && (
        <div className="ai-panel__reasoning-content">
          {streaming ? (
            <PacedMarkdown text={text} cacheKey={reasoningPart.id} streaming={streaming} />
          ) : (
            <div className="ai-panel__markdown ai-panel__markdown--reasoning" key={reasoningPart.id}>
              <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
                {text}
              </ReactMarkdown>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default React.memo(ReasoningPartDisplay);
