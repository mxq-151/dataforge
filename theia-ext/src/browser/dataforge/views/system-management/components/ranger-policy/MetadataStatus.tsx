import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { ServiceResourceMeta } from './types';

interface Props {
  meta: ServiceResourceMeta | null;
  isKafkaService: boolean;
  isHbaseService: boolean;
  onRetry: () => void;
}

/** 元数据状态提示：失败必须明确说「元数据不可用」并给重试，不能展示成空列表。 */
const MetadataStatus: React.FC<Props> = ({ meta, isKafkaService, isHbaseService, onRetry }) => {
  const target = isKafkaService ? 'topic' : isHbaseService ? 'namespace/表' : '库/表';
  if (!meta || meta.status === 'loading') {
    return <div className="sys-mgmt__ranger-form-hint">{target}元数据加载中…</div>;
  }
  if (meta.status === 'error') {
    return (
      <div className="sys-mgmt__ranger-meta-banner">
        <div>
          <div className="sys-mgmt__ranger-meta-banner-title">
            {meta.errorTitle || '元数据不可用'}
            {meta.errorCode && <span className="sys-mgmt__ranger-inline-note">（{meta.errorCode}）</span>}
          </div>
          <div>无法读取{target}元数据：{meta.error}</div>
          {meta.errorHint && <div>处理建议：{meta.errorHint}</div>}
          {meta.source === 'synced' && (
            <div>
              已回退到平台已同步元数据（非实时）：可选择已知{target}，但可能缺少最新变更；修复后请点重试。
            </div>
          )}
          {meta.source !== 'synced' && (
            <div>可重试，或在下方「自定义值」手工添加已知存在的{target}；手工兜底不受元数据影响。</div>
          )}
        </div>
        <button className="sys-mgmt__btn-link" onClick={onRetry}>
          <RefreshCw size={12} /> 重试
        </button>
      </div>
    );
  }
  if (meta.status === 'unmapped') {
    return (
      <div className="sys-mgmt__ranger-meta-banner">
        <div>
          <div className="sys-mgmt__ranger-meta-banner-title">无法列出{target}</div>
          <div>{meta.error}；请手工填写（多个值用英文逗号分隔）。</div>
        </div>
      </div>
    );
  }
  if (meta.warning) return <div className="sys-mgmt__ranger-form-hint">{meta.warning}</div>;
  if (meta.databases.length === 0) {
    return (
      <div className="sys-mgmt__ranger-form-hint">
        元数据中暂未同步到{target}；可选择通配 *，或手工添加自定义值。
      </div>
    );
  }
  return null;
};

export default MetadataStatus;
