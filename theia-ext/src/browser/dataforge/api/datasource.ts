import { request } from './index';
import type { ApiResponse, PageResult } from './types';

/**
 * 统一的数据源类型元数据（DatasourceTypeMetaVO）。
 * EngineType 与 StorageEngineType 已合并为 DatasourceType，
 * 通过 exec / store / language 描述能力。
 */
export interface DatasourceTypeMeta {
  code: string;
  description?: string;
  exec: boolean;
  store: boolean;
  language: string[];
}

export interface DataSource {
  id: number;
  datasourceName: string;
  datasourceType?: string;
  connectionType?: string;
  url?: string;
  databaseName?: string[];
  username?: string;
  extraParams?: string;
  connectionStatus?: number;
  lastTestTime?: string;
  description?: string;
}

export interface TableInfo {
  id?: number;
  datasourceId?: number;
  storageEngine?: string;
  databaseName?: string;
  tableName: string;
  tableType?: string;
  tableComment?: string;
  storageFormat?: string;
  compression?: string | null;
  location?: string;
  rowCount?: number | null;
  sizeBytes?: number | null;
  hotDays?: number;
  coldDays?: number;
  keepDays?: number;
  columns?: ColumnInfo[];
}

export interface ColumnInfo {
  columnName: string;
  columnType?: string;
  columnComment?: string;
  isPartition?: number;
  isPrimaryKey?: number;
  nullable?: number;
  defaultValue?: string | null;
  ordinalPosition?: number;
}

export interface TableDetailColumn extends ColumnInfo {
  id?: number;
  tableMetadataId?: number;
  storageEngine?: string;
  databaseName?: string;
  tableName?: string;
  storageFormat?: string;
  compression?: string | null;
  location?: string;
  rowCount?: number | null;
  sizeBytes?: number | null;
  hotDays?: number;
  coldDays?: number;
  keepDays?: number;
  syncTime?: string;
  createTime?: string;
  updateTime?: string;
}

export const fetchAllDataSources = () => request<ApiResponse<DataSource[]>>('/api/devops/datasource/all');

export const fetchDatasourceList = (current = 1, size = 10) =>
  request<ApiResponse<PageResult<DataSource>>>('/api/devops/datasource/list', {
    params: { current: String(current), size: String(size) }
  });

/** /types 现返回富结构对象数组（DatasourceTypeMetaVO），含 exec/store/language */
export const fetchDatasourceTypes = () => request<ApiResponse<DatasourceTypeMeta[]>>('/api/devops/datasource/types');

export const fetchConnectionTypes = () => request<ApiResponse<string[]>>('/api/devops/datasource/connection-types');

export const createDatasource = (data: Partial<DataSource>) =>
  request<ApiResponse<void>>('/api/devops/datasource', {
    method: 'POST',
    body: JSON.stringify(data)
  });

export const updateDatasource = (data: Partial<DataSource>) =>
  request<ApiResponse<void>>('/api/devops/datasource', {
    method: 'PUT',
    body: JSON.stringify(data)
  });

export const deleteDatasource = (id: number) => request<ApiResponse<void>>(`/api/devops/datasource/${id}`, { method: 'DELETE' });

/**
 * 数据源连接测试结果。
 * status 为后端类型化状态（如 OK / ZOOKEEPER_UNREACHABLE / HBASE_NOT_READY），
 * 用于界面按具体原因展示，而不是统一显示「连接失败」。
 */
export interface DatasourceTestResult {
  success: boolean;
  message: string;
  costTime?: string;
  status?: string;
}

export const testDatasourceConnectionByConfig = (data: Partial<DataSource>, id?: number) =>
  request<ApiResponse<DatasourceTestResult>>('/api/devops/datasource/test', {
    method: 'POST',
    body: JSON.stringify(data),
    ...(id ? { params: { id: String(id) } } : {})
  });

export const syncDatasourceMetadata = (id: number) =>
  request<ApiResponse<void>>(`/api/devops/datasource/${id}/sync-metadata`, { method: 'POST' });

export const fetchTablesByDataSourceId = (datasourceId: number, current = 1, size = 10000) =>
  request<ApiResponse<PageResult<TableInfo>>>('/api/metadata/tables', {
    params: { current: current.toString(), size: size.toString(), datasourceId: datasourceId.toString() }
  });

export const fetchTableColumns = (storageEngine: string, databaseName: string, tableName: string) =>
  request<ApiResponse<TableDetailColumn[]>>('/api/metadata/table/columns', {
    params: { storageEngine, databaseName, tableName }
  });

/**
 * 只按「库 + 表」读取字段元数据。
 *
 * 数据权限页只知道 Ranger 服务名，无法确定底层数据源的 storageEngine，
 * 后端该参数可选，省略时按库+表查询即可。
 */
export const fetchTableColumnsByName = (databaseName: string, tableName: string) =>
  request<ApiResponse<TableDetailColumn[]>>('/api/metadata/table/columns', {
    params: { databaseName, tableName }
  });

export const fetchTableMetadata = (datasourceId: number, databaseName: string, tableName: string) =>
  request<ApiResponse<PageResult<TableInfo>>>('/api/metadata/tables', {
    params: { current: '1', size: '1', datasourceId: datasourceId.toString(), databaseName, tableName }
  });

export const fetchDatabasesByDatasourceConfig = (data: Partial<DataSource>) =>
  request<ApiResponse<string[]>>('/api/devops/datasource/databases', {
    method: 'POST',
    body: JSON.stringify(data)
  });

/** Kafka topic 实时元数据（名称、分区数、副本数、是否内部 topic）。 */
export interface KafkaTopicInfo {
  name: string;
  partitions: number;
  replicationFactor: number;
  internal: boolean;
}

/** 实时读取某数据源下的 Kafka topic；集群不可达/超时等以业务错误抛出。 */
export const fetchKafkaTopics = (datasourceId: number) =>
  request<ApiResponse<KafkaTopicInfo[]>>(`/api/metadata/datasources/${datasourceId}/kafka/topics`, {
    suppressError: true
  });

/** 实时读取某数据源的库/namespace（Kafka 返回 ["kafka"]，HBase 返回 namespace 列表）。 */
export const fetchLiveDatabases = (datasourceId: number) =>
  request<ApiResponse<string[]>>(`/api/metadata/datasources/${datasourceId}/databases`, {
    suppressError: true
  });

/** 实时读取某数据源下某库/namespace 的表（HBase 的 tableName 为裸表名）。 */
export const fetchLiveTables = (datasourceId: number, databaseName?: string) =>
  request<ApiResponse<TableInfo[]>>(`/api/metadata/datasources/${datasourceId}/tables`, {
    params: databaseName ? { databaseName } : undefined,
    suppressError: true
  });
