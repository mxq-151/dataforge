import type { RangerPolicyItem } from '../../../../api/ranger';
import type { KafkaTopicInfo, TableDetailColumn } from '../../../../api/datasource';

export const PAGE_SIZE = 20;
export const DEFAULT_SERVICE = 'dataforge_hive';

/** 全局提示的最小接口，避免 hook 依赖 Toast 组件的具体实现。 */
export interface ToastApi {
  error(message: string): void;
  warning(message: string): void;
  info(message: string): void;
}

export interface PolicyItemForm {
  users: string;
  groups: string;
  accesses: string[];
  delegateAdmin: boolean;
}

/** 以「代理用户 + 角色」为入口的授权项，提交时由后端解析为该代理用户的 Ranger 角色。 */
export interface RoleItemForm {
  roleMappingIds: number[];
  accesses: string[];
  delegateAdmin: boolean;
}

/** 单张表的字段授权方式：全部字段 / 指定字段 / 表级（不指定字段）。 */
export type TableFieldMode = 'all' | 'specific' | 'none';

export interface TableFieldForm {
  mode: TableFieldMode;
  columns: string[];
}

/** 元数据接口返回的字段列表状态；不可用时保留错误原因，供界面如实提示。 */
export interface ColumnMeta {
  status: 'loading' | 'ready' | 'error';
  columns: string[];
  error?: string;
}

/** HBase 表级列族元数据（ROWKEY + COLUMNFAMILY），取不到时保留原因，不编造。 */
export interface HbaseFamilyMeta {
  status: 'loading' | 'ready' | 'error';
  rows: TableDetailColumn[];
  error?: string;
}

/**
 * 某 Ranger 服务可选的资源元数据。
 *
 * - loading：正在解析「服务 → 平台数据源」并读取资源
 * - ready：已拿到实时元数据（列表可能为空，界面会提示「可手工兜底」）
 * - error：实时元数据接口失败，必须按错误类型显式提示并允许重试
 * - unmapped：该服务没有关联平台数据源，无法列出资源（不是接口故障）
 */
export interface ServiceResourceMeta {
  status: 'loading' | 'ready' | 'error' | 'unmapped';
  datasourceNames: string[];
  /** HBase 为 namespace 列表；其它服务为库列表。 */
  databases: string[];
  tablesByDatabase: Record<string, string[]>;
  /** Kafka 实时 topic；失败回退时为已同步 topic（无分区信息）。 */
  kafkaTopics: KafkaTopicInfo[];
  /** 数据来源：live=实时元数据，synced=平台已同步元数据或 Ranger 已同步资源。 */
  source: 'live' | 'synced';
  error?: string;
  /** 后端类型化错误码，如 KAFKA_UNREACHABLE / HBASE_NOT_READY。 */
  errorCode?: string;
  errorTitle?: string;
  errorHint?: string;
  warning?: string;
}

export interface PolicyForm {
  id?: number;
  serviceName: string;
  name: string;
  description: string;
  isEnabled: boolean;
  resources: Record<string, string>;
  /** 表名 → 该表的字段授权方式（仅 hive 这类「表 + 列」服务使用）。 */
  tableFields: Record<string, TableFieldForm>;
  allowItems: PolicyItemForm[];
  denyItems: PolicyItemForm[];
  allowRoleItems: RoleItemForm[];
  denyRoleItems: RoleItemForm[];
}

/** 元数据未收录时可以手工兜底的资源维度。 */
export type CustomResourceName = 'database' | 'table' | 'topic' | 'column-family';

export const emptyItem = (): PolicyItemForm => ({ users: '', groups: '', accesses: [], delegateAdmin: false });

export const emptyRoleItem = (): RoleItemForm => ({ roleMappingIds: [], accesses: [], delegateAdmin: false });

export const emptyForm = (serviceName: string): PolicyForm => ({
  serviceName,
  name: '',
  description: '',
  isEnabled: true,
  resources: {},
  tableFields: {},
  allowItems: [emptyItem()],
  denyItems: [],
  allowRoleItems: [],
  denyRoleItems: []
});

export function tableFieldKey(databaseName: string, tableName: string): string {
  return `${databaseName}::${tableName}`;
}

export function fieldSignature(field: TableFieldForm): string {
  return field.mode === 'specific' ? `specific:${[...field.columns].sort().join(',')}` : field.mode;
}

export function splitValues(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(',')
        .map(v => v.trim())
        .filter(Boolean)
    )
  );
}

/** HBase 的 Ranger table 资源按 "namespace:table" 存储。 */
export function splitHbaseTable(value: string): { namespace: string; table: string } {
  const index = value.indexOf(':');
  if (index <= 0) return { namespace: '', table: value };
  return { namespace: value.slice(0, index), table: value.slice(index + 1) };
}

/**
 * 编辑回填时把策略项拆成「显式用户/手工角色标识」与「代理用户角色」两部分：
 * 后者用 roleMappingIds 表示，避免把角色标识当手工主体重新写回。
 */
export function splitPolicyItems(items: RangerPolicyItem[]): { explicit: PolicyItemForm[]; roles: RoleItemForm[] } {
  const explicit: PolicyItemForm[] = [];
  const roles: RoleItemForm[] = [];
  (items || []).forEach(item => {
    const roleRefs = item.roles || [];
    const mappedRoles = new Set(roleRefs.map(ref => ref.rangerRole));
    const rawRoles = (item.groups || []).filter(group => !mappedRoles.has(group));
    const hasExplicitPrincipal = (item.users || []).length > 0 || rawRoles.length > 0;
    if (hasExplicitPrincipal) {
      explicit.push({
        users: (item.users || []).join(', '),
        groups: rawRoles.join(', '),
        accesses: item.accesses || [],
        delegateAdmin: !!item.delegateAdmin
      });
    }
    if (roleRefs.length > 0) {
      roles.push({
        roleMappingIds: Array.from(new Set(roleRefs.map(ref => ref.mappingId))),
        accesses: item.accesses || [],
        delegateAdmin: !!item.delegateAdmin
      });
    }
  });
  return { explicit, roles };
}
