/**
 * 系统管理 · 租户领域服务。
 */

import { tenantApi } from '../api/systemTenant';
import type { TenantDTO, TenantVO } from '../api/systemTenant';
import type { ApiResponse, PageResult } from '../api/types';

export const systemTenantService = {
  list(params: { current: number; size: number; tenantName?: string; status?: number }): Promise<ApiResponse<PageResult<TenantVO>>> {
    return tenantApi.getList(params);
  },

  create(data: TenantDTO): Promise<ApiResponse<void>> {
    return tenantApi.createTenant(data);
  },

  update(data: TenantDTO): Promise<ApiResponse<void>> {
    return tenantApi.updateTenant(data);
  },

  remove(id: number): Promise<ApiResponse<void>> {
    return tenantApi.deleteTenant(id);
  },

  bindUser(tenantId: number, userId: number): Promise<ApiResponse<void>> {
    return tenantApi.bindUser(tenantId, userId);
  },

  unbindUser(tenantId: number, userId: number): Promise<ApiResponse<void>> {
    return tenantApi.unbindUser(tenantId, userId);
  }
};

export default systemTenantService;
