/**
 * BasicTool — Harness 风格的紧凑过程行。
 *
 * 一行由 16px 图标位、短标题、2px 分隔点和参数摘要组成；运行中使用扫光，
 * 悬停/展开时业务图标切换为 chevron。完成不使用彩色边框，错误仅染红摘要。
 * 展开内容为缩进的输入/输出卡片，具体工具可继续使用自己的 diff/终端视图。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Check, Copy } from 'lucide-react';
import CollapsibleHeader from './CollapsibleHeader';
import TextShimmer from './TextShimmer';
import ToolIcon from './ToolIcon';
import { scheduleDeferredMount, scheduleFrameMount } from '../utils/deferredMount';
import { summarizeToolInput, toolDisplayName } from './tool-presentation';

export interface TriggerTitle {
  title: string;
  titleClass?: string;
  subtitle?: string;
  subtitleClass?: string;
  args?: string[];
  argsClass?: string;
  action?: React.ReactNode;
}

function isTriggerTitle(val: unknown): val is TriggerTitle {
  return typeof val === 'object' && val !== null && 'title' in val && typeof (val as TriggerTitle).title === 'string';
}

export interface BasicToolProps {
  trigger: TriggerTitle | React.ReactNode | ((open: boolean) => React.ReactNode);
  children?: React.ReactNode;
  status?: string;
  hideDetails?: boolean;
  /** 保留旧 API；现在运行中同样允许展开查看输入和已产生输出。 */
  allowPendingToggle?: boolean;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  forceOpen?: boolean;
  locked?: boolean;
  defer?: boolean;
  onSubtitleClick?: () => void;
  onTriggerClick?: (e: React.MouseEvent<HTMLElement>) => void;
  triggerHref?: string;
  clickable?: boolean;
  className?: string;
  /** 未传 trigger 图标时按工具名选择业务图标。 */
  toolName?: string;
  icon?: React.ReactNode;
  /** 错误状态下优先展示的首行错误摘要。 */
  errorSummary?: string;
}

const BasicTool: React.FC<BasicToolProps> = ({
  trigger,
  children,
  status,
  hideDetails = false,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  forceOpen = false,
  locked = false,
  defer = false,
  onSubtitleClick,
  onTriggerClick,
  triggerHref,
  clickable = false,
  className = '',
  toolName = 'tool',
  icon,
  errorSummary
}) => {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const open = controlledOpen ?? internalOpen;
  const pending = status === 'pending' || status === 'running';
  const failed = status === 'error';
  const hasChildren = React.Children.count(children) > 0;

  const setOpen = useCallback(
    (value: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(value);
      onOpenChange?.(value);
    },
    [controlledOpen, onOpenChange]
  );

  useEffect(() => {
    if (forceOpen && !open) setOpen(true);
  }, [forceOpen, open, setOpen]);

  const handleToggle = useCallback(() => {
    if (locked && open) return;
    setOpen(!open);
  }, [locked, open, setOpen]);

  const triggerContent = useMemo(() => {
    if (typeof trigger === 'function') return trigger(open);

    if (isTriggerTitle(trigger)) {
      const subtitle = failed && errorSummary ? errorSummary : trigger.subtitle;
      return (
        <div className="ai-panel__basic-tool-info">
          <div className="ai-panel__basic-tool-info-main">
            <span className={`ai-panel__basic-tool-title ${trigger.titleClass ?? ''}`.trim()}>
              <TextShimmer text={trigger.title} active={pending} />
            </span>
            {subtitle && (
              <>
                <span className="ai-panel__basic-tool-separator" data-shimmer-decoration aria-hidden="true" />
                <span
                  className={`ai-panel__basic-tool-subtitle ${failed && errorSummary ? 'ai-panel__basic-tool-subtitle--error' : ''} ${trigger.subtitleClass ?? ''} ${onSubtitleClick ? 'ai-panel__basic-tool-subtitle--clickable' : ''}`.trim()}
                  onClick={e => {
                    if (onSubtitleClick) {
                      e.stopPropagation();
                      onSubtitleClick();
                    }
                  }}
                >
                  <TextShimmer text={subtitle} active={pending} />
                </span>
              </>
            )}
            {trigger.args?.length ? (
              <span className={`ai-panel__basic-tool-args ${trigger.argsClass ?? ''}`.trim()}>
                {trigger.args.map((arg, i) => (
                  <span key={i} className="ai-panel__basic-tool-arg">
                    {arg}
                  </span>
                ))}
              </span>
            ) : null}
          </div>
          {trigger.action && <span className="ai-panel__basic-tool-action">{trigger.action}</span>}
        </div>
      );
    }

    return trigger;
  }, [trigger, open, pending, failed, errorSummary, onSubtitleClick]);

  const showContent = hasChildren && !hideDetails;
  const expanded = open && showContent;

  const [ready, setReady] = useState(!defer && defaultOpen);
  const everReadyRef = useRef(ready);
  const cancelRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    if (!defer || !expanded || ready) return;
    const schedule = everReadyRef.current ? scheduleFrameMount : scheduleDeferredMount;
    cancelRef.current?.();
    cancelRef.current = schedule(() => {
      cancelRef.current = undefined;
      everReadyRef.current = true;
      setReady(true);
    });
    return () => {
      cancelRef.current?.();
      cancelRef.current = undefined;
    };
  }, [defer, expanded, ready]);

  useEffect(() => {
    if (defer && !open && ready) setReady(false);
  }, [defer, open, ready]);

  return (
    <div
      className={`ai-panel__basic-tool ${pending ? 'ai-panel__basic-tool--pending' : ''} ${status ? `ai-panel__basic-tool--${status}` : ''} ${className}`.trim()}
      data-state={status ?? 'completed'}
      data-tool={toolName}
      data-hide-details={hideDetails ? 'true' : undefined}
      data-clickable={clickable ? 'true' : undefined}
    >
      <CollapsibleHeader
        open={open}
        onToggle={e => {
          onTriggerClick?.(e);
          if (showContent) handleToggle();
        }}
        disabled={!showContent}
        showArrow={showContent}
        leadingIcon={icon ?? <ToolIcon tool={toolName} />}
        href={triggerHref}
        className="ai-panel__basic-tool-trigger"
      >
        {triggerContent}
      </CollapsibleHeader>
      {expanded && (!defer || ready) && <div className="ai-panel__basic-tool-content">{children}</div>}
    </div>
  );
};

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export interface ToolIOSectionProps {
  label: string;
  /** 点击复制写入剪贴板的文本；为空时不显示复制按钮 */
  copyText?: string;
  className?: string;
  /** 默认 pre 文本区的附加样式（如 --command / --error） */
  textClassName?: string;
  /** 自定义内容；不传时按 copyText 渲染 pre 文本 */
  children?: React.ReactNode;
}

/** IN/OUT 分区：内容区独立滚动，复制图标固定在文本框右上角。 */
export const ToolIOSection: React.FC<ToolIOSectionProps> = ({
  label,
  copyText,
  className = '',
  textClassName = '',
  children
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = useCallback(() => {
    if (!copyText) return;
    try {
      void navigator.clipboard?.writeText(copyText);
      setCopied(true);
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, [copyText]);

  return (
    <div className="ai-panel__tool-io-section-wrap">
      <div className={`ai-panel__tool-io-section ${className}`.trim()}>
        <span className="ai-panel__tool-io-label">{label}</span>
        {children ?? <pre className={`ai-panel__tool-io-text ${textClassName}`.trim()}>{copyText}</pre>}
      </div>
      {copyText ? (
        <button
          type="button"
          className="ai-panel__tool-io-copy"
          onClick={handleCopy}
          title={copied ? '已复制' : '复制'}
          aria-label={copied ? '已复制' : '复制'}
        >
          {copied ? <Check size={12} strokeWidth={1.8} /> : <Copy size={12} strokeWidth={1.8} />}
        </button>
      ) : null}
    </div>
  );
};

export interface ToolIOProps {
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  /** 专用工具已展示输入时可只显示输出。 */
  showInput?: boolean;
  inputLabel?: string;
  outputLabel?: string;
}

/** 通用 IN / OUT 卡片，长内容在各自区域内滚动，不把整轮对话撑开。 */
export const ToolIO: React.FC<ToolIOProps> = ({ input, output, error, showInput = true, inputLabel = '输入', outputLabel = '输出' }) => {
  const inputText = useMemo(() => (input && Object.keys(input).length > 0 ? formatValue(input) : ''), [input]);
  const outputText = error || output || '';
  if ((!showInput || !inputText) && !outputText) return null;
  return (
    <div className="ai-panel__tool-io">
      {showInput && inputText && <ToolIOSection label={inputLabel} copyText={inputText} />}
      {showInput && inputText && outputText && <span className="ai-panel__tool-io-divider" aria-hidden="true" />}
      {outputText && (
        <ToolIOSection
          label={outputLabel}
          copyText={outputText}
          textClassName={error ? 'ai-panel__tool-io-text--error' : ''}
        />
      )}
    </div>
  );
};

export interface GenericToolProps {
  tool: string;
  status?: string;
  hideDetails?: boolean;
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: string;
}

export const GenericTool: React.FC<GenericToolProps> = ({
  tool,
  status,
  hideDetails,
  input,
  output,
  error,
  defaultOpen,
  open,
  onOpenChange,
  title
}) => {
  const subtitle = summarizeToolInput(tool, input);
  const hasDetails = !!output || !!error || !!input && Object.keys(input).length > 0;
  return (
    <BasicTool
      toolName={tool}
      status={status}
      hideDetails={hideDetails || !hasDetails}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      errorSummary={error}
      trigger={{ title: toolDisplayName(tool, title), subtitle }}
    >
      <ToolIO input={input} output={output} error={error} />
    </BasicTool>
  );
};

export default React.memo(BasicTool);
