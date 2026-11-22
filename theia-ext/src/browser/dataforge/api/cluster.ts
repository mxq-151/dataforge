/**
 * 集群注册表 API（后端 /api/cluster/**）。
 *
 * 集群是「表身份 / 数据源绑定 / Telemetry 后端」的共同归属口径：
 *   - 表身份 = (storage_engine, cluster_name, catalog_name, database_name, table_name)
 *   - 数据源通过 clusterName 绑定集群
 *   - Telemetry 后端按 `<cluster>/<role>` 动态装配
 *
 * 字段命名与后端一致：camelCase（`WebMvcConfig` 的 @Primary ObjectMapper 生效，
 * yml 里的 SNAKE_CASE 不生效）。
 */

import { request } from './index';
import type { ApiResponse } from './types';

/** 作用域：CLUSTER=同类可多套（请求可带 clusterName）；GLOBAL=全局唯一（Hive/HBase/DS）。 */
export type ClusterScope = 'CLUSTER' | 'GLOBAL';

/** 认证形态：none/basic 用账号密码；bearer/token 把令牌放在 adminPassword（密文落库，不回显）。 */
export type ClusterAuthType = 'none' | 'basic' | 'bearer' | 'token';

export interface ClusterComponentVO {
  role: string;
  version: string;
  /** 脱敏后的连接串（只保留协议 + host:port，路径不参与归属但会回显） */
  connectInfo?: string | null;
  /** 是否已配置密码/令牌；接口绝不回显密文 */
  hasCredential?: boolean;
  authType?: string | null;
  /** JSON 对象字符串（index / mode / path-prefix 等非连接参数） */
  extraParams?: string | null;
  /** 账号（非凭据，编辑时回填用） */
  adminUsername?: string | null;
}

export interface ClusterRegistryVO {
  clusterName: string;
  displayName: string;
  remark?: string | null;
  clusterType: string;
  clusterVersion?: string | null;
  scope?: string | null;
  nativeClusterName?: string | null;
  rangerClusterKey?: string | null;
  status: number;
  revision?: number;
  createTime?: string;
  updateTime?: string;
  endpointKeys?: string[];
  components?: ClusterComponentVO[];
}

export interface ClusterComponentDTO {
  role: string;
  version?: string;
  connectInfo?: string;
  adminUsername?: string;
  /** 空值 = 保留原密码；token/bearer 时必填令牌 */
  adminPassword?: string;
  authType?: ClusterAuthType;
  extraParams?: string;
}

export interface ClusterRegistryDTO {
  clusterName: string;
  displayName?: string;
  remark?: string;
  clusterType: string;
  clusterVersion?: string;
  scope?: ClusterScope;
  nativeClusterName?: string;
  rangerClusterKey?: string;
  status?: number;
  components: ClusterComponentDTO[];
}

export interface ClusterSelfCheck {
  registryEmpty: boolean;
  revision: number;
  clusterCount: number;
  enabledClusterCount: number;
  endpointIndexSize: number;
  unboundDatasourceCount: number;
  issues: string[];
}

/** Telemetry 逐组件连接判定（诊断用；只读，不会真的去连） */
export interface TelemetryClusterBinding {
  component: string;
  credentialMode?: string;
  authType?: string | null;
  role?: string;
  version?: string;
  baseUrls?: string[];
  jdbcUrl?: string | null;
  username?: string | null;
  hasPassword?: boolean;
  credentialUsable?: boolean;
  /** CONNECTABLE / BLOCKED */
  status?: string;
  blockers?: string[];
  pendingSettings?: string[];
  configHints?: Record<string, string>;
}

export interface TelemetryClusterConnection {
  clusterName: string;
  displayName?: string;
  clusterType?: string;
  clusterVersion?: string | null;
  registryRevision?: number;
  status?: string;
  bindings?: TelemetryClusterBinding[];
  findings?: string[];
}

export interface TelemetryClusterCoverage {
  registryRevision: number;
  clusterCount: number;
  connectableBindings: number;
  blockedBindings: number;
  findings: string[];
  clusters: TelemetryClusterConnection[];
}

export interface ClusterListQuery {
  clusterType?: string;
  enabledOnly?: boolean;
  keyword?: string;
}

function toParams(query: ClusterListQuery): Record<string, string> {
  const params: Record<string, string> = {};
  if (query.clusterType) params.clusterType = query.clusterType;
  if (query.keyword) params.keyword = query.keyword;
  if (query.enabledOnly) params.enabledOnly = 'true';
  return params;
}

export const fetchClusterList = (query: ClusterListQuery = {}) =>
  request<ApiResponse<ClusterRegistryVO[]>>('/api/cluster/list', { params: toParams(query) });

export const fetchClusterDetail = (clusterName: string) =>
  request<ApiResponse<ClusterRegistryVO>>(`/api/cluster/${encodeURIComponent(clusterName)}`);

export const createCluster = (payload: ClusterRegistryDTO) =>
  request<ApiResponse<ClusterRegistryVO>>('/api/cluster', {
    method: 'POST',
    body: JSON.stringify(payload)
  });

export const updateCluster = (clusterName: string, payload: ClusterRegistryDTO) =>
  request<ApiResponse<ClusterRegistryVO>>(`/api/cluster/${encodeURIComponent(clusterName)}`, {
    method: 'PUT',
    body: JSON.stringify(payload)
  });

export const updateClusterStatus = (clusterName: string, status: 0 | 1) =>
  request<ApiResponse<void>>(`/api/cluster/${encodeURIComponent(clusterName)}/status`, {
    method: 'PUT',
    params: { status: String(status) }
  });

export const deleteCluster = (clusterName: string) =>
  request<ApiResponse<void>>(`/api/cluster/${encodeURIComponent(clusterName)}`, { method: 'DELETE' });

export const fetchClusterSelfCheck = () => request<ApiResponse<ClusterSelfCheck>>('/api/cluster/self-check');

/**
 * Telemetry 连接诊断：逐集群逐组件给出 CONNECTABLE/BLOCKED 与缺口。
 *
 * <p>`refresh=true` 强制重算（默认按注册表 revision 缓存）；只做静态判定，
 * 不会真的连接目标主机，因此可以随时点。</p>
 */
export const fetchTelemetryClusterConnections = (refresh = false) =>
  request<ApiResponse<TelemetryClusterCoverage>>('/api/telemetry/v1/cluster-connections', {
    params: refresh ? { refresh: 'true' } : undefined
  });
