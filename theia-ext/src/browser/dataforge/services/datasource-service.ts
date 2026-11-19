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
  fetchKafkaTopics,
  fetchLiveDatabases,
  fetchLiveTables,
  fetchTableColumns,
  fetchTableColumnsByName,
  fetchTableMetadata,
  fetchTablesByDataSourceId,
  syncDatasourceMetadata,
  testDatasourceConnectionByConfig,
  updateDatasource
} from '../api/datasource';
import type { DataSource, DatasourceTestResult, DatasourceTypeMeta, KafkaTopicInfo, TableDetailColumn, TableInfo } from '../api/datasource';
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

  testConnection(data: Partial<DataSource>, id?: number): Promise<ApiResponse<DatasourceTestResult>> {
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

  /** Kafka topic 实时元数据（分区数/内部 topic）。 */
  listKafkaTopics(datasourceId: number): Promise<ApiResponse<KafkaTopicInfo[]>> {
    return fetchKafkaTopics(datasourceId);
  },

  /** 实时读取库/namespace 列表（Kafka / HBase）。 */
  listLiveDatabases(datasourceId: number): Promise<ApiResponse<string[]>> {
    return fetchLiveDatabases(datasourceId);
  },

  /** 实时读取某库/namespace 下的表（HBase 的 tableName 为裸表名）。 */
  listLiveTables(datasourceId: number, databaseName?: string): Promise<ApiResponse<TableInfo[]>> {
    return fetchLiveTables(datasourceId, databaseName);
  },

  listColumns(storageEngine: string, databaseName: string, tableName: string): Promise<ApiResponse<TableDetailColumn[]>> {
    return fetchTableColumns(storageEngine, databaseName, tableName);
  },

  /** 仅按库 + 表读取字段（不限定 storageEngine，供数据权限页使用） */
  listColumnsByName(databaseName: string, tableName: string): Promise<ApiResponse<TableDetailColumn[]>> {
    return fetchTableColumnsByName(databaseName, tableName);
  },

  getTableMetadata(datasourceId: number, databaseName: string, tableName: string): Promise<ApiResponse<PageResult<TableInfo>>> {
    return fetchTableMetadata(datasourceId, databaseName, tableName);
  }
};

export default datasourceService;
