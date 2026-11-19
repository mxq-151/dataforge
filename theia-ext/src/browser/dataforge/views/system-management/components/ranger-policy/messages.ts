import type { RangerFailure, RangerHealth } from '../../../../api/ranger';

/** 后端元数据错误码 → 面向用户的标题与处理建议（不要把不同故障混成一句）。 */
export const RESOURCE_ERROR_HINTS: Record<string, { title: string; hint: string }> = {
  KAFKA_UNREACHABLE: {
    title: 'Kafka 集群不可达',
    hint: '检查数据源的 bootstrap 地址/端口是否可访问，以及网络/安全组是否放行后重试。'
  },
  KAFKA_AUTH_FAILED: {
    title: 'Kafka 认证失败',
    hint: '检查数据源中的 SASL 用户名/密码或 ACL 配置是否有权限读取 topic 元数据。'
  },
  KAFKA_TIMEOUT: {
    title: 'Kafka 请求超时',
    hint: '集群繁忙或网络延迟较高，请稍后重试；持续超时请检查 broker 负载。'
  },
  ZOOKEEPER_UNREACHABLE: {
    title: 'ZooKeeper 不可达',
    hint: 'HBase 依赖 ZooKeeper；请检查数据源的 ZK 地址/端口与网络连通性后重试。'
  },
  HBASE_NOT_READY: {
    title: 'HBase 未就绪',
    hint: 'ZooKeeper 可达但 HBase Master/RegionServer 未就绪，请检查 HBase 集群状态。'
  },
  HBASE_AUTH_FAILED: {
    title: 'HBase 认证失败',
    hint: '检查 Kerberos 或数据源账号是否有权限读取 namespace/表元数据。'
  },
  HBASE_TIMEOUT: {
    title: 'HBase 请求超时',
    hint: '集群繁忙或网络延迟较高，请稍后重试；持续超时请检查 RegionServer 状态。'
  },
  CONFIG_INVALID: {
    title: '数据源配置不完整',
    hint: '请先补全数据源的连接地址（url）后重试。'
  }
};

/** 解析后端 "[CODE]: 描述" 形式的消息；未知错误也保留原文。 */
export function parseResourceMetaError(message: string): { code?: string; detail: string; title: string; hint: string } {
  const text = (message || '').trim();
  const matched = /\[([A-Z0-9_]+)\]\s*:?\s*([\s\S]*)/.exec(text);
  const code = matched?.[1];
  const detail = (matched?.[2] || text).trim() || text;
  const mapped = code ? RESOURCE_ERROR_HINTS[code] : undefined;
  return {
    code,
    detail,
    title: mapped?.title || '元数据读取失败',
    hint: mapped?.hint || '请稍后重试；如集群正常但仍失败，可先手工填写已知存在的资源。'
  };
}

/**
 * 顶部横幅只描述「确实不可用的原因」，三种失败要分开：
 * 后端连不上 / 后端缺 /api/ranger 路由 / 后端正常但 Ranger 不可达。
 */
export function buildRangerBanner(
  health: RangerHealth | null,
  healthFailure: RangerFailure | null
): RangerFailure | null {
  return (
    healthFailure ??
    (health && !health.enabled
      ? {
          kind: 'unknown',
          title: '后端未启用 Ranger',
          detail: '后端配置 dataforge.ranger.enabled=false，数据权限能力未开启。',
          hint: '启用 Ranger 后重启 dataforge-server，再刷新本页。'
        }
      : health && !health.reachable
        ? {
            kind: 'ranger-unreachable',
            title: '权限服务不可用（Ranger 不可达）',
            detail: health.error || `无法连接 ${health.adminUrl || 'Ranger Admin'}`,
            hint: '为避免误放行，策略配置已禁用；请确认 Ranger Admin 正常运行（默认 http://127.0.0.1:6080）。'
          }
        : null)
  );
}
