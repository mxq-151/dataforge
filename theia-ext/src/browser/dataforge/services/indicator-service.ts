/**
 * 指标管理领域服务。
 *
 * 只做 api 调用的收口：视图不再直接 import indicatorApi，
 * 返回类型与 api 保持一致，不做额外的数据整形（分页归一化仍在 utils/indicatorData）。
 */

import { indicatorApi } from '../api/indicator';
import type { IndicatorDTO, IndicatorVO } from '../api/indicator';
import type { ApiResponse, PageResult } from '../api/types';
import type { IndicatorListQuery } from '../utils/indicatorData';

export const indicatorService = {
  list(params: IndicatorListQuery = {}): Promise<ApiResponse<PageResult<IndicatorVO>>> {
    return indicatorApi.getList(params);
  },

  getById(id: number): Promise<ApiResponse<IndicatorVO>> {
    return indicatorApi.getById(id);
  },

  filter(params: { projectCode?: string; topic?: string; keyword?: string } = {}): Promise<ApiResponse<IndicatorVO[]>> {
    return indicatorApi.filter(params);
  },

  batchSave(data: IndicatorDTO[]): Promise<ApiResponse<null>> {
    return indicatorApi.batchSave(data);
  },

  update(data: IndicatorDTO): Promise<ApiResponse<null>> {
    return indicatorApi.update(data);
  },

  remove(ids: number[]): Promise<ApiResponse<null>> {
    return indicatorApi.batchDelete(ids);
  }
};

export default indicatorService;
