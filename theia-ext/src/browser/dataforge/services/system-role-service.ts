/**
 * 系统管理 · 角色领域服务。
 */

import { systemRoleApi } from '../api/systemRole';
import type { RoleInfo } from '../api/systemRole';
import type { ApiResponse, PageResult } from '../api/types';

export const systemRoleService = {
  list(params: { current?: number; size?: number; roleName?: string }): Promise<ApiResponse<PageResult<RoleInfo>>> {
    return systemRoleApi.getRoleList(params);
  },

  listAll(): Promise<ApiResponse<RoleInfo[]>> {
    return systemRoleApi.getAllRoles();
  },

  create(data: Partial<RoleInfo>): Promise<ApiResponse<void>> {
    return systemRoleApi.createRole(data);
  },

  update(data: Partial<RoleInfo>): Promise<ApiResponse<void>> {
    return systemRoleApi.updateRole(data);
  },

  remove(id: number): Promise<ApiResponse<void>> {
    return systemRoleApi.deleteRole(id);
  }
};

export default systemRoleService;
