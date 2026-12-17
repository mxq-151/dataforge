/**
 * 建模运行日志：实时展示当前阶段、正在处理的 unit/表/实体、进度与错误。
 *
 * 日志由两路汇入：工作台的阶段级事件 + ontologyModelingAgent 从 opencode
 * 工具调用（onto-stage-plan / context / merge / check）解析出的细粒度事件。
 */

import React from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, ScrollText, Trash2, X } from 'lucide-react';
import type { ModelingRunLog } from '../../services/ontologyModelingAgent';

export interface ModelingLogEntry extends ModelingRunLog {
  id: string;
  time: string;
}

interface ModelingRunLogPanelProps {
  logs: ModelingLogEntry[];
  busy: boolean;
  progress: string | null;
  onClear: () => void;
  onClose: () => void;
}

const STAGE_LABEL: Record<string, string> = {
  facts: '事实抽取',
  blueprint: '全局蓝图',
  blueprint_confirm: '蓝图确认',
  unit: '单元细化',
  compile: '合并编译',
  reconcile: '语义校对',
  validate: '校验',
  pipeline: '流水线'
};

const LEVEL_META = {
  info: { label: '信息', icon: Info },
  success: { label: '完成', icon: CheckCircle2 },
  warn: { label: '警告', icon: AlertTriangle },
  error: { label: '错误', icon: AlertTriangle }
} as const;

const ModelingRunLogPanel: React.FC<ModelingRunLogPanelProps> = ({ logs, busy, progress, onClear, onClose }) => {
  const listRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const node = listRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [logs.length, progress]);

  const errorCount = logs.filter(log => log.level === 'error').length;

  return (
    <section className="om-runlog">
      <div className="om-runlog__head">
        <span className="om-runlog__title">
          <ScrollText size={12} /> 运行日志
        </span>
        <span className={`om-runlog__state ${busy ? 'om-runlog__state--busy' : ''}`}>
          {busy ? <Loader2 size={11} className="om-spin" /> : <CheckCircle2 size={11} />}
          {busy ? progress || '运行中…' : '空闲'}
        </span>
        {errorCount > 0 && <span className="om-runlog__errors">{errorCount} 个错误</span>}
        <span className="om-runlog__count">共 {logs.length} 条</span>
        <span className="om-runlog__spacer" />
        <button type="button" className="om-icon-btn" title="清空日志" onClick={onClear}>
          <Trash2 size={13} />
        </button>
        <button type="button" className="om-icon-btn" title="收起运行日志" onClick={onClose}>
          <X size={13} />
        </button>
      </div>
      <div className="om-runlog__body" ref={listRef}>
        {logs.length === 0 ? (
          <div className="om-runlog__empty">尚无运行日志。点击「Agent 生成」后会实时显示阶段、表/实体与错误。</div>
        ) : (
          logs.map(log => {
            const meta = LEVEL_META[log.level] ?? LEVEL_META.info;
            const Icon = meta.icon;
            return (
              <div className={`om-runlog__row om-runlog__row--${log.level}`} key={log.id}>
                <span className="om-runlog__time">{log.time}</span>
                <span className="om-runlog__level" title={meta.label}>
                  <Icon size={11} />
                </span>
                {log.stage && <span className="om-runlog__stage">{STAGE_LABEL[log.stage] ?? log.stage}</span>}
                <span className="om-runlog__text">
                  {log.text}
                  {log.detail && <span className="om-runlog__detail">{log.detail}</span>}
                </span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
};

export default ModelingRunLogPanel;
