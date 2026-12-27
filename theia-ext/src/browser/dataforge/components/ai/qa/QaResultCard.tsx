/**
 * QaResultCard — 「问数」结果卡。
 *
 * 展示 qa-answer 的固定六段答案（结论 / 口径 / SQL / 数据范围 / 假设与限制 /
 * 可继续追问），以及 S0~S9 阶段进度。截断与敏感列掩码单独用醒目提示，
 * 避免用户把截断结果或掩码列当成完整结论。
 *
 * 展示层级（信息降噪）：
 * - 首屏只保留「结论 + 口径选择 + 结果明细 + 假设与限制 + 可继续追问」；
 * - 阶段进度折叠成一行摘要；口径说明、SQL、数据范围与技术信息收进默认折叠的
 *   「计算依据」，避免原始技术信息淹没问题答案。
 *
 * 另外承担验证报告 8.6 的三条产品化改进：
 * - 口径选择：把主口径/备选口径固定在卡片顶部，不再只藏在假设段；
 * - 答案自检：结论句与表格数值不一致时给出 warning（不改写原文）；
 * - 结果明细：默认 TopN + 阈值过滤，可展开全量并导出 CSV。
 */
import React, { useCallback, useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { QaAnswerCard, QaCaliberOption, QaExecutedSql, QaPinnedScope, QaStageProgress } from './qaResult';
import QaStageStrip from './QaStageStrip';
import QaMarkdown from './QaMarkdown';
import { checkQaAnswer, hasCaliberNarrowing } from './qaSelfCheck';
import type { QaSqlResult } from './qaResultData';
import {
  QA_RESULT_TOP_N,
  filterRowsByThreshold,
  numericColumnIndexes,
  toCsv
} from './qaResultData';
import './qaResult.css';

export interface QaResultCardProps {
  answer: QaAnswerCard;
  progress: QaStageProgress[];
  /** 本轮 data_run_sql 的完整结果；没有时省略明细段 */
  result?: QaSqlResult | null;
  /** data_search_semspec 的语义资产提示（未命中已发布指标/术语/业务域） */
  semanticHint?: string | null;
  /** 本轮检索真实钉定的版本（S0 产物）；答案里没写 publishVersion 时用它兜底展示 */
  pinned?: QaPinnedScope | null;
  /** 本轮实际提交执行的 SQL（S5 产物）；有值时替代答案里的 SQL 段，保证口径一致 */
  executedSql?: QaExecutedSql | null;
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
    <button
      type="button"
      className="qa-result-card__copy qa-result-card__copy--icon"
      onClick={handleCopy}
      disabled={!text}
      title={copied ? '已复制' : '复制'}
      aria-label={copied ? '已复制' : '复制'}
    >
      {copied ? <Check size={12} strokeWidth={1.8} /> : <Copy size={12} strokeWidth={1.8} />}
    </button>
  );
}

function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function Alerts({ answer, semanticHint }: { answer: QaAnswerCard; semanticHint?: string | null }) {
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
  // 语义资产缺口（建议 6）：检索结果里没有已发布指标/术语/业务域，口径完全由模型定义。
  if (semanticHint) {
    items.push({ key: 'semantic-gap', tone: 'warning', text: `口径提示：${semanticHint}` });
  }
  // 答案自检（建议 4）：结论句与表格数值不一致时提示核对，不改写原文。
  // 口径收窄类提示统一由「口径与来源」段的口径块呈现，避免重复。
  for (const issue of checkQaAnswer(answer)) {
    if (issue.code === 'caliber-silent-narrowing') continue;
    items.push({ key: `self-check-${issue.code}-${items.length}`, tone: 'warning', text: `自检提示：${issue.message}` });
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

/** 口径候选（建议 2）：主口径 + 备选口径固定展示，缺失时提示口径未声明。 */
function CaliberChoice({ answer }: { answer: QaAnswerCard }) {
  const options: QaCaliberOption[] = answer.caliberOptions;
  const declaration = answer.caliberDeclaration;
  if (options.length === 0 && !declaration) {
    // 只有存在收窄证据时才提示，避免对没有口径歧义的回答误报。
    if (!hasCaliberNarrowing(answer)) return null;
    return (
      <div className="qa-result-card__caliber qa-result-card__caliber--missing">
        <span className="qa-result-card__caliber-label">口径未声明</span>
        <span className="qa-result-card__caliber-text">
          本问剔除了部分订单状态却没有给出主口径/备选口径数值，口径可能被单方面收窄；请核对下方「假设与限制」。
        </span>
      </div>
    );
  }
  return (
    <div className="qa-result-card__caliber">
      {declaration && (
        <div className="qa-result-card__caliber-declaration">
          <span className="qa-result-card__caliber-label">口径选择</span>
          <span className="qa-result-card__caliber-text" title={declaration}>
            {declaration.length > 200 ? `${declaration.slice(0, 200)}…（完整内容见上方「结论」）` : declaration}
          </span>
        </div>
      )}
      {options.map((option, index) => (
        <div key={`${option.role}-${index}`} className={`qa-result-card__caliber-item qa-result-card__caliber-item--${option.role}`}>
          <span className="qa-result-card__caliber-tag">{option.role === 'primary' ? '主口径' : '备选口径'}</span>
          <span className="qa-result-card__caliber-text">{option.text}</span>
        </div>
      ))}
      {options.some(option => option.role === 'alternative') && (
        <div className="qa-result-card__caliber-hint">如需改用备选口径，请在追问中直接说明。</div>
      )}
    </div>
  );
}

/** 结果明细（建议 5）：默认 TopN + 数值阈值，可展开全量、导出 CSV。 */
function ResultDetail({ result }: { result: QaSqlResult }) {
  const numericColumns = useMemo(() => numericColumnIndexes(result), [result]);
  const [column, setColumn] = useState<number | null>(numericColumns[0] ?? null);
  const [threshold, setThreshold] = useState('');
  const [expanded, setExpanded] = useState(false);

  const min = threshold.trim() === '' ? null : Number(threshold);
  const filtered = useMemo(
    () => filterRowsByThreshold(result.rows, column, min !== null && Number.isFinite(min) ? min : null),
    [result.rows, column, min]
  );
  const visible = expanded ? filtered : filtered.slice(0, QA_RESULT_TOP_N);

  return (
    <Section
      title="结果明细"
      action={
        <button
          type="button"
          className="qa-result-card__copy"
          onClick={() => downloadCsv(`qa-result-${result.executionId ?? 'rows'}.csv`, toCsv(result, filtered))}
        >
          导出 CSV
        </button>
      }
    >
      <div className="qa-result-card__result-toolbar">
        <span className="qa-result-card__result-count">
          共 {result.rows.length} 行
          {filtered.length !== result.rows.length ? `，筛选后 ${filtered.length} 行` : ''}
          {!expanded && filtered.length > QA_RESULT_TOP_N ? `，当前展示前 ${QA_RESULT_TOP_N} 行` : ''}
        </span>
        {numericColumns.length > 0 && (
          <span className="qa-result-card__result-filter">
            <select
              value={column ?? ''}
              onChange={event => setColumn(event.target.value === '' ? null : Number(event.target.value))}
            >
              <option value="">不筛选</option>
              {numericColumns.map(index => (
                <option key={index} value={index}>
                  {result.columns[index] ?? `第 ${index + 1} 列`} ≥
                </option>
              ))}
            </select>
            <input
              type="number"
              value={threshold}
              placeholder="阈值"
              onChange={event => setThreshold(event.target.value)}
              disabled={column === null}
            />
          </span>
        )}
      </div>
      <div className="qa-result-card__table-scroll">
        <table className="qa-result-card__result-table">
          <thead>
            <tr>
              {result.columns.map((name, index) => (
                <th key={index}>{name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {result.columns.map((_name, columnIndex) => (
                  <td key={columnIndex}>{row[columnIndex] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {filtered.length > QA_RESULT_TOP_N && (
        <button type="button" className="qa-result-card__table-toggle" onClick={() => setExpanded(value => !value)}>
          {expanded ? `收起到前 ${QA_RESULT_TOP_N} 行` : `查看全量 ${filtered.length} 行`}
        </button>
      )}
    </Section>
  );
}

const QaResultCard: React.FC<QaResultCardProps> = ({ answer, progress, result, semanticHint, pinned, executedSql }) => {
  const [detailsOpen, setDetailsOpen] = useState(false);

  // publishVersion 优先取答案里写的；答案没写时用检索产物（S0）里的真实版本兜底。
  const version = answer.publishVersion ?? (pinned ? String(pinned.publishVersion) : null);
  const datasource = pinned?.datasource;
  const contextParts: string[] = [];
  if (version) contextParts.push(`版本 v${version}`);
  if (datasource) contextParts.push(`数据源 ${datasource}`);
  const context = contextParts.join(' · ');

  // 技术信息只在展开「计算依据」后出现，首屏不展示内部标识。
  const techMeta = useMemo(() => {
    const items: Array<{ key: string; label: string; value: string }> = [];
    if (answer.queryId) items.push({ key: 'queryId', label: '查询 ID', value: answer.queryId });
    if (version) items.push({ key: 'publishVersion', label: '口径版本', value: version });
    if (answer.schemaVersion) items.push({ key: 'schemaVersion', label: '口径结构版本', value: answer.schemaVersion });
    if (answer.metricAssetId) items.push({ key: 'assetId', label: '口径来源', value: answer.metricAssetId });
    return items;
  }, [answer.queryId, version, answer.schemaVersion, answer.metricAssetId]);

  // SQL 段与 S5 共用同一个产物：优先展示实际提交执行的 SQL，避免答案里的简写与实际执行不一致。
  const sqlText = executedSql?.sql || answer.sql;
  const sqlNote = executedSql
    ? `来自实际执行内容${executedSql.statementCount > 1 ? `（${executedSql.statementCount} 条语句）` : ''}`
    : null;

  const detailSummary = ['口径说明', 'SQL', '数据范围', ...(techMeta.length > 0 ? ['技术信息'] : [])].join(' · ');

  return (
    <div className="qa-result-card">
      <div className="qa-result-card__header">
        <span className="qa-result-card__badge">问数</span>
        <span className="qa-result-card__title">问数结果</span>
        {context && <span className="qa-result-card__subtitle">{context}</span>}
        {answer.rowCount !== undefined && (
          <span className={`qa-result-card__rows ${answer.truncated ? 'qa-result-card__rows--truncated' : ''}`}>
            {answer.rowCount} 行{answer.truncated ? ' · 已截断' : ''}
          </span>
        )}
      </div>

      <QaStageStrip progress={progress} collapsible />
      <Alerts answer={answer} semanticHint={semanticHint} />

      <section className="qa-result-card__answer">
        <h4 className="qa-result-card__section-title">结论</h4>
        <QaMarkdown text={answer.conclusion || '—'} className="qa-result-card__conclusion" />
      </section>

      <CaliberChoice answer={answer} />

      {result && result.rows.length > 0 && <ResultDetail result={result} />}

      {answer.assumptions.length > 0 && (
        <Section title="假设与限制">
          <ul className="qa-result-card__list">
            {answer.assumptions.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </Section>
      )}

      {answer.followUps.length > 0 && (
        <Section title="可继续追问">
          <ul className="qa-result-card__list qa-result-card__list--follow">
            {answer.followUps.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        </Section>
      )}

      <div className="qa-result-card__details">
        <button
          type="button"
          className="qa-result-card__details-toggle"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen(value => !value)}
        >
          <span className="qa-result-card__details-title">计算依据</span>
          <span className="qa-result-card__details-summary">{detailSummary}</span>
          <span className="qa-result-card__details-caret">{detailsOpen ? '收起' : '展开'}</span>
        </button>
        {detailsOpen && (
          <div className="qa-result-card__details-body">
            <Section title="口径与来源">
              <QaMarkdown text={answer.caliber || '—'} className="qa-result-card__text" />
            </Section>

            <Section title="SQL">
              {sqlNote && <div className="qa-result-card__hint qa-result-card__hint--info">{sqlNote}</div>}
              {sqlText ? (
                <div className="qa-result-card__sql-wrap">
                  <pre className="qa-result-card__sql">
                    <code>{sqlText}</code>
                  </pre>
                  <CopyButton text={sqlText} />
                </div>
              ) : (
                <div className="qa-result-card__text">本次未生成 SQL</div>
              )}
            </Section>

            <Section title="数据范围">
              <div className="qa-result-card__text">{answer.dataRange || '—'}</div>
            </Section>

            {techMeta.length > 0 && (
              <Section title="技术信息">
                <div className="qa-result-card__meta">
                  {techMeta.map(item => (
                    <span key={item.key} className="qa-result-card__meta-item">
                      <span className="qa-result-card__meta-label">{item.label}</span>
                      <code className="qa-result-card__meta-value">{item.value}</code>
                    </span>
                  ))}
                </div>
              </Section>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default React.memo(QaResultCard);
