/**
 * 系统管理 · 代理用户领域服务。
 */

import { proxyApi } from '../api/systemProxy';
import type { ProxyDTO, ProxyVO } from '../api/systemProxy';
import type { ApiResponse, PageResult } from '../api/types';

export const systemProxyService = {
  list(params: { current: number; size: number; proxyName?: string; status?: number }): Promise<ApiResponse<PageResult<ProxyVO>>> {
    return proxyApi.getList(params);
  },

  create(data: ProxyDTO): Promise<ApiResponse<void>> {
    return proxyApi.createProxy(data);
  },

  update(data: ProxyDTO): Promise<ApiResponse<void>> {
    return proxyApi.updateProxy(data);
  },

  remove(id: number): Promise<ApiResponse<void>> {
    return proxyApi.deleteProxy(id);
  },

  bindUser(proxyId: number, userId: number): Promise<ApiResponse<void>> {
    return proxyApi.bindUser(proxyId, userId);
  },

  unbindUser(proxyId: number, userId: number): Promise<ApiResponse<void>> {
    return proxyApi.unbindUser(proxyId, userId);
  }
};

export default systemProxyService;
