/**
 * QaResultCard — 「问数」结果卡。
 *
 * 展示 qa-answer 的固定六段答案（结论 / 口径 / SQL / 数据范围 / 假设与限制 /
 * 可继续追问），以及 S0~S9 阶段进度。截断与敏感列掩码单独用醒目提示，
 * 避免用户把截断结果或掩码列当成完整结论。
 */
import React, { useCallback, useMemo, useState } from 'react';
import type { QaAnswerCard, QaStageProgress } from './qaResult';
import QaStageStrip from './QaStageStrip';
import './qaResult.css';

export interface QaResultCardProps {
  answer: QaAnswerCard;
  progress: QaStageProgress[];
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    if (!text) return;
    try {
      void navigator.clipboard?.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }, [text]);

  return (
    <button type="button" className="qa-result-card__copy" onClick={handleCopy} disabled={!text}>
      {copied ? '已复制' : '复制'}
    </button>
  );
}

function Alerts({ answer }: { answer: QaAnswerCard }) {
  const items: Array<{ key: string; tone: 'danger' | 'warning'; text: string }> = [];
  if (answer.truncated) {
    items.push({
      key: 'truncated',
      tone: 'danger',
      text: `结果已截断：仅返回前 ${answer.rowCount ?? '—'} 行，以下结论不代表全量数据。`
    });
  }
  if (answer.sensitiveColumns.length > 0) {
    items.push({
      key: 'sensitive',
      tone: 'warning',
      text: `敏感列已由后端掩码：${answer.sensitiveColumns.join('、')}（掩码值不可还原，请勿据此做列级结论）。`
    });
  }
  if (answer.disclaimer) {
    items.push({ key: 'disclaimer', tone: 'warning', text: answer.disclaimer });
  }
  if (items.length === 0) return null;
  return (
    <div className="qa-result-card__alerts">
      {items.map(item => (
        <div key={item.key} className={`qa-result-card__alert qa-result-card__alert--${item.tone}`}>
          {item.text}
        </div>
      ))}
    </div>
  );
}

function Section({ title, children, action }: { title: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <section className="qa-result-card__section">
      <div className="qa-result-card__section-head">
        <h4 className="qa-result-card__section-title">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

const QaResultCard: React.FC<QaResultCardProps> = ({ answer, progress }) => {
  const meta = useMemo(() => {
    const items: Array<{ key: string; label: string; value: string }> = [];
    if (answer.queryId) items.push({ key: 'queryId', label: 'queryId', value: answer.queryId });
    if (answer.publishVersion) items.push({ key: 'publishVersion', label: 'publishVersion', value: answer.publishVersion });
    if (answer.schemaVersion) items.push({ key: 'schemaVersion', label: 'schemaVersion', value: answer.schemaVersion });
    if (answer.metricAssetId) items.push({ key: 'assetId', label: '口径来源', value: answer.metricAssetId });
    return items;
  }, [answer.queryId, answer.publishVersion, answer.schemaVersion, answer.metricAssetId]);

  return (
    <div className="qa-result-card">
      <div className="qa-result-card__header">
        <span className="qa-result-card__badge">问数</span>
        <span className="qa-result-card__title">问数结果</span>
        {answer.rowCount !== undefined && (
          <span className={`qa-result-card__rows ${answer.truncated ? 'qa-result-card__rows--truncated' : ''}`}>
            {answer.rowCount} 行{answer.truncated ? ' · 已截断' : ''}
          </span>
        )}
      </div>

      {meta.length > 0 && (
        <div className="qa-result-card__meta">
          {meta.map(item => (
            <span key={item.key} className="qa-result-card__meta-item">
              <span className="qa-result-card__meta-label">{item.label}</span>
              <code className="qa-result-card__meta-value">{item.value}</code>
            </span>
          ))}
        </div>
      )}

      <QaStageStrip progress={progress} />
      <Alerts answer={answer} />

      <Section title="结论">
        <div className="qa-result-card__conclusion">{answer.conclusion || '—'}</div>
      </Section>

      <Section title="口径与来源">
        <div className="qa-result-card__text">{answer.caliber || '—'}</div>
      </Section>

      <Section title="SQL" action={<CopyButton text={answer.sql} />}>
        {answer.sql ? (
          <pre className="qa-result-card__sql">
            <code>{answer.sql}</code>
          </pre>
        ) : (
          <div className="qa-result-card__text">（本次未生成 SQL）</div>
        )}
      </Section>

      <Section title="数据范围">
        <div className="qa-result-card__text">{answer.dataRange || '—'}</div>
        {answer.truncated && (
          <div className="qa-result-card__hint qa-result-card__hint--danger">
            截断提示：该结果达到行数上限，只代表前 {answer.rowCount ?? '—'} 行。
          </div>
        )}
        {answer.sensitiveColumns.length > 0 && (
          <div className="qa-result-card__hint qa-result-card__hint--warning">
            敏感列掩码：{answer.sensitiveColumns.join('、')}
          </div>
        )}
      </Section>

      <Section title="假设与限制">
        {answer.assumptions.length > 0 ? (
          <ul className="qa-result-card__list">
            {answer.assumptions.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        ) : (
          <div className="qa-result-card__text">无</div>
        )}
      </Section>

      <Section title="可继续追问">
        {answer.followUps.length > 0 ? (
          <ul className="qa-result-card__list qa-result-card__list--follow">
            {answer.followUps.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        ) : (
          <div className="qa-result-card__text">无</div>
        )}
      </Section>
    </div>
  );
};

export default React.memo(QaResultCard);
