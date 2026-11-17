/**
 * 数据质量领域服务：规则模板 CRUD / SQL 预览、规则 CRUD / 试跑 / 登记，以及质量大盘。
 *
 * api 层统一带 suppressError: true（不触发全局 toast），错误原样抛给调用方，
 * 由面板自行呈现在错误态里，这里不再包一层。
 */

import { qualityApi } from '../api/quality';
import type { QualityRuleListParams, QualityRuleSaveDTO, QualityTemplateSaveDTO } from '../api/quality';
import type { ApiResponse, PageResult } from '../api/types';
import type { QualityOverviewVO, QualityRuleRegisterVO, QualityRuleResultVO, QualityRuleTemplateVO, QualityRuleVO } from '../types/quality';

export const qualityService = {
  // ── 规则模板 ──────────────────────────────────────────────

  listBuiltinTemplates(): Promise<ApiResponse<QualityRuleTemplateVO[]>> {
    return qualityApi.listBuiltinTemplates();
  },

  listTemplates(params: { current?: number; size?: number; ruleType?: string; keyword?: string } = {}) {
    return qualityApi.listTemplates(params);
  },

  createTemplate(data: QualityTemplateSaveDTO): Promise<ApiResponse<null>> {
    return qualityApi.createTemplate(data);
  },

  updateTemplate(data: QualityTemplateSaveDTO): Promise<ApiResponse<null>> {
    return qualityApi.updateTemplate(data);
  },

  removeTemplate(id: number): Promise<ApiResponse<null>> {
    return qualityApi.deleteTemplate(id);
  },

  previewSql(payload: Parameters<typeof qualityApi.previewSql>[0]) {
    return qualityApi.previewSql(payload);
  },

  // ── 监控规则 ──────────────────────────────────────────────

  listRules(params: QualityRuleListParams = {}): Promise<ApiResponse<PageResult<QualityRuleVO>>> {
    return qualityApi.listRules(params);
  },

  createRule(data: QualityRuleSaveDTO): Promise<ApiResponse<null>> {
    return qualityApi.createRule(data);
  },

  updateRule(data: QualityRuleSaveDTO): Promise<ApiResponse<null>> {
    return qualityApi.updateRule(data);
  },

  removeRule(id: number): Promise<ApiResponse<null>> {
    return qualityApi.deleteRule(id);
  },

  testRunRule(payload: { ruleId?: number; rule?: QualityRuleSaveDTO; batchNo?: string }): Promise<ApiResponse<QualityRuleResultVO>> {
    return qualityApi.testRunRule(payload);
  },

  batchCreateRulesByTemplate(payload: Parameters<typeof qualityApi.batchCreateRulesByTemplate>[0]) {
    return qualityApi.batchCreateRulesByTemplate(payload);
  },

  registerRule(data: QualityRuleSaveDTO): Promise<ApiResponse<QualityRuleRegisterVO>> {
    return qualityApi.registerRule(data);
  },

  reportResult(payload: Parameters<typeof qualityApi.reportResult>[0]): Promise<ApiResponse<null>> {
    return qualityApi.reportResult(payload);
  },

  getOverview(params: { startDate?: string; endDate?: string } = {}): Promise<ApiResponse<QualityOverviewVO>> {
    return qualityApi.getOverview(params);
  }
};

export default qualityService;
