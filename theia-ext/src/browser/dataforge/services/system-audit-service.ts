/**
 * 系统管理 · 审计日志领域服务。
 */

import { systemAuditApi } from '../api/systemAudit';

export const systemAuditService = {
  list(params: Parameters<typeof systemAuditApi.getAuditLogList>[0]) {
    return systemAuditApi.getAuditLogList(params);
  },

  getDetail(id: number) {
    return systemAuditApi.getAuditLogDetail(id);
  },

  listModules() {
    return systemAuditApi.getAuditModules();
  },

  listOperations() {
    return systemAuditApi.getAuditOperations();
  },

  listOperationTypes() {
    return systemAuditApi.getAuditOperationTypes();
  },

  statistics(params?: Parameters<typeof systemAuditApi.getAuditStatistics>[0]) {
    return systemAuditApi.getAuditStatistics(params);
  },

  exportLogs(params: Parameters<typeof systemAuditApi.exportAuditLogs>[0]): Promise<void> {
    return systemAuditApi.exportAuditLogs(params);
  }
};

export default systemAuditService;
