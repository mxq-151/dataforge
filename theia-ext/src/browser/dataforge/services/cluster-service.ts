/**
 * 集群注册表领域服务：系统管理「集群配置」页的统一入口。
 *
 * 视图层不直接 import api/cluster，避免后续接口调整时多点改动
 * （与 datasource-service / ranger-service 保持同一分层）。
 */

import {
  createCluster,
  deleteCluster,
  fetchClusterDetail,
  fetchClusterList,
  fetchClusterSelfCheck,
  fetchTelemetryClusterConnections,
  updateCluster,
  updateClusterStatus
} from '../api/cluster';
import type { ClusterListQuery, ClusterRegistryDTO, ClusterRegistryVO, ClusterSelfCheck, TelemetryClusterCoverage } from '../api/cluster';
import type { ApiResponse } from '../api/types';

export const clusterService = {
  list(query: ClusterListQuery = {}): Promise<ApiResponse<ClusterRegistryVO[]>> {
    return fetchClusterList(query);
  },

  get(clusterName: string): Promise<ApiResponse<ClusterRegistryVO>> {
    return fetchClusterDetail(clusterName);
  },

  create(payload: ClusterRegistryDTO): Promise<ApiResponse<ClusterRegistryVO>> {
    return createCluster(payload);
  },

  update(clusterName: string, payload: ClusterRegistryDTO): Promise<ApiResponse<ClusterRegistryVO>> {
    return updateCluster(clusterName, payload);
  },

  setStatus(clusterName: string, status: 0 | 1): Promise<ApiResponse<void>> {
    return updateClusterStatus(clusterName, status);
  },

  remove(clusterName: string): Promise<ApiResponse<void>> {
    return deleteCluster(clusterName);
  },

  selfCheck(): Promise<ApiResponse<ClusterSelfCheck>> {
    return fetchClusterSelfCheck();
  },

  /** Telemetry 逐组件连接判定（静态判定，不发起真实连接） */
  telemetryConnections(refresh = false): Promise<ApiResponse<TelemetryClusterCoverage>> {
    return fetchTelemetryClusterConnections(refresh);
  }
};
