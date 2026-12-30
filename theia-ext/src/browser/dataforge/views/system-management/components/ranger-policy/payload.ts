import type {
  RangerPolicyItem,
  RangerPolicyRequest,
  RangerResourceDef,
  RangerRolePolicyItem
} from '../../../../api/ranger';
import type { PolicyForm, PolicyItemForm, RoleItemForm, TableFieldMode } from './types';
import { fieldSignature, splitValues } from './types';

interface BuildPolicyPayloadParams {
  form: PolicyForm;
  resourceDefs: RangerResourceDef[];
  isTableColumnService: boolean;
  isHbaseService: boolean;
  hbaseNamespace: string;
}

/** 表单 → Ranger 策略请求体；校验失败时返回面向用户的提示文案。 */
export function buildPolicyPayload({
  form,
  resourceDefs,
  isTableColumnService,
  isHbaseService,
  hbaseNamespace
}: BuildPolicyPayloadParams): RangerPolicyRequest | string {
  if (!form.serviceName) return '请选择 Ranger 服务';
  if (!form.name.trim()) return '请填写策略名称';
  const resources: Record<string, string[]> = {};
  for (const def of resourceDefs) {
    // hive 类服务的字段维度由「按表分组」编辑器生成，这里跳过原始列输入。
    if (isTableColumnService && def.name === 'column') continue;
    const raw = form.resources[def.name] || '';
    let values = splitValues(raw);
    if (values.length === 0 && def.name === 'column' && def.mandatory !== false) {
      values = ['*'];
    }
    // HBase：Ranger 的 table 资源是 namespace:table，界面里选的是裸表名。
    if (isHbaseService && def.name === 'table') {
      const bare = values.filter(value => value !== '*' && !value.includes(':'));
      if (bare.length > 0 && !hbaseNamespace) {
        return 'HBase 表需要指定 namespace：请先在「namespace」中选择后再提交';
      }
      values = values.map(value => (value === '*' || value.includes(':') ? value : `${hbaseNamespace}:${value}`));
    }
    if (values.length > 0) resources[def.name] = values;
  }
  Object.entries(form.resources).forEach(([key, raw]) => {
    if (isTableColumnService && key === 'column') return;
    if (resources[key] === undefined) {
      const values = splitValues(raw);
      if (values.length > 0) resources[key] = values;
    }
  });
  if (isTableColumnService) {
    const tables = splitValues(form.resources.table || '');
    if (tables.length > 0) {
      const fields = tables.map(table => form.tableFields[table] || { mode: 'all' as TableFieldMode, columns: [] });
      if (fields.some(field => fieldSignature(field) !== fieldSignature(fields[0]))) {
        return '同一策略的字段维度会对所有表生效：多个表需使用相同的字段设置，或拆分为多个策略';
      }
      const field = fields[0];
      if (field.mode === 'specific') {
        if (field.columns.length === 0) {
          return `请为表 ${tables[0]} 选择字段，或改为「全部字段」/「表级授权」`;
        }
        resources.column = [...field.columns];
      } else if (field.mode === 'all') {
        resources.column = ['*'];
      } else {
        delete resources.column;
      }
    } else {
      const rawColumns = splitValues(form.resources.column || '');
      if (rawColumns.length > 0) resources.column = rawColumns;
    }
  }
  if (Object.keys(resources).length === 0) return '请至少填写一个资源维度';

  const toItems = (items: PolicyItemForm[]): RangerPolicyItem[] =>
    items.map(item => ({
      users: splitValues(item.users),
      groups: splitValues(item.groups),
      accesses: item.accesses,
      delegateAdmin: item.delegateAdmin
    }));

  const toRoleItems = (items: RoleItemForm[]): RangerRolePolicyItem[] =>
    items
      .filter(item => item.roleMappingIds.length > 0)
      .map(item => ({
        roleMappingIds: item.roleMappingIds,
        accesses: item.accesses,
        delegateAdmin: item.delegateAdmin
      }));

  // 显式项与角色项各自独立，未传即清空；空的显式行直接丢弃，避免后端 400。
  const allowItems = toItems(form.allowItems).filter(
    item => item.users.length > 0 || item.groups.length > 0 || item.accesses.length > 0
  );
  const denyItems = toItems(form.denyItems).filter(
    item => item.users.length > 0 || item.groups.length > 0 || item.accesses.length > 0
  );
  const allowRoleItems = toRoleItems(form.allowRoleItems);
  const denyRoleItems = toRoleItems(form.denyRoleItems);

  if (allowItems.length === 0 && allowRoleItems.length === 0) {
    return '请至少添加一个允许授权项（显式用户/角色或代理用户角色）';
  }
  for (const item of allowItems) {
    if (item.users.length === 0 && item.groups.length === 0) return '显式授权项必须填写用户或角色';
  }
  for (const item of [...allowItems, ...denyItems]) {
    if (item.accesses.length === 0) return '授权项必须选择操作';
  }
  for (const item of [...allowRoleItems, ...denyRoleItems]) {
    if (item.accesses.length === 0) return '角色授权项必须选择操作';
  }

  return {
    serviceName: form.serviceName,
    name: form.name.trim(),
    description: form.description,
    isEnabled: form.isEnabled,
    policyType: 0,
    resources,
    allowItems,
    denyItems,
    allowRoleItems,
    denyRoleItems
  };
}
