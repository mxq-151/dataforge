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
import { reasoningPreview } from './reasoningPreview';
import { isReasoningStreaming } from './reasoningActivity';

const REMARK_PLUGINS = [remarkGfm];
const NOOP_UNSUBSCRIBE = () => undefined;

const ReasoningPartDisplay: React.FC<MessagePartProps> = ({ part, message, turnParts }) => {
  const reasoningPart = part as ReasoningPart;
  const { readPartText, subscribePartText } = usePartsData();
  const [expanded, setExpanded] = useState(false);

  // 按分段判断运行状态：同一轮里已被后续工具调用/正文/下一段思考推进过的思考段
  // 视为已完成，不再随整条消息未结束而一直显示“正在思考”。
  const streaming = useMemo(() => {
    if (message.role !== 'assistant') return false;
    const messageCompleted = typeof (message as AssistantMessage).time.completed === 'number';
    return isReasoningStreaming(reasoningPart.id, message.id, turnParts, messageCompleted);
  }, [message, reasoningPart.id, turnParts]);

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

  // 流式刚开始（首个 delta 尚未到达）文本为空，也要先把这一行显示出来，
  // 否则模型思考期间界面没有任何运行中的行，看起来像智能体没在工作。
  if (!text && !streaming) return null;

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
