/**
 * 数据源领域服务：数据源 CRUD、连接测试、元数据同步与库表/字段读取。
 *
 * 数据探查、数据质量模板、系统管理、权限管理共用这一份入口，
 * 避免各视图各自 import api/datasource。
 */

import {
  createDatasource,
  deleteDatasource,
  fetchAllDataSources,
  fetchConnectionTypes,
  fetchDatabasesByDatasourceConfig,
  fetchDatasourceList,
  fetchDatasourceTypes,
  fetchTableColumns,
  fetchTableMetadata,
  fetchTablesByDataSourceId,
  syncDatasourceMetadata,
  testDatasourceConnectionByConfig,
  updateDatasource
} from '../api/datasource';
import type { DataSource, DatasourceTypeMeta, TableDetailColumn, TableInfo } from '../api/datasource';
import type { ApiResponse, PageResult } from '../api/types';

export const datasourceService = {
  /** 分页列表 */
  list(current = 1, size = 10): Promise<ApiResponse<PageResult<DataSource>>> {
    return fetchDatasourceList(current, size);
  },

  /** 全量列表（下拉选项） */
  listAll(): Promise<ApiResponse<DataSource[]>> {
    return fetchAllDataSources();
  },

  listTypes(): Promise<ApiResponse<DatasourceTypeMeta[]>> {
    return fetchDatasourceTypes();
  },

  listConnectionTypes(): Promise<ApiResponse<string[]>> {
    return fetchConnectionTypes();
  },

  create(data: Partial<DataSource>): Promise<ApiResponse<void>> {
    return createDatasource(data);
  },

  update(data: Partial<DataSource>): Promise<ApiResponse<void>> {
    return updateDatasource(data);
  },

  remove(id: number): Promise<ApiResponse<void>> {
    return deleteDatasource(id);
  },

  testConnection(data: Partial<DataSource>, id?: number): Promise<ApiResponse<{ success: boolean; message: string; costTime?: string }>> {
    return testDatasourceConnectionByConfig(data, id);
  },

  syncMetadata(id: number): Promise<ApiResponse<void>> {
    return syncDatasourceMetadata(id);
  },

  /** 按连接配置探测可访问数据库 */
  listDatabases(data: Partial<DataSource>): Promise<ApiResponse<string[]>> {
    return fetchDatabasesByDatasourceConfig(data);
  },

  listTables(datasourceId: number, current = 1, size = 10000): Promise<ApiResponse<PageResult<TableInfo>>> {
    return fetchTablesByDataSourceId(datasourceId, current, size);
  },

  listColumns(storageEngine: string, databaseName: string, tableName: string): Promise<ApiResponse<TableDetailColumn[]>> {
    return fetchTableColumns(storageEngine, databaseName, tableName);
  },

  getTableMetadata(datasourceId: number, databaseName: string, tableName: string): Promise<ApiResponse<PageResult<TableInfo>>> {
    return fetchTableMetadata(datasourceId, databaseName, tableName);
  }
};

export default datasourceService;
