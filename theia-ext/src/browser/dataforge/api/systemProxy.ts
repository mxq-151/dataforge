import { request } from './index';
import type { ApiResponse, PageResult } from './types';

export interface ProxyVO {
  id: number;
  proxyName: string;
  proxyCode: string;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  description: string;
  status: number;
  userId: number | null;
  username: string;
  userRealName: string;
  roleIds: number[];
  password?: string;
  createTime: string;
  updateTime: string;
}

export interface ProxyDTO {
  id?: number;
  proxyName: string;
  proxyCode: string;
  contactName?: string;
  contactPhone?: string;
  contactEmail?: string;
  description?: string;
  status?: number;
  userId?: number;
  roleIds?: number[];
  password?: string;
}

export const proxyApi = {
  async getList(params: {
    current: number;
    size: number;
    proxyName?: string;
    status?: number;
  }): Promise<ApiResponse<PageResult<ProxyVO>>> {
    const qs: Record<string, string> = { current: String(params.current), size: String(params.size) };
    if (params.proxyName) qs.proxyName = params.proxyName;
    if (params.status !== undefined) qs.status = String(params.status);
    return request<ApiResponse<PageResult<ProxyVO>>>('/api/system/proxy/list', { params: qs });
  },

  async createProxy(data: ProxyDTO): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>('/api/system/proxy', {
      method: 'POST',
      body: JSON.stringify(data)
    });
  },

  async updateProxy(data: ProxyDTO): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>('/api/system/proxy', {
      method: 'PUT',
      body: JSON.stringify(data)
    });
  },

  async deleteProxy(id: number): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>(`/api/system/proxy/${id}`, { method: 'DELETE' });
  },

  async bindUser(proxyId: number, userId: number): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>(`/api/system/proxy/${proxyId}/bind-user/${userId}`, { method: 'POST' });
  },

  async unbindUser(proxyId: number, userId: number): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>(`/api/system/proxy/${proxyId}/unbind-user/${userId}`, { method: 'DELETE' });
  }
};
