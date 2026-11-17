/**
 * 数据集成领域服务：任务 CRUD、上下线、状态与提交日志。
 */

import { dataIntegrationApi } from '../api/dataIntegration';
import type {
  IntegrationListParams,
  IntegrationOptionsVO,
  IntegrationParamsDTO,
  IntegrationSubmitLogVO,
  IntegrationSubmitResultVO,
  IntegrationTaskDTO,
  IntegrationTaskStatusVO,
  IntegrationTaskVO
} from '../api/dataIntegration';
import type { ApiResponse, PageResult } from '../api/types';

export const dataIntegrationService = {
  getOptions(): Promise<ApiResponse<IntegrationOptionsVO>> {
    return dataIntegrationApi.getOptions();
  },

  list(params: IntegrationListParams = {}): Promise<ApiResponse<PageResult<IntegrationTaskVO>>> {
    return dataIntegrationApi.getList(params);
  },

  getById(id: number): Promise<ApiResponse<IntegrationTaskVO>> {
    return dataIntegrationApi.getById(id);
  },

  create(data: IntegrationTaskDTO): Promise<ApiResponse<IntegrationTaskVO>> {
    return dataIntegrationApi.create(data);
  },

  update(data: IntegrationTaskDTO): Promise<ApiResponse<IntegrationTaskVO>> {
    return dataIntegrationApi.update(data);
  },

  remove(id: number): Promise<ApiResponse<null>> {
    return dataIntegrationApi.remove(id);
  },

  updateParams(id: number, data: IntegrationParamsDTO): Promise<ApiResponse<IntegrationTaskVO>> {
    return dataIntegrationApi.updateParams(id, data);
  },

  submit(id: number, overrides?: IntegrationParamsDTO): Promise<ApiResponse<IntegrationSubmitResultVO>> {
    return dataIntegrationApi.submit(id, overrides);
  },

  offline(id: number): Promise<ApiResponse<IntegrationSubmitResultVO>> {
    return dataIntegrationApi.offline(id);
  },

  status(id: number): Promise<ApiResponse<IntegrationTaskStatusVO>> {
    return dataIntegrationApi.status(id);
  },

  logs(id: number, limit = 20): Promise<ApiResponse<IntegrationSubmitLogVO[]>> {
    return dataIntegrationApi.logs(id, limit);
  },

  logDetail(logId: number): Promise<ApiResponse<IntegrationSubmitLogVO>> {
    return dataIntegrationApi.logDetail(logId);
  }
};

export default dataIntegrationService;
