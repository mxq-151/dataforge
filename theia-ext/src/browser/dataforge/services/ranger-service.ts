/**
 * 权限中心 · Apache Ranger 领域服务。
 *
 * 策略与鉴权全部落到 dataforge-server 的 /api/ranger/**，平台本地不再保存
 * 文件/库表权限配置；Ranger 不可达时后端返回 503（fail-close）。
 */

import { rangerApi } from '../api/ranger';

export const rangerService = {
  health() {
    return rangerApi.health();
  },

  listServices() {
    return rangerApi.listServices();
  },

  getResources(serviceName: string) {
    return rangerApi.getResources(serviceName);
  },

  getMappings() {
    return rangerApi.getMappings();
  },

  listPolicies(params: Parameters<typeof rangerApi.listPolicies>[0]) {
    return rangerApi.listPolicies(params);
  },

  getPolicy(id: number) {
    return rangerApi.getPolicy(id);
  },

  createPolicy(data: Parameters<typeof rangerApi.createPolicy>[0]) {
    return rangerApi.createPolicy(data);
  },

  updatePolicy(id: number, data: Parameters<typeof rangerApi.updatePolicy>[1]) {
    return rangerApi.updatePolicy(id, data);
  },

  deletePolicy(id: number) {
    return rangerApi.deletePolicy(id);
  },

  authorize(data: Parameters<typeof rangerApi.authorize>[0]) {
    return rangerApi.authorize(data);
  },

  grants(params: Parameters<typeof rangerApi.grants>[0]) {
    return rangerApi.grants(params);
  },

  listTenantRoles(tenantId: number) {
    return rangerApi.listTenantRoles(tenantId);
  },

  bindTenantRole(tenantId: number, roleId: number) {
    return rangerApi.bindTenantRole(tenantId, roleId);
  },

  unbindTenantRole(tenantId: number, roleId: number, options?: Parameters<typeof rangerApi.unbindTenantRole>[2]) {
    return rangerApi.unbindTenantRole(tenantId, roleId, options);
  },

  listRoleMappings(params: Parameters<typeof rangerApi.listRoleMappings>[0]) {
    return rangerApi.listRoleMappings(params);
  },

  getRoleMapping(id: number) {
    return rangerApi.getRoleMapping(id);
  },

  createRoleMapping(data: Parameters<typeof rangerApi.createRoleMapping>[0]) {
    return rangerApi.createRoleMapping(data);
  },

  updateRoleMapping(id: number, data: Parameters<typeof rangerApi.updateRoleMapping>[1], dryRun = false) {
    return rangerApi.updateRoleMapping(id, data, dryRun);
  },

  deleteRoleMapping(id: number, options?: Parameters<typeof rangerApi.deleteRoleMapping>[1]) {
    return rangerApi.deleteRoleMapping(id, options);
  },

  bootstrapRoleMappings(options?: Parameters<typeof rangerApi.bootstrapRoleMappings>[0]) {
    return rangerApi.bootstrapRoleMappings(options);
  },

  roleMappingPolicies(id: number) {
    return rangerApi.roleMappingPolicies(id);
  }
};
