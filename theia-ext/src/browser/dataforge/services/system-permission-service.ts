/**
 * 系统管理 · 权限领域服务：菜单 / 文件 / 库表权限与项目权限。
 */

import { systemPermissionApi } from '../api/systemPermission';
import type { FilePermission, TablePermissionDTO } from '../api/systemPermission';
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
  },

  // ── 文件权限 ──────────────────────────────────────────────

  listFilePermissions(params: { current: number; size: number }) {
    return systemPermissionApi.getFilePermissionList(params);
  },

  createFilePermission(data: Partial<FilePermission>) {
    return systemPermissionApi.saveFilePermission(data);
  },

  updateFilePermission(data: Partial<FilePermission>) {
    return systemPermissionApi.updateFilePermission(data);
  },

  removeFilePermission(id: number) {
    return systemPermissionApi.deleteFilePermission(id);
  },

  // ── 库表权限 ──────────────────────────────────────────────

  listTablePermissions(params: { current: number; size: number }) {
    return systemPermissionApi.getTablePermissionList(params);
  },

  createTablePermission(data: TablePermissionDTO) {
    return systemPermissionApi.saveTablePermission(data);
  },

  updateTablePermission(data: TablePermissionDTO) {
    return systemPermissionApi.updateTablePermission(data);
  },

  removeTablePermission(id: number) {
    return systemPermissionApi.deleteTablePermission(id);
  },

  // ── 角色权限（供后续角色授权页使用，与 api 保持同签名） ────

  getRolePermissions(roleId: number) {
    return systemPermissionApi.getRolePermissions(roleId);
  },

  assignRolePermissions(roleId: number, data: Parameters<typeof systemPermissionApi.assignRolePermissions>[1]) {
    return systemPermissionApi.assignRolePermissions(roleId, data);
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
