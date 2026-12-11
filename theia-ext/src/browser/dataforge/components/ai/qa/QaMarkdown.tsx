/**
 * 问数卡内的 Markdown 渲染：结论/口径段常带表格与加粗。
 *
 * - 复用时间线的 markdownComponents（代码块、表格滚动、外链）；
 * - 表格行数超过上限时默认只展示前 N 行，并提供「展开全部」入口，
 *   避免 279 行这类结果把卡片撑爆（验证报告 8.6 建议 5）。
 */
import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { markdownComponents } from '../parts/markdownComponents';

/** 卡片内表格默认展示行数（TopN）。 */
export const QA_TABLE_PREVIEW_ROWS = 8;

const REMARK_PLUGINS = [remarkGfm];

function CollapsibleTable({ children }: { children?: React.ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const groups = React.Children.toArray(children) as React.ReactElement[];
  const head = groups.find(element => element.type === 'thead');
  const body = groups.find(element => element.type === 'tbody');
  const rest = groups.filter(element => element.type !== 'thead' && element.type !== 'tbody');
  const rows = body ? (React.Children.toArray((body.props as { children?: React.ReactNode }).children) as React.ReactElement[]) : [];
  const visible = expanded ? rows : rows.slice(0, QA_TABLE_PREVIEW_ROWS);

  return (
    <div className="qa-result-card__table">
      <div className="qa-result-card__table-scroll">
        <table>
          {head}
          {body ? React.cloneElement(body, {}, visible) : null}
          {rest}
        </table>
      </div>
      {rows.length > QA_TABLE_PREVIEW_ROWS && (
        <button type="button" className="qa-result-card__table-toggle" onClick={() => setExpanded(value => !value)}>
          {expanded ? `收起到前 ${QA_TABLE_PREVIEW_ROWS} 行` : `展开全部 ${rows.length} 行`}
        </button>
      )}
    </div>
  );
}

const QA_COMPONENTS = {
  ...markdownComponents,
  table({ children }: { children?: React.ReactNode }) {
    return <CollapsibleTable>{children}</CollapsibleTable>;
  }
};

const QaMarkdown: React.FC<{ text: string; className?: string }> = ({ text, className }) => (
  <div className={className}>
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={QA_COMPONENTS}>
      {text}
    </ReactMarkdown>
  </div>
);

export default React.memo(QaMarkdown);
