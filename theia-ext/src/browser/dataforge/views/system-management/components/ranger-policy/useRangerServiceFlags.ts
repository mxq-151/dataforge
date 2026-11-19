import { useMemo } from 'react';
import type { RangerResourceDef, RangerServiceView } from '../../../../api/ranger';

/** 由「Ranger 服务类型 + 资源维度」推导出的编辑器形态标志。 */
export interface RangerServiceFlags {
  activeServiceType: string;
  /** HBase：Ranger 无独立 namespace 资源，用界面上的 namespace + table 级联。 */
  isHbaseService: boolean;
  /** Kafka：topic 资源改为实时元数据多选。 */
  isKafkaService: boolean;
  /** hive 类服务同时有 table 与 column 维度时，字段编辑器按表分组。 */
  isTableColumnService: boolean;
  supportsDatabaseDim: boolean;
  cascadeEnabled: boolean;
}

export function useRangerServiceFlags(
  services: RangerServiceView[],
  serviceName: string,
  resourceDefs: RangerResourceDef[]
): RangerServiceFlags {
  const activeServiceType = useMemo(
    () => (services.find(item => item.name === serviceName)?.type || '').toLowerCase(),
    [services, serviceName]
  );
  const isHbaseService = useMemo(
    () => activeServiceType === 'hbase' || resourceDefs.some(def => def.name === 'column-family'),
    [activeServiceType, resourceDefs]
  );
  const isKafkaService = useMemo(
    () => activeServiceType === 'kafka' || (!isHbaseService && resourceDefs.some(def => def.name === 'topic')),
    [activeServiceType, isHbaseService, resourceDefs]
  );
  /**
   * HBase 也有 table/column 维度，但字段语义是列族，走独立的列族面板。
   */
  const isTableColumnService = useMemo(
    () =>
      !isHbaseService &&
      resourceDefs.some(def => def.name === 'table') &&
      resourceDefs.some(def => def.name === 'column'),
    [isHbaseService, resourceDefs]
  );
  /** 有 table 维度且能解析到平台数据源时，表名用元数据下拉；库维度存在时再叠加级联。 */
  const supportsDatabaseDim = useMemo(() => resourceDefs.some(def => def.name === 'database'), [resourceDefs]);
  const cascadeEnabled = useMemo(() => resourceDefs.some(def => def.name === 'table'), [resourceDefs]);

  return {
    activeServiceType,
    isHbaseService,
    isKafkaService,
    isTableColumnService,
    supportsDatabaseDim,
    cascadeEnabled
  };
}
