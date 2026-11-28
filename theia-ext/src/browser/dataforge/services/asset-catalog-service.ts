/**
 * 资产盘点领域服务：盘点看板。
 */

import { assetCatalogApi } from '../api/assetCatalog';
import type { AssetEnvCode, AssetTaskSortBy } from '../api/assetCatalog';

export const assetCatalogService = {
  // ── 盘点 ──────────────────────────────────────────────────

  getInventoryOverview(params: { projectCode?: string; domainCode?: string; layerCode?: string; env?: AssetEnvCode } = {}) {
    return assetCatalogApi.getInventoryOverview(params);
  },

  getInventoryHealth(params: { env?: AssetEnvCode; domainCode?: string; layerCode?: string } = {}) {
    return assetCatalogApi.getInventoryHealth(params);
  },

  getInventoryByEnvProject() {
    return assetCatalogApi.getInventoryByEnvProject();
  },

  getTopAssets(params: { limit?: number; env?: AssetEnvCode } = {}) {
    return assetCatalogApi.getTopAssets(params);
  },

  getTopComputeTasks(params: { sortBy: AssetTaskSortBy; limit?: number; env?: AssetEnvCode }) {
    return assetCatalogApi.getTopComputeTasks(params);
  },

  getTaskDelayRate(params: { days?: number; env?: AssetEnvCode } = {}) {
    return assetCatalogApi.getTaskDelayRate(params);
  },

  getSizeGrowthAnomalies(params: { growthPercent?: number; minSizeBytes?: number; env?: AssetEnvCode } = {}) {
    return assetCatalogApi.getSizeGrowthAnomalies(params);
  },

  getAnnotationGaps(params: { current?: number; size?: number; env?: AssetEnvCode; domainCode?: string; layerCode?: string } = {}) {
    return assetCatalogApi.getAnnotationGaps(params);
  }
};

export default assetCatalogService;
