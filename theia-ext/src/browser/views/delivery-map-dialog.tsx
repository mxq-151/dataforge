import * as React from '@theia/core/shared/react';
import type { DeliveryDomainView, DeliveryMapView } from '../dataforge/services/delivery-map';

export interface DeliveryMapDialogProps {
  view?: DeliveryMapView;
  loading: boolean;
  error?: string;
  onClose: () => void;
  onReload: () => void;
}

const COLUMNS = ['指标短名', '域码', '口径公式', '单位', '时间字段'];

/** 只读交付映射弹层：数据来自 handoff.json（v3 单文档指针，兼容 v2 按域指针）。 */
export const DeliveryMapDialog: React.FC<DeliveryMapDialogProps> = ({ view, loading, error, onClose, onReload }) => {
  const [active, setActive] = React.useState(0);
  const domains: DeliveryDomainView[] = view?.domains ?? [];
  const current = domains[Math.min(active, Math.max(domains.length - 1, 0))];

  React.useEffect(() => {
    setActive(0);
  }, [view?.runId, view?.message]);

  return (
    <div className="df-delivery-map__mask" onClick={onClose}>
      <div className="df-delivery-map" onClick={event => event.stopPropagation()}>
        <div className="df-delivery-map__header">
          <div>
            <div className="df-delivery-map__title">交付映射</div>
            <div className="df-delivery-map__subtitle">
              {view?.businessName ? `${view.businessName} · ` : ''}
              {view?.runId ? `run ${view.runId}` : '只读查看'}
            </div>
          </div>
          <div className="df-delivery-map__actions">
            <button className="df-btn" onClick={onReload} disabled={loading}>
              {loading ? '加载中…' : '刷新'}
            </button>
            <button className="df-btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        {error && <div className="df-delivery-map__notice df-delivery-map__notice--error">{error}</div>}
        {!error && view?.message && <div className="df-delivery-map__notice">{view.message}</div>}
        {!error && !view && loading && <div className="df-delivery-map__notice">正在读取 handoff.json…</div>}

        {domains.length > 0 && (
          <>
            <div className="df-delivery-map__domains">
              {domains.map((domain, index) => (
                <button
                  key={`${domain.code}-${domain.name}`}
                  className={`df-delivery-map__domain ${index === active ? 'is-active' : ''}`}
                  onClick={() => setActive(index)}
                  title={domain.dir}
                >
                  {domain.name}
                  {typeof domain.tableCount === 'number' ? `（${domain.tableCount} 表）` : ''}
                </button>
              ))}
            </div>

            {current && current.status !== 'ok' && (
              <div className="df-delivery-map__notice df-delivery-map__notice--warn">{current.message}</div>
            )}

            {current && current.status === 'ok' && (
              <div className="df-delivery-map__table-wrap">
                <table className="df-delivery-map__table">
                  <thead>
                    <tr>
                      {COLUMNS.map(column => (
                        <th key={column}>{column}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {current.metrics.map((metric, index) => (
                      <tr key={`${metric.shortName}-${index}`}>
                        <td>{metric.shortName}</td>
                        <td>{metric.domainCode}</td>
                        <td>{metric.formula}</td>
                        <td>{metric.unit}</td>
                        <td>{metric.timeField}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
