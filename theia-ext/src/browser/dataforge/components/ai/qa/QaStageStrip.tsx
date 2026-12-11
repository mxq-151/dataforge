/**
 * QaStageStrip — S0~S9 阶段进度条。
 *
 * 结果卡与运行中的 live 进度共用；只依赖纯函数算出的进度数组。
 */
import React from 'react';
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

const QaStageStrip: React.FC<{ progress: QaStageProgress[] }> = ({ progress }) => {
  if (progress.length === 0) return null;
  return (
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
};

export default React.memo(QaStageStrip);
