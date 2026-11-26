/**
 * 资产目录领域服务：目录树 / 检索 / 详情 / 盘点看板。
 */

import { assetCatalogApi } from '../api/assetCatalog';
import type { AssetEnvCode, AssetSearchType, AssetTaskSortBy, CatalogViewMode } from '../api/assetCatalog';

export const assetCatalogService = {
  // ── 目录与检索 ────────────────────────────────────────────

  getCatalogTree(
    params: { view?: CatalogViewMode; datasourceId?: number; databaseName?: string; keyword?: string; env?: AssetEnvCode } = {}
  ) {
    return assetCatalogApi.getCatalogTree(params);
  },

  search(params: {
    keyword: string;
    types?: AssetSearchType[];
    current?: number;
    size?: number;
    layerCode?: string;
    domainCode?: string;
    env?: AssetEnvCode;
  }) {
    return assetCatalogApi.search(params);
  },

  suggest(keyword: string, env?: AssetEnvCode) {
    return assetCatalogApi.suggest(keyword, env);
  },

  // ── 表详情 ────────────────────────────────────────────────

  getTableDetail(id: number) {
    return assetCatalogApi.getTableDetail(id);
  },

  getTableProducers(id: number) {
    return assetCatalogApi.getTableProducers(id);
  },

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
