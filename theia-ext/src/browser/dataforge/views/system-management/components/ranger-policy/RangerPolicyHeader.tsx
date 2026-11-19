import React from 'react';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import type { RangerFailure, RangerHealth } from '../../../../api/ranger';

interface Props {
  health: RangerHealth | null;
  banner: RangerFailure | null;
  /** 服务列表长度，用于 health 未返回 serviceCount 时兜底展示。 */
  serviceCount: number;
  onRefresh: () => void;
}

/** 标题、连接状态、刷新按钮与「权限服务不可用」横幅。 */
const RangerPolicyHeader: React.FC<Props> = ({ health, banner, serviceCount, onRefresh }) => (
  <>
    <div className="sys-mgmt__ranger-header">
      <div>
        <div className="sys-mgmt__section-title">
          <ShieldAlert size={14} /> Apache Ranger 策略
        </div>
        <div className="sys-mgmt__ranger-subtitle">
          {health?.reachable
            ? `已连接 ${health.adminUrl || 'Ranger Admin'}，纳管 ${health.serviceCount ?? serviceCount} 个服务`
            : banner
              ? banner.title
              : '正在检查 Ranger 连接...'}
        </div>
      </div>
      <button className="sys-mgmt__btn" onClick={onRefresh}>
        <RefreshCw size={14} /> 刷新
      </button>
    </div>

    {banner && (
      <div className="sys-mgmt__ranger-banner">
        <ShieldAlert size={14} />
        <div>
          <div className="sys-mgmt__ranger-banner-title">{banner.title}</div>
          {banner.detail && <div className="sys-mgmt__ranger-banner-detail">{banner.detail}</div>}
          {banner.hint && <div className="sys-mgmt__ranger-banner-hint">处理建议：{banner.hint}</div>}
        </div>
      </div>
    )}
  </>
);

export default RangerPolicyHeader;
