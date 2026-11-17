import React, { useEffect, useState } from 'react';
import { History, X } from 'lucide-react';
import { dataIntegrationService } from '../../services/data-integration-service';
import type { IntegrationSubmitLogVO } from '../../api/dataIntegration';
import { ACTION_LABEL } from './integration-shared';

// ------------------------------------------------------------------ 日志弹窗

export const LogModal: React.FC<{ logId: number; onClose: () => void }> = ({ logId, onClose }) => {
  const [log, setLog] = useState<IntegrationSubmitLogVO | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    dataIntegrationService
      .logDetail(logId)
      .then(res => {
        if (alive) setLog(res.data);
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [logId]);

  return (
    <div className="di-modal-overlay" onClick={onClose}>
      <div className="di-modal di-modal--log" onClick={e => e.stopPropagation()}>
        <div className="di-modal__header">
          <div className="di-modal__title">
            <History size={16} />
            <span>提交日志 #{logId}</span>
          </div>
          <button className="di-btn di-btn--ghost di-btn--icon" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="di-modal__body">
          {loading ? (
            <div className="di-empty">加载中...</div>
          ) : !log ? (
            <div className="di-empty">日志不存在</div>
          ) : (
            <>
              <div className="di-log__meta">
                <span>{ACTION_LABEL[log.action] || log.action}</span>
                <span className={log.resultStatus === 'SUCCESS' ? 'di-text--ok' : 'di-text--error'}>{log.resultStatus}</span>
                <span>jobId: {log.jobId || '-'}</span>
                <span>耗时: {log.durationMs ?? '-'} ms</span>
              </div>
              {log.errorMessage && <div className="di-alert di-alert--error">{log.errorMessage}</div>}
              <pre className="di-log__content">{log.logContent || '（本次操作没有输出）'}</pre>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
