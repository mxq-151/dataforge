import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Eye, Pencil, Play, RefreshCw, Square, X } from 'lucide-react';
import { useToast } from '../../components/Toast';
import { dataIntegrationService } from '../../services/data-integration-service';
import type { IntegrationOptionsVO, IntegrationSubmitLogVO, IntegrationTaskStatusVO, IntegrationTaskVO } from '../../api/dataIntegration';
import { ACTION_LABEL, StatusBadge, formatTime, typeLabel } from './integration-shared';
import { LogModal } from './DataIntegrationLogModal';

// ------------------------------------------------------------------ 详情 / 运维抽屉

export const DetailDrawer: React.FC<{
  taskId: number;
  options: IntegrationOptionsVO | null;
  onClose: () => void;
  onChanged: () => void;
  onEdit: (task: IntegrationTaskVO) => void;
}> = ({ taskId, options, onClose, onChanged, onEdit }) => {
  const toast = useToast();
  const [detail, setDetail] = useState<IntegrationTaskVO | null>(null);
  const [logs, setLogs] = useState<IntegrationSubmitLogVO[]>([]);
  const [statusInfo, setStatusInfo] = useState<IntegrationTaskStatusVO | null>(null);
  const [logId, setLogId] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [detailRes, logRes] = await Promise.all([dataIntegrationService.getById(taskId), dataIntegrationService.logs(taskId, 20)]);
      setDetail(detailRes.data);
      setLogs(logRes.data || []);
    } catch {
      // 全局错误提示已处理
    }
  }, [taskId]);

  useEffect(() => {
    load();
  }, [load]);

  const runAction = async (action: 'submit' | 'offline' | 'status') => {
    setBusy(action);
    try {
      if (action === 'submit') {
        const res = await dataIntegrationService.submit(taskId);
        toast.info(res.data.message || '已上线');
      } else if (action === 'offline') {
        const res = await dataIntegrationService.offline(taskId);
        toast.info(res.data.message || '已下线');
      } else {
        const res = await dataIntegrationService.status(taskId);
        setStatusInfo(res.data);
        if (!res.data.clusterReachable) {
          toast.warning(res.data.message || '集群不可达，展示为最后一次已知状态');
        } else {
          toast.info(res.data.message || '状态已刷新');
        }
      }
      await load();
      onChanged();
    } catch {
      await load();
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const status = detail?.status || '';
  const canSubmit = status !== 'PUBLISHED' && status !== 'RUNNING';
  const canOffline = status !== 'DRAFT' && status !== 'OFFLINE';

  return (
    <aside className="di-drawer">
      <div className="di-drawer__header">
        <div>
          <div className="di-drawer__title">{detail?.taskName || '加载中...'}</div>
          <div className="di-drawer__code">{detail?.taskCode}</div>
        </div>
        <button className="di-btn di-btn--ghost di-btn--icon" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      {detail && (
        <div className="di-drawer__body">
          <div className="di-drawer__status">
            <StatusBadge status={detail.status} label={detail.statusLabel} />
            {detail.jobId && <span className="di-drawer__job">jobId: {detail.jobId}</span>}
            {detail.lastError && (
              <span className="di-drawer__error" title={detail.lastError}>
                <AlertTriangle size={12} /> {detail.lastError}
              </span>
            )}
          </div>

          <div className="di-drawer__actions">
            <button
              className="di-btn di-btn--success di-btn--xs"
              disabled={!canSubmit || busy !== null}
              title={canSubmit ? '提交到集群' : '已上线/运行中，请先下线'}
              onClick={() => runAction('submit')}
            >
              <Play size={12} /> 上线
            </button>
            <button
              className="di-btn di-btn--warning di-btn--xs"
              disabled={!canOffline || busy !== null}
              title={canOffline ? '从集群取消/停止作业' : '任务未上线或已下线'}
              onClick={() => runAction('offline')}
            >
              <Square size={12} /> 下线
            </button>
            <button className="di-btn di-btn--secondary di-btn--xs" disabled={busy !== null} onClick={() => runAction('status')}>
              <RefreshCw size={12} /> 刷新状态
            </button>
            <button className="di-btn di-btn--ghost di-btn--xs" onClick={() => onEdit(detail)}>
              <Pencil size={12} /> 编辑参数
            </button>
          </div>

          {statusInfo && (
            <div className={`di-alert ${statusInfo.clusterReachable ? 'di-alert--info' : 'di-alert--error'}`}>
              {statusInfo.message}
              {statusInfo.clusterStatus ? `（集群状态：${statusInfo.clusterStatus}）` : ''}
            </div>
          )}

          <section className="di-drawer__section">
            <h5>基本信息</h5>
            <dl className="di-meta">
              <div>
                <dt>运行集群</dt>
                <dd>{detail.clusterType}</dd>
              </div>
              <div>
                <dt>所属项目</dt>
                <dd>
                  {detail.projectId ? (
                    <>
                      {detail.projectName || detail.projectCode}
                      {detail.projectName && detail.projectCode ? `（${detail.projectCode}）` : ''}
                    </>
                  ) : (
                    <span className="di-form__hint di-form__hint--warn">未设置（请编辑任务补齐，否则无法上线）</span>
                  )}
                </dd>
              </div>
              <div>
                <dt>作业模式</dt>
                <dd>{detail.jobMode}</dd>
              </div>
              <div>
                <dt>触发方式</dt>
                <dd>
                  {detail.triggerType}
                  {detail.triggerConfig ? `（${detail.triggerConfig}）` : ''}
                </dd>
              </div>
              <div>
                <dt>并行度</dt>
                <dd>
                  读 {detail.readParallelism} / 写 {detail.writeParallelism}
                </dd>
              </div>
              <div>
                <dt>最后上线</dt>
                <dd>{formatTime(detail.lastSubmitTime)}</dd>
              </div>
              <div>
                <dt>最后下线</dt>
                <dd>{formatTime(detail.lastOfflineTime)}</dd>
              </div>
              <div>
                <dt>更新时间</dt>
                <dd>{formatTime(detail.updateTime)}</dd>
              </div>
            </dl>
          </section>

          <section className="di-drawer__section">
            <h5>
              表映射
              <span className="di-section__hint">{detail.tables?.length ? `${detail.tables.length} 张表` : '未配置表'}</span>
            </h5>
            <div className="di-flow">
              <span className="di-flow__node">
                {typeLabel(options, detail.sourceType)}
                <em>源端连接</em>
              </span>
              <ArrowLeftRight size={14} />
              <span className="di-flow__node">
                {typeLabel(options, detail.targetType)}
                <em>目标端连接</em>
              </span>
            </div>
            {!detail.tables || detail.tables.length === 0 ? (
              <div className="di-empty">尚未配置需要同步的表</div>
            ) : (
              <table className="di-map-table">
                <thead>
                  <tr>
                    <th>源表</th>
                    <th>排除字段</th>
                    <th>目标标识</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.tables.map((table, index) => (
                    <tr key={table.id ?? `${table.sourceTable}-${index}`}>
                      <td>{table.sourceTable || '-'}</td>
                      <td>{table.excludeColumns?.length ? table.excludeColumns.join(', ') : '-'}</td>
                      <td className="di-map-table__target">{table.targetIdentifier || '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <details className="di-config__block">
              <summary className="di-config__summary">
                连接参数（源端 {typeLabel(options, detail.sourceType)} / 目标端 {typeLabel(options, detail.targetType)}）
              </summary>
              <div className="di-config__label">源端参数</div>
              <pre className="di-config__pre">{JSON.stringify(detail.sourceConfig, null, 2)}</pre>
              <div className="di-config__label">目标端参数</div>
              <pre className="di-config__pre">{JSON.stringify(detail.targetConfig, null, 2)}</pre>
            </details>
          </section>

          <section className="di-drawer__section">
            <h5>额外参数</h5>
            <pre className="di-config__pre">{JSON.stringify(detail.extraParams || {}, null, 2)}</pre>
          </section>

          <section className="di-drawer__section">
            <h5>提交历史</h5>
            {logs.length === 0 ? (
              <div className="di-empty">暂无提交记录</div>
            ) : (
              <div className="di-history">
                {logs.map(log => (
                  <button key={log.id} className="di-history__item" onClick={() => setLogId(log.id)}>
                    <span className={`di-history__dot di-history__dot--${log.resultStatus.toLowerCase()}`} />
                    <span className="di-history__action">{ACTION_LABEL[log.action] || log.action}</span>
                    <span className={log.resultStatus === 'SUCCESS' ? 'di-text--ok' : 'di-text--error'}>
                      {log.resultStatus === 'SUCCESS' ? '成功' : '失败'}
                    </span>
                    <span className="di-history__time">{formatTime(log.createTime)}</span>
                    <Eye size={12} className="di-history__view" />
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {logId !== null && <LogModal logId={logId} onClose={() => setLogId(null)} />}
    </aside>
  );
};
