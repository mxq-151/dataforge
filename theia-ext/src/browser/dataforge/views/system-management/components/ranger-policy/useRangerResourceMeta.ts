import { useCallback, useEffect, useRef, useState } from 'react';
import type { RangerMapping, RangerResourceDef, RangerServiceView, RangerAccessType } from '../../../../api/ranger';
import { describeRangerError, primaryResourceDefs } from '../../../../api/ranger';
import type { DataSource, KafkaTopicInfo } from '../../../../api/datasource';
import { datasourceService } from '../../../../services/datasource-service';
import { rangerService } from '../../../../services/ranger-service';
import { parseResourceMetaError } from './messages';
import {
  tableFieldKey,
  type ColumnMeta,
  type HbaseFamilyMeta,
  type ServiceResourceMeta,
  type ToastApi
} from './types';
import { splitHbaseTable } from './types';

/**
 * Ranger 策略弹窗用到的资源元数据：
 * 资源维度定义、服务 → 平台数据源 → 实时资源、表字段与 HBase 列族。
 * 所有请求结果都带状态与失败原因，供界面如实提示。
 */
export function useRangerResourceMeta(toast: ToastApi, services: RangerServiceView[]) {
  const [resourceDefs, setResourceDefs] = useState<RangerResourceDef[]>([]);
  const [accessTypes, setAccessTypes] = useState<RangerAccessType[]>([]);
  const [resourceValues, setResourceValues] = useState<Record<string, string[]>>({});
  const [defsLoading, setDefsLoading] = useState(false);

  /** 当前 Ranger 服务的库/表元数据（级联下拉的唯一来源）。 */
  const [serviceResourceMeta, setServiceResourceMeta] = useState<ServiceResourceMeta | null>(null);
  /** 表字段元数据：库::表 → 字段列表/加载状态/失败原因。 */
  const [columnMeta, setColumnMeta] = useState<Record<string, ColumnMeta>>({});
  const columnMetaRef = useRef<Record<string, ColumnMeta>>({});
  const [columnSearch, setColumnSearch] = useState<Record<string, string>>({});
  /** HBase 表级列族元数据：namespace::table → ROWKEY/列族。 */
  const [familyMeta, setFamilyMeta] = useState<Record<string, HbaseFamilyMeta>>({});
  const familyMetaRef = useRef<Record<string, HbaseFamilyMeta>>({});

  /** 防止服务切换后旧的元数据响应覆盖新服务。 */
  const resourceMetaRequestRef = useRef(0);
  const mappingCacheRef = useRef<RangerMapping | null>(null);
  const datasourceCacheRef = useRef<DataSource[] | null>(null);

  useEffect(() => {
    columnMetaRef.current = columnMeta;
  }, [columnMeta]);

  useEffect(() => {
    familyMetaRef.current = familyMeta;
  }, [familyMeta]);

  const loadResourceDefs = useCallback(
    async (targetService: string) => {
      if (!targetService) {
        setResourceDefs([]);
        setAccessTypes([]);
        return;
      }
      setDefsLoading(true);
      try {
        const res = await rangerService.getResources(targetService);
        const defs = primaryResourceDefs(res.data?.resourceDefs || []);
        setResourceDefs(defs);
        setAccessTypes(res.data?.accessTypes || []);
        setResourceValues(res.data?.resourceValues || {});
        return { defs, accessTypes: res.data?.accessTypes || [] };
      } catch (e) {
        setResourceDefs([]);
        setAccessTypes([]);
        setResourceValues({});
        toast.error(describeRangerError(e, { path: `GET /api/ranger/services/${targetService}/resources` }));
        return { defs: [], accessTypes: [] };
      } finally {
        setDefsLoading(false);
      }
    },
    [toast]
  );

  /** 读取表字段元数据；失败时保留错误原因，供界面如实提示。 */
  const loadColumnsFor = useCallback(async (databaseName: string, tableName: string, force = false) => {
    const key = tableFieldKey(databaseName, tableName);
    if (!force && columnMetaRef.current[key]) return;
    setColumnMeta(prev => ({ ...prev, [key]: { status: 'loading', columns: [] } }));
    try {
      const res = await datasourceService.listColumnsByName(databaseName, tableName);
      if (res.code !== 200) throw new Error(res.message || '字段元数据接口返回失败');
      setColumnMeta(prev => ({
        ...prev,
        [key]: {
          status: 'ready',
          columns: (res.data || []).map(column => column.columnName).filter(Boolean)
        }
      }));
    } catch (e) {
      setColumnMeta(prev => ({
        ...prev,
        [key]: {
          status: 'error',
          columns: [],
          error: e instanceof Error ? e.message : '字段元数据读取失败'
        }
      }));
    }
  }, []);

  /**
   * 读取 HBase 表级列族元数据（ROWKEY + COLUMNFAMILY）。
   * 取不到时保留错误原因，界面如实提示，不编造列族。
   */
  const loadFamiliesFor = useCallback(async (namespace: string, table: string, force = false) => {
    if (!namespace || !table || table === '*') return;
    const key = tableFieldKey(namespace, table);
    if (!force && familyMetaRef.current[key]) return;
    setFamilyMeta(prev => ({ ...prev, [key]: { status: 'loading', rows: [] } }));
    try {
      const res = await datasourceService.listColumns('hbase', namespace, table);
      if (res.code !== 200) throw new Error(res.message || '列族元数据接口返回失败');
      setFamilyMeta(prev => ({ ...prev, [key]: { status: 'ready', rows: res.data || [] } }));
    } catch (e) {
      setFamilyMeta(prev => ({
        ...prev,
        [key]: {
          status: 'error',
          rows: [],
          error: e instanceof Error ? e.message : '列族元数据读取失败'
        }
      }));
    }
  }, []);

  const collectSyncedResources = useCallback(
    async (candidates: DataSource[]): Promise<Record<string, string[]>> => {
      const tablesByDatabase: Record<string, string[]> = {};
      const add = (database: string, table: string) => {
        const name = (table || '').trim();
        if (!name || name === '*') return;
        const key = (database || '').trim() || '*';
        const set = new Set(tablesByDatabase[key] || []);
        set.add(name);
        tablesByDatabase[key] = Array.from(set).sort((a, b) => a.localeCompare(b));
      };
      await Promise.all(
        candidates.map(async ds => {
          try {
            const res = await datasourceService.listTables(ds.id, 1, 10000);
            (res.data?.records || []).forEach(record => add(record.databaseName || '', record.tableName || ''));
          } catch (e) {
            console.warn('平台已同步元数据读取失败', ds.datasourceName, e);
          }
        })
      );
      Object.entries(resourceValues || {}).forEach(([key, values]) => {
        (values || []).forEach(value => {
          if (!value || value === '*') return;
          if (key === 'table') {
            const parts = splitHbaseTable(value);
            add(parts.namespace, parts.table);
          } else if (key === 'topic') {
            add('kafka', value);
          }
        });
      });
      return tablesByDatabase;
    },
    [resourceValues]
  );

  /**
   * 解析「Ranger 服务 → 平台数据源」并读取资源元数据。
   *
   * Kafka / HBase 优先走实时元数据接口；接口失败时必须保留类型化错误并允许重试，
   * 同时用平台已同步元数据兜底，不能退化成空列表让用户误以为「没有资源」。
   */
  const loadServiceResourceMeta = useCallback(
    async (targetService: string, defs: RangerResourceDef[]) => {
      const needsMeta = defs.some(def => def.name === 'database' || def.name === 'table' || def.name === 'topic');
      if (!needsMeta) {
        resourceMetaRequestRef.current++;
        setServiceResourceMeta(null);
        return;
      }
      const requestId = ++resourceMetaRequestRef.current;
      const emptyMeta: ServiceResourceMeta = {
        status: 'loading',
        datasourceNames: [],
        databases: [],
        tablesByDatabase: {},
        kafkaTopics: [],
        source: 'live'
      };
      setServiceResourceMeta(emptyMeta);
      const serviceType = (services.find(item => item.name === targetService)?.type || '').toLowerCase();
      const hbaseService = serviceType === 'hbase' || defs.some(def => def.name === 'column-family');
      const kafkaService = !hbaseService && (serviceType === 'kafka' || defs.some(def => def.name === 'topic'));
      try {
        let mapping = mappingCacheRef.current;
        if (!mapping) {
          try {
            mapping = (await rangerService.getMappings()).data || null;
            mappingCacheRef.current = mapping;
          } catch (e) {
            // 映射接口失败不直接判死：下面还会按服务类型做兜底匹配。
            console.warn('Ranger 服务映射读取失败', e);
          }
        }
        let datasources = datasourceCacheRef.current;
        if (!datasources) {
          const res = await datasourceService.listAll();
          if (res.code !== 200) throw new Error(res.message || '数据源列表接口返回失败');
          datasources = res.data || [];
          datasourceCacheRef.current = datasources;
        }

        const mappedNames = (mapping?.datasources || [])
          .filter(item => item.serviceName === targetService)
          .map(item => item.datasourceName);
        const typeMapping = mapping?.datasourceTypes || {};
        const byMapping = datasources.filter(ds => mappedNames.includes(ds.datasourceName));
        const matched =
          byMapping.length > 0
            ? byMapping
            : datasources.filter(ds => {
                if (ds.datasourceType && typeMapping[ds.datasourceType] === targetService) return true;
                return !!serviceType && ds.datasourceType === serviceType;
              });
        // 平台里可能存在同名数据源的历史重复记录，按名称去重，避免重复拉取同一份资源。
        const candidates = matched.filter(
          (ds, index, list) => list.findIndex(item => item.datasourceName === ds.datasourceName) === index
        );

        if (candidates.length === 0) {
          if (requestId !== resourceMetaRequestRef.current) return;
          setServiceResourceMeta({
            ...emptyMeta,
            status: 'unmapped',
            error: `未找到 Ranger 服务 ${targetService} 关联的可用平台数据源（可能未启用或未登记）`
          });
          return;
        }

        if (kafkaService) {
          const topics = new Map<string, KafkaTopicInfo>();
          const failures: string[] = [];
          let firstError = '';
          for (const ds of candidates) {
            try {
              const res = await datasourceService.listKafkaTopics(ds.id);
              (res.data || []).forEach(topic => topics.set(topic.name, topic));
            } catch (e) {
              const message = e instanceof Error ? e.message : 'Kafka 元数据读取失败';
              if (!firstError) firstError = message;
              failures.push(`${ds.datasourceName}: ${message}`);
            }
          }
          if (requestId !== resourceMetaRequestRef.current) return;
          if (failures.length === candidates.length) {
            const synced = await collectSyncedResources(candidates);
            if (requestId !== resourceMetaRequestRef.current) return;
            const parsed = parseResourceMetaError(firstError);
            const syncedTopics = Array.from(new Set(Object.values(synced).flat())).sort((a, b) => a.localeCompare(b));
            setServiceResourceMeta({
              status: 'error',
              datasourceNames: candidates.map(ds => ds.datasourceName),
              databases: ['kafka'],
              tablesByDatabase: { kafka: syncedTopics },
              kafkaTopics: [],
              source: 'synced',
              error: parsed.detail,
              errorCode: parsed.code,
              errorTitle: parsed.title,
              errorHint: parsed.hint
            });
            return;
          }
          setServiceResourceMeta({
            status: 'ready',
            datasourceNames: candidates.map(ds => ds.datasourceName),
            databases: ['kafka'],
            tablesByDatabase: { kafka: Array.from(topics.keys()).sort((a, b) => a.localeCompare(b)) },
            kafkaTopics: Array.from(topics.values()).sort((a, b) => a.name.localeCompare(b.name)),
            source: 'live',
            warning: failures.length > 0 ? `部分数据源读取失败：${failures.join('；')}` : undefined
          });
          return;
        }

        if (hbaseService) {
          const namespaces = new Set<string>();
          const tablesByDatabase: Record<string, string[]> = {};
          const failures: string[] = [];
          let firstError = '';
          let successfulDatasources = 0;
          for (const ds of candidates) {
            try {
              const res = await datasourceService.listLiveDatabases(ds.id);
              successfulDatasources++;
              const list = (res.data || []).filter(Boolean);
              if (list.length === 0) namespaces.add('default');
              list.forEach(ns => namespaces.add(ns));
              await Promise.all(
                list.map(async ns => {
                  try {
                    const tableRes = await datasourceService.listLiveTables(ds.id, ns);
                    (tableRes.data || []).forEach(table => {
                      if (!table.tableName) return;
                      const set = new Set(tablesByDatabase[ns] || []);
                      set.add(table.tableName);
                      tablesByDatabase[ns] = Array.from(set).sort((a, b) => a.localeCompare(b));
                    });
                  } catch (e) {
                    const message = e instanceof Error ? e.message : '表元数据读取失败';
                    if (!firstError) firstError = message;
                    failures.push(`${ds.datasourceName}/${ns}: ${message}`);
                  }
                })
              );
            } catch (e) {
              const message = e instanceof Error ? e.message : 'HBase 元数据读取失败';
              if (!firstError) firstError = message;
              failures.push(`${ds.datasourceName}: ${message}`);
            }
          }
          if (requestId !== resourceMetaRequestRef.current) return;
          // 实时成功时也合并已同步表，避免历史已同步表在下拉里消失；
          // 实时失败时这些数据就是兜底来源（界面会标注非实时）。
          const synced = await collectSyncedResources(candidates);
          if (requestId !== resourceMetaRequestRef.current) return;
          const merged: Record<string, string[]> = { ...tablesByDatabase };
          Object.entries(synced).forEach(([database, tables]) => {
            const set = new Set(merged[database] || []);
            tables.forEach(table => set.add(table));
            merged[database] = Array.from(set).sort((a, b) => a.localeCompare(b));
          });
          const mergedNamespaces = Array.from(new Set([...namespaces, ...Object.keys(merged)]))
            .filter(ns => ns !== '*' && !!ns)
            .sort((a, b) => a.localeCompare(b));
          if (successfulDatasources === 0) {
            const parsed = parseResourceMetaError(firstError || 'HBase 元数据读取失败');
            setServiceResourceMeta({
              status: 'error',
              datasourceNames: candidates.map(ds => ds.datasourceName),
              databases: mergedNamespaces,
              tablesByDatabase: merged,
              kafkaTopics: [],
              source: 'synced',
              error: parsed.detail,
              errorCode: parsed.code,
              errorTitle: parsed.title,
              errorHint: parsed.hint
            });
            return;
          }
          setServiceResourceMeta({
            status: 'ready',
            datasourceNames: candidates.map(ds => ds.datasourceName),
            databases: mergedNamespaces,
            tablesByDatabase: merged,
            kafkaTopics: [],
            source: 'live',
            warning: failures.length > 0 ? `部分 namespace 读取失败：${failures.join('；')}` : undefined
          });
          return;
        }

        const results = await Promise.all(
          candidates.map(async ds => {
            try {
              const res = await datasourceService.listTables(ds.id, 1, 10000);
              if (res.code !== 200) throw new Error(res.message || '元数据接口返回失败');
              return { ds, records: res.data?.records || [], error: undefined as string | undefined };
            } catch (e) {
              return {
                ds,
                records: [],
                error: e instanceof Error ? e.message : '元数据读取失败'
              };
            }
          })
        );
        if (requestId !== resourceMetaRequestRef.current) return;

        const databases = new Set<string>();
        const tablesByDatabase: Record<string, string[]> = {};
        results.forEach(result => {
          (result.ds.databaseName || []).forEach(db => {
            if (db) databases.add(db);
          });
          result.records.forEach(record => {
            const database = (record.databaseName || '').trim();
            if (!database) return;
            databases.add(database);
            const tables = new Set(tablesByDatabase[database] || []);
            if (record.tableName) tables.add(record.tableName);
            tablesByDatabase[database] = Array.from(tables).sort((a, b) => a.localeCompare(b));
          });
        });

        const failed = results.filter(result => result.error);
        if (failed.length === results.length) {
          const parsed = parseResourceMetaError(failed.map(result => result.error).join('；'));
          setServiceResourceMeta({
            status: 'error',
            datasourceNames: candidates.map(ds => ds.datasourceName),
            databases: [],
            tablesByDatabase: {},
            kafkaTopics: [],
            source: 'live',
            error: parsed.detail,
            errorCode: parsed.code,
            errorTitle: parsed.title,
            errorHint: parsed.hint
          });
          return;
        }

        setServiceResourceMeta({
          status: 'ready',
          datasourceNames: candidates.map(ds => ds.datasourceName),
          databases: Array.from(databases).sort((a, b) => a.localeCompare(b)),
          tablesByDatabase,
          kafkaTopics: [],
          source: 'live',
          warning:
            failed.length > 0
              ? `部分数据源元数据读取失败：${failed
                  .map(result => `${result.ds.datasourceName}: ${result.error}`)
                  .join('；')}`
              : undefined
        });
      } catch (e) {
        if (requestId !== resourceMetaRequestRef.current) return;
        const parsed = parseResourceMetaError(e instanceof Error ? e.message : '元数据读取失败');
        setServiceResourceMeta({
          ...emptyMeta,
          status: 'error',
          error: parsed.detail,
          errorCode: parsed.code,
          errorTitle: parsed.title,
          errorHint: parsed.hint
        });
      }
    },
    [services, collectSyncedResources]
  );

  /** 重置表字段元数据（新建/编辑/切换服务时）。 */
  const resetColumnMeta = useCallback(() => {
    setColumnMeta({});
    columnMetaRef.current = {};
    setColumnSearch({});
  }, []);

  /** 重置 HBase 列族元数据。 */
  const resetFamilyMeta = useCallback(() => {
    setFamilyMeta({});
    familyMetaRef.current = {};
  }, []);

  /** 作废当前服务的资源元数据（关闭弹窗 / 切换服务时，旧响应不得覆盖新状态）。 */
  const resetServiceResource = useCallback(() => {
    resourceMetaRequestRef.current++;
    setServiceResourceMeta(null);
  }, []);

  const setColumnSearchFor = useCallback((table: string, value: string) => {
    setColumnSearch(prev => ({ ...prev, [table]: value }));
  }, []);

  return {
    resourceDefs,
    accessTypes,
    resourceValues,
    defsLoading,
    setDefsLoading,
    serviceResourceMeta,
    columnMeta,
    columnSearch,
    familyMeta,
    loadResourceDefs,
    loadServiceResourceMeta,
    loadColumnsFor,
    loadFamiliesFor,
    resetColumnMeta,
    resetFamilyMeta,
    resetServiceResource,
    setColumnSearchFor
  };
}

export type RangerResourceMetaApi = ReturnType<typeof useRangerResourceMeta>;
