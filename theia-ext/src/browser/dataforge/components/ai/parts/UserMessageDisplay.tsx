/**
 * UserMessageDisplay — 用户消息展示
 *
 * 对齐 opencode 桌面版 UserMessage（message-part.tsx 1055-1231 行）。
 *
 * 功能：
 * - 附件（attachments/inline files/agents）：图片可点击，文件显示 icon+name
 * - 正文：高亮 file/agent 引用（dataforge 简化为纯文本 + 行内引用标记）
 * - meta：agent · model · timestamp
 * - 回滚按钮在气泡左侧
 * - 用户标识在输入内容上方
 *
 * 简化项（相对桌面版）：
 * - HighlightedText 简化为纯文本渲染（保留 file/agent 引用的基础高亮）
 * - 附件图片预览用原生 <img>（桌面版用 ImagePreview dialog）
 *
 * 命令模板：AgentKit 走 session.command，服务端展开模板后整段会存成 user message
 * 的 text。展示层用 injectedCommand 还原 $ARGUMENTS：结构化诊断上下文折成一行
 * 摘要卡片（徽标「诊断任务」），纯自然语言追问只显示那句话（徽标仍是「用户」）。
 */

import React, { useMemo, useState } from 'react';
import { Redo2 } from 'lucide-react';
import type { UserMessage } from '../../../types/opencode-backend';
import { describeDiagnosis, parseInjectedCommandText } from '../injectedCommand';

// ── 附件类型 ───────────────────────────────────────────────────

interface AttachmentInfo {
  /** 文件名 */
  name: string;
  /** 文件路径（用于显示） */
  path?: string;
  /** 是否图片 */
  isImage?: boolean;
  /** 图片 data URL 或路径 */
  src?: string;
}

// ── UserMessageDisplayProps ───────────────────────────────────

export interface UserMessageDisplayProps {
  /** 用户消息 */
  message: UserMessage;
  /** 已聚合的正文文本（从 text parts 提取） */
  text?: string;
  /** 附件列表 */
  attachments?: AttachmentInfo[];
  /** 回滚回调 */
  onRevert?: () => void;
  /** 回滚按钮禁用（busy 时） */
  revertDisabled?: boolean;
  /**
   * 展示形态：
   * - 'user'（默认）：用户真实输入的对话气泡，徽标为「用户」
   * - 'subagent-task'：子代理会话首条消息（主会话注入的任务 prompt，非用户输入），
   *   徽标为「子代理任务」并使用差异化配色
   */
  variant?: 'user' | 'subagent-task';
}

/** Agent 名称首字母大写 */
function capitalizeAgent(name: string | undefined): string | undefined {
  if (!name) return undefined;
  return name[0].toUpperCase() + name.slice(1);
}

/** 短时间格式化器：Intl.DateTimeFormat 构造开销较高（每次构造约数十微秒），
 *  模块级复用一份实例，避免每次重渲染都重新构造。 */
let shortTimeFormatter: Intl.DateTimeFormat | undefined;

function getShortTimeFormatter(): Intl.DateTimeFormat | undefined {
  if (shortTimeFormatter) return shortTimeFormatter;
  try {
    shortTimeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
    return shortTimeFormatter;
  } catch {
    return undefined;
  }
}

/** 格式化时间戳为短时间 */
function formatTimestamp(ts: number | undefined): string | undefined {
  if (typeof ts !== 'number') return undefined;
  const formatter = getShortTimeFormatter();
  if (!formatter) return undefined;
  try {
    return formatter.format(new Date(ts));
  } catch {
    return undefined;
  }
}

// ── UserMessageDisplay 组件 ───────────────────────────────────

const UserMessageDisplay: React.FC<UserMessageDisplayProps> = ({
  message,
  text,
  attachments,
  onRevert,
  revertDisabled,
  variant = 'user'
}) => {
  // 从 message 提取 meta 字段（兼容 SDK 字段名）
  const msg = message as any;
  const agent = capitalizeAgent(msg.agent);
  const modelID = msg.modelID;
  const timestamp = formatTimestamp(msg.time?.created);

  const meta = useMemo(() => {
    const parts: string[] = [];
    if (agent) parts.push(agent);
    if (modelID) parts.push(modelID);
    if (timestamp) parts.push(timestamp);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }, [agent, modelID, timestamp]);

  const hasAttachments = !!attachments?.length;
  const hasText = !!text?.trim();
  // 子代理任务 prompt：由主会话注入（非用户输入），徽标与样式差异化，且不提供回滚
  const isSubagentTask = variant === 'subagent-task';

  // 命令模板展开后的 user message：还原 $ARGUMENTS，只有结构化诊断上下文才折成卡片
  const injected = useMemo(() => parseInjectedCommandText(text), [text]);
  const injectedDiagnosis = injected?.diagnosis;
  const injectedSummary = useMemo(() => (injectedDiagnosis ? describeDiagnosis(injectedDiagnosis) : undefined), [injectedDiagnosis]);
  const [rawOpen, setRawOpen] = useState(false);

  const bodyText = injected ? injected.argument : text;
  const badgeClass = isSubagentTask ? 'subagent-task' : injectedDiagnosis ? 'task-injected' : 'user';
  const badgeLabel = isSubagentTask ? '子代理任务' : injectedDiagnosis ? '诊断任务' : '用户';

  return (
    <div className="ai-panel__user-message">
      {/* 用户标识 — 放在气泡上方 */}
      <div className="ai-panel__user-message-header">
        <span className={`ai-panel__type-badge ai-panel__type-badge--${badgeClass}`}>{badgeLabel}</span>
        {meta && <span className="ai-panel__user-message-meta">{meta}</span>}
      </div>

      {hasAttachments && (
        <div className="ai-panel__user-message-attachments">
          {attachments!.map((att, idx) => (
            <div key={idx} className="ai-panel__user-message-attachment">
              {att.isImage && att.src ? (
                <img className="ai-panel__user-message-attachment-image" src={att.src} alt={att.name} />
              ) : (
                <>
                  <span className="ai-panel__user-message-attachment-icon" aria-hidden="true">
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                      <path d="M3 1.5h4L9.5 4v6.5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z" stroke="currentColor" strokeWidth="1" />
                    </svg>
                  </span>
                  <span className="ai-panel__user-message-attachment-name">{att.name}</span>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {hasText && (
        <div className="ai-panel__user-message-body-row">
          {/* 回滚按钮 — 气泡左侧 */}
          {onRevert && (
            <button className="ai-panel__user-message-revert-btn" onClick={onRevert} disabled={revertDisabled} title="回滚到此消息">
              <Redo2 size={14} />
            </button>
          )}
          <div className={`ai-panel__user-message-body${injectedDiagnosis ? ' ai-panel__user-message-body--compact' : ''}`}>
            <div className="ai-panel__user-message-text">
              {injectedDiagnosis ? (
                <>
                  <div className="ai-panel__injected-summary">
                    <span className="ai-panel__injected-summary-title">{injectedSummary?.title}</span>
                    {injectedSummary?.detail && <span className="ai-panel__injected-summary-detail">{injectedSummary.detail}</span>}
                  </div>
                  <button
                    type="button"
                    className="ai-panel__injected-toggle"
                    onClick={() => setRawOpen(open => !open)}
                    aria-expanded={rawOpen}
                  >
                    {rawOpen ? '收起完整提示词' : '查看完整提示词'}
                  </button>
                  {rawOpen && <pre className="ai-panel__injected-raw">{injected.raw}</pre>}
                </>
              ) : (
                <div className="ai-panel__markdown">{bodyText}</div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default React.memo(UserMessageDisplay);
