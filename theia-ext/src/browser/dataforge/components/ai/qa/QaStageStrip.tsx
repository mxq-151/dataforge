/**
 * QaStageStrip — S0~S9 阶段进度条。
 *
 * 结果卡与运行中的 live 进度共用；只依赖纯函数算出的进度数组。
 * collapsible 模式（结果卡）默认折叠成一行摘要，避免 S0~S9 十个阶段把卡片顶部撑乱。
 */
import React, { useState } from 'react';
import type { QaStageProgress } from './qaResult';
import './qaResult.css';

const STATUS_TEXT: Record<QaStageProgress['status'], string> = {
  done: '完成',
  running: '进行中',
  error: '失败',
  pending: '待执行',
  skipped: '跳过'
};

const STATUS_ICON: Record<QaStageProgress['status'], string> = {
  done: '✓',
  running: '●',
  error: '×',
  pending: '○',
  skipped: '–'
};

function summarize(progress: QaStageProgress[]): { text: string; tone: 'done' | 'running' | 'error' } {
  const done = progress.filter(stage => stage.status === 'done').length;
  const errors = progress.filter(stage => stage.status === 'error');
  const running = progress.filter(stage => stage.status === 'running');
  if (errors.length > 0) {
    return {
      text: `已完成 ${done}/${progress.length} 步 · ${errors.map(stage => stage.label).join('、')}未通过`,
      tone: 'error'
    };
  }
  if (running.length > 0) {
    return {
      text: `已完成 ${done}/${progress.length} 步 · 正在进行：${running.map(stage => stage.label).join('、')}`,
      tone: 'running'
    };
  }
  return { text: `已完成 ${done}/${progress.length} 步`, tone: 'done' };
}

const QaStageStrip: React.FC<{ progress: QaStageProgress[]; collapsible?: boolean }> = ({
  progress,
  collapsible = false
}) => {
  const [expanded, setExpanded] = useState(!collapsible);
  if (progress.length === 0) return null;
  const strip = (
    <div className="qa-result-card__stages" aria-label="问数阶段进度">
      {progress.map(stage => (
        <span
          key={stage.code}
          className={`qa-result-card__stage qa-result-card__stage--${stage.status}`}
          title={`${stage.code} ${stage.label} · ${STATUS_TEXT[stage.status]}${stage.detail ? ` · ${stage.detail}` : ''}`}
        >
          <span className="qa-result-card__stage-code">{stage.code}</span>
          <span className="qa-result-card__stage-icon">{STATUS_ICON[stage.status]}</span>
          <span className="qa-result-card__stage-label">{stage.label}</span>
        </span>
      ))}
    </div>
  );
  if (!collapsible) return strip;
  const summary = summarize(progress);
  return (
    <div className="qa-result-card__stages-collapsible">
      <button
        type="button"
        className="qa-result-card__stages-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}
      >
        <span className={`qa-result-card__stages-dot qa-result-card__stages-dot--${summary.tone}`} />
        <span>执行过程：{summary.text}</span>
        <span className="qa-result-card__stages-caret">{expanded ? '收起' : '展开'}</span>
      </button>
      {expanded && strip}
    </div>
  );
};

export default React.memo(QaStageStrip);
