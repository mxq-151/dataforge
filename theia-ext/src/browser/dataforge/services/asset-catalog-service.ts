/**
 * 资产目录领域服务：目录树 / 检索 / 详情 / 治理写操作 / 盘点看板。
 */

import { assetCatalogApi } from '../api/assetCatalog';
import type { AssetEnvCode, AssetLifecycleVO, AssetSearchType, AssetTaskSortBy, CatalogViewMode } from '../api/assetCatalog';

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

  getTableIndicators(id: number) {
    return assetCatalogApi.getTableIndicators(id);
  },

  getTableQuality(id: number) {
    return assetCatalogApi.getTableQuality(id);
  },

  previewTable(id: number, params: { limit?: number; partition?: string } = {}) {
    return assetCatalogApi.previewTable(id, params);
  },

  // ── 资产治理（写操作）────────────────────────────────────

  updateOwner(id: number, payload: { businessOwner?: string; techOwner?: string }) {
    return assetCatalogApi.updateOwner(id, payload);
  },

  updateCategory(id: number, payload: { categoryCode?: string; topic?: string; visibility?: string; assetLevel?: string }) {
    return assetCatalogApi.updateCategory(id, payload);
  },

  updateTags(id: number, tagCodes: string[]) {
    return assetCatalogApi.updateTags(id, tagCodes);
  },

  updateLifecycle(id: number, payload: AssetLifecycleVO) {
    return assetCatalogApi.updateLifecycle(id, payload);
  },

  getTableDoc(id: number) {
    return assetCatalogApi.getTableDoc(id);
  },

  saveTableDoc(id: number, content: string) {
    return assetCatalogApi.saveTableDoc(id, content);
  },

  listDocHistory(id: number) {
    return assetCatalogApi.listDocHistory(id);
  },

  refreshTableMetadata(id: number) {
    return assetCatalogApi.refreshTableMetadata(id);
  },

  // ── 字典 ──────────────────────────────────────────────────

  listTags() {
    return assetCatalogApi.listTags();
  },

  listCategories() {
    return assetCatalogApi.listCategories();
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
