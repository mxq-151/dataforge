/**
 * 系统管理 · 权限领域服务：菜单权限 + 项目权限。
 *
 * 大数据组件（文件/库表）权限由 Apache Ranger 统一承载，
 * 见 services/ranger-service.ts；本地对应接口已下线。
 */

import { systemPermissionApi } from '../api/systemPermission';
import { projectPermissionApi } from '../api/systemProjectPermission';
import type { BatchProjectPermissionDTO } from '../api/systemProjectPermission';

export const systemPermissionService = {
  // ── 菜单权限 ──────────────────────────────────────────────

  getMenuTree() {
    return systemPermissionApi.getMenuTree();
  },

  getBinds() {
    return systemPermissionApi.getBinds();
  },

  bindMenuRoles(data: Parameters<typeof systemPermissionApi.bindMenuRoles>[0]) {
    return systemPermissionApi.bindMenuRoles(data);
  },

  removeMenuPermission(id: number) {
    return systemPermissionApi.deleteMenuPermission(id);
  }
};

export const projectPermissionService = {
  getByRoleId(roleId: number) {
    return projectPermissionApi.getByRoleId(roleId);
  },

  getByProjectId(projectId: number) {
    return projectPermissionApi.getByProjectId(projectId);
  },

  batchAssignPermissions(data: BatchProjectPermissionDTO) {
    return projectPermissionApi.batchAssignPermissions(data);
  },

  removePermission(roleId: number, projectId: number) {
    return projectPermissionApi.removePermission(roleId, projectId);
  }
};
