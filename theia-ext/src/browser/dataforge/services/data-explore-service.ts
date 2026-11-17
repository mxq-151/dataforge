/**
 * 数据探查领域服务。
 *
 * 负责「数据源类型 → 引擎类型」映射、执行结果集解析，以及表详情（字段 + 表元数据）的读取；
 * 这三个能力此前散落在 api/codeExecution 与 api/datasource，由视图直接调用。
 */

import { getEngineTypeByDatasourceType, parseSQLResultData } from '../api/codeExecution';
import { fetchTableColumns, fetchTableMetadata } from '../api/datasource';
import { toServiceError } from './service-error';

export const dataExploreService = {
  /** 数据源类型 → 执行引擎类型（命令型纯函数） */
  resolveEngineType(datasourceType?: string): string {
    return getEngineTypeByDatasourceType(datasourceType);
  },

  /** 解析后端返回的 resultData 结果集（命令型纯函数） */
  parseResultData(resultData: string | null) {
    return parseSQLResultData(resultData);
  },

  /**
   * 表详情所需的两次读取（字段列表 + 表元数据），并发发起；
   * 返回原始响应，由视图继续做展示层映射。
   */
  async loadTableDetail(datasourceId: number, storageEngine: string, databaseName: string, tableName: string) {
    try {
      const [columns, metadata] = await Promise.all([
        fetchTableColumns(storageEngine, databaseName, tableName),
        fetchTableMetadata(datasourceId, databaseName, tableName)
      ]);
      return { columns, metadata };
    } catch (error) {
      throw toServiceError(error, '加载表详情失败');
    }
  }
};

export default dataExploreService;
