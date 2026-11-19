import { request } from './index';
import type { ApiResponse } from './types';

export interface MenuPermission {
  id: number;
  menuName: string;
  menuCode: string;
  icon: string;
  createTime?: string;
  updateTime?: string;
}

export interface MenuRoleBindVO {
  id: number;
  menuName: string;
  menuCode: string;
  path: string;
  icon: string;
  sortOrder: number;
  visible: number;
  status: number;
  roleId: number;
  roleName: string;
  roleCode: string;
}

export interface MenuRoleBindDTO {
  menuId: number;
  roleId: number;
}

/**
 * 菜单权限接口。
 *
 * 大数据组件（文件/库表）权限已统一由 Apache Ranger 接管，
 * 本地 /api/system/permission/file|table/** 已下线（返回 410），
 * 前端不再保留对应调用与模型。Ranger 接口见 api/ranger.ts。
 */
export const systemPermissionApi = {
  async getMenuTree(): Promise<ApiResponse<MenuPermission[]>> {
    return request<ApiResponse<MenuPermission[]>>('/api/system/menu-role/list');
  },

  async getBinds(): Promise<ApiResponse<MenuRoleBindVO[]>> {
    return request<ApiResponse<MenuRoleBindVO[]>>('/api/system/menu-role/binds');
  },

  async bindMenuRoles(data: MenuRoleBindDTO[]): Promise<ApiResponse<void>> {
    return request<ApiResponse<void>>('/api/system/menu-role/bind', {
      method: 'POST',
      body: JSON.stringify(data)
    });
  },

  async deleteMenuPermission(id: number): Promise<ApiResponse<MenuPermission[]>> {
    return request<ApiResponse<MenuPermission[]>>(`/api/system/menu-role/delete?id=${id}`, { method: 'DELETE' });
  }
};
