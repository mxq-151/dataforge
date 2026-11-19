import { useCallback, useState } from 'react';
import type { RangerPolicyView, RangerServiceView } from '../../../../api/ranger';
import { describeRangerError, extractPolicyId } from '../../../../api/ranger';
import { rangerService } from '../../../../services/ranger-service';
import { buildPolicyPayload } from './payload';
import { useRangerServiceFlags } from './useRangerServiceFlags';
import {
  DEFAULT_SERVICE,
  emptyForm,
  emptyItem,
  emptyRoleItem,
  splitHbaseTable,
  splitPolicyItems,
  splitValues,
  type CustomResourceName,
  type PolicyForm,
  type PolicyItemForm,
  type RoleItemForm,
  type TableFieldForm,
  type ToastApi
} from './types';
import type { RangerResourceMetaApi } from './useRangerResourceMeta';

interface ConfirmOptions {
  title: string;
  message: string;
  onConfirm: () => void | Promise<void>;
}

interface UseRangerPolicyFormOptions {
  services: RangerServiceView[];
  meta: RangerResourceMetaApi;
  unavailable: boolean;
  unavailableTitle: string;
  toast: ToastApi;
  confirm: (options: ConfirmOptions) => void;
  /** 提交成功后刷新列表与健康状态。 */
  onSaved: () => Promise<void> | void;
}

/**
 * 策略弹窗的表单状态与提交：
 * 新建/编辑回填、服务切换、资源值与授权项编辑、409 转 PUT。
 */
export function useRangerPolicyForm({
  services,
  meta,
  unavailable,
  unavailableTitle,
  toast,
  confirm,
  onSaved
}: UseRangerPolicyFormOptions) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<PolicyForm>(emptyForm(DEFAULT_SERVICE));
  const [submitLoading, setSubmitLoading] = useState(false);
  /** 元数据未收录时的手工兜底输入（库 / 表 / topic / 列族）。 */
  const [customResourceInput, setCustomResourceInput] = useState<Record<string, string>>({});
  /** HBase 当前选中的 namespace（仅界面状态，提交时拼进 table 资源）。 */
  const [hbaseNamespace, setHbaseNamespace] = useState('');

  const flags = useRangerServiceFlags(services, form.serviceName, meta.resourceDefs);

  const patchForm = useCallback((patch: Partial<PolicyForm>) => {
    setForm(prev => ({ ...prev, ...patch }));
  }, []);

  const openCreate = async (defaultServiceName: string) => {
    if (unavailable) {
      toast.error(`${unavailableTitle}，暂不能新建策略`);
      return;
    }
    const base = emptyForm(defaultServiceName);
    const resourceMeta = await meta.loadResourceDefs(defaultServiceName);
    const resources: Record<string, string> = {};
    (resourceMeta?.defs || []).forEach(def => {
      resources[def.name] = def.name === 'column' ? '*' : '';
    });
    meta.resetColumnMeta();
    meta.resetFamilyMeta();
    setCustomResourceInput({});
    setHbaseNamespace('');
    setForm({ ...base, resources });
    setDialogOpen(true);
  };

  const openEdit = async (row: RangerPolicyView) => {
    if (unavailable) {
      toast.error(`${unavailableTitle}，暂不能编辑策略`);
      return;
    }
    meta.setDefsLoading(true);
    try {
      const [detailRes, resourceMeta] = await Promise.all([
        rangerService.getPolicy(row.id),
        meta.loadResourceDefs(row.serviceName)
      ]);
      const detail = detailRes.data || row;
      const resources: Record<string, string> = {};
      (resourceMeta?.defs || []).forEach(def => {
        resources[def.name] = (detail.resources?.[def.name] || []).join(', ');
      });
      Object.entries(detail.resources || {}).forEach(([key, values]) => {
        if (resources[key] === undefined) resources[key] = (values || []).join(', ');
      });
      // HBase 的 Ranger table 资源是 "namespace:table"：界面拆成 namespace + 裸表名，
      // 其它 namespace 的历史值保持全名，提交时原样保留，避免丢失已授权表。
      const hbasePolicy = (resourceMeta?.defs || []).some(def => def.name === 'column-family');
      let namespace = '';
      if (hbasePolicy) {
        const parsedTables = (detail.resources?.table || []).filter(Boolean).map(splitHbaseTable);
        namespace = parsedTables.find(item => !!item.namespace)?.namespace || '';
        if (parsedTables.length > 0) {
          resources.table = parsedTables
            .map(item => (item.namespace && item.namespace !== namespace ? `${item.namespace}:${item.table}` : item.table))
            .join(', ');
        }
      }
      const allow = splitPolicyItems(detail.allowItems || []);
      const deny = splitPolicyItems(detail.denyItems || []);
      // 回填字段授权：column 缺失=表级；含 * =全部字段；否则为指定字段。
      const detailColumns = detail.resources?.column;
      const tableFields: Record<string, TableFieldForm> = {};
      (detail.resources?.table || []).forEach(table => {
        tableFields[table] = !detailColumns
          ? { mode: 'none', columns: [] }
          : detailColumns.includes('*')
            ? { mode: 'all', columns: [] }
            : { mode: 'specific', columns: [...detailColumns] };
      });
      meta.resetColumnMeta();
      meta.resetFamilyMeta();
      setCustomResourceInput({});
      setHbaseNamespace(namespace);
      setForm({
        id: detail.id,
        serviceName: detail.serviceName,
        name: detail.name,
        description: detail.description || '',
        isEnabled: detail.isEnabled !== false,
        resources,
        tableFields,
        allowItems: allow.explicit,
        denyItems: deny.explicit,
        allowRoleItems: allow.roles,
        denyRoleItems: deny.roles
      });
      setDialogOpen(true);
    } catch (e) {
      toast.error(describeRangerError(e, { path: `GET /api/ranger/policies/${row.id}` }));
    } finally {
      meta.setDefsLoading(false);
    }
  };

  const closeDialog = useCallback(() => setDialogOpen(false), []);

  const submit = async () => {
    const payload = buildPolicyPayload({
      form,
      resourceDefs: meta.resourceDefs,
      isTableColumnService: flags.isTableColumnService,
      isHbaseService: flags.isHbaseService,
      hbaseNamespace
    });
    if (typeof payload === 'string') {
      toast.warning(payload);
      return;
    }
    setSubmitLoading(true);
    try {
      if (form.id) {
        await rangerService.updatePolicy(form.id, payload);
        toast.info('策略已更新');
      } else {
        try {
          await rangerService.createPolicy(payload);
          toast.info('策略已创建');
        } catch (e) {
          // 同一「服务 + 资源组合」只允许一个策略：409 时按返回 id 转 PUT。
          const existingId = extractPolicyId(e instanceof Error ? e.message : String(e));
          if (existingId === null) throw e;
          await rangerService.updatePolicy(existingId, payload);
          toast.info(`该资源已有策略（id=${existingId}），已自动切换为更新保存`);
        }
      }
      setDialogOpen(false);
      await onSaved();
    } catch (e) {
      toast.error(
        describeRangerError(e, {
          path: form.id ? `PUT /api/ranger/policies/${form.id}` : 'POST /api/ranger/policies'
        })
      );
    } finally {
      setSubmitLoading(false);
    }
  };

  /** 切换服务：整体重建资源定义与选项，旧服务的库表/字段/自定义值一律不保留。 */
  const changeService = async (next: string) => {
    meta.resetServiceResource();
    meta.resetColumnMeta();
    meta.resetFamilyMeta();
    setCustomResourceInput({});
    setHbaseNamespace('');
    setForm(prev => ({ ...prev, serviceName: next, resources: {}, tableFields: {} }));
    const resourceMeta = await meta.loadResourceDefs(next);
    const resources: Record<string, string> = {};
    (resourceMeta?.defs || []).forEach(def => {
      resources[def.name] = def.name === 'column' ? '*' : '';
    });
    setForm(prev => ({ ...prev, resources, tableFields: {} }));
  };

  const updateItem = (kind: 'allowItems' | 'denyItems', index: number, patch: Partial<PolicyItemForm>) => {
    setForm(prev => {
      const items = [...prev[kind]];
      items[index] = { ...items[index], ...patch };
      return { ...prev, [kind]: items };
    });
  };

  const addItem = (kind: 'allowItems' | 'denyItems') => {
    setForm(prev => ({ ...prev, [kind]: [...prev[kind], emptyItem()] }));
  };

  const removeItem = (kind: 'allowItems' | 'denyItems', index: number) => {
    setForm(prev => ({ ...prev, [kind]: prev[kind].filter((_, i) => i !== index) }));
  };

  const updateRoleItem = (
    kind: 'allowRoleItems' | 'denyRoleItems',
    index: number,
    patch: Partial<RoleItemForm>
  ) => {
    setForm(prev => {
      const items = [...prev[kind]];
      items[index] = { ...items[index], ...patch };
      return { ...prev, [kind]: items };
    });
  };

  const addRoleItem = (kind: 'allowRoleItems' | 'denyRoleItems') => {
    setForm(prev => ({ ...prev, [kind]: [...prev[kind], emptyRoleItem()] }));
  };

  const removeRoleItem = (kind: 'allowRoleItems' | 'denyRoleItems', index: number) => {
    setForm(prev => ({ ...prev, [kind]: prev[kind].filter((_, i) => i !== index) }));
  };

  /** 更新某张表的字段授权方式，供「按表分组」编辑器复用。 */
  const updateTableField = (table: string, patch: Partial<TableFieldForm>) => {
    setForm(prev => {
      const current = prev.tableFields[table] || { mode: 'all', columns: [] };
      return { ...prev, tableFields: { ...prev.tableFields, [table]: { ...current, ...patch } } };
    });
  };

  /** 切换 HBase namespace：清空属于旧 namespace 的裸表名，保留带 namespace 的历史值。 */
  const changeHbaseNamespace = (namespace: string) => {
    setHbaseNamespace(namespace);
    meta.resetFamilyMeta();
    setForm(prev => ({
      ...prev,
      resources: {
        ...prev.resources,
        table: splitValues(prev.resources.table || '')
          .filter(value => value === '*' || value.includes(':'))
          .join(', ')
      },
      tableFields: {}
    }));
  };

  /** 库名变化：表名按库重新加载，已选表与字段分组一并清空。 */
  const changeDatabase = (value: string) => {
    setForm(prev => ({
      ...prev,
      resources: { ...prev.resources, database: value, table: '' },
      tableFields: {}
    }));
  };

  /** 级联表：移除不再选中表的字段配置，避免残留旧设置。 */
  const changeCascadeTables = (values: string[]) => {
    setForm(prev => {
      const tableFields = { ...prev.tableFields };
      Object.keys(tableFields).forEach(table => {
        if (!values.includes(table)) delete tableFields[table];
      });
      return { ...prev, resources: { ...prev.resources, table: values.join(', ') }, tableFields };
    });
  };

  /** HBase 表：换表即清空字段分组（列族面板按新表重建）。 */
  const changeHbaseTables = (values: string[]) => {
    setForm(prev => ({ ...prev, resources: { ...prev.resources, table: values.join(', ') }, tableFields: {} }));
  };

  const changeResourceValue = (name: string, value: string) => {
    setForm(prev => ({ ...prev, resources: { ...prev.resources, [name]: value } }));
  };

  const updateCustomResourceInput = (name: string, value: string) => {
    setCustomResourceInput(prev => ({ ...prev, [name]: value }));
  };

  /**
   * 元数据未收录但真实存在的资源允许手工添加。
   * 必须经过二次确认，并在界面标注为「自定义值」，避免把拼写错误当成合法资源提交。
   */
  const applyCustomResourceValue = (name: CustomResourceName) => {
    const labels: Record<CustomResourceName, { noun: string; value: string }> = {
      database: { noun: '库', value: '库名' },
      table: { noun: '表', value: '表名' },
      topic: { noun: 'topic', value: 'topic 名' },
      'column-family': { noun: '列族', value: '列族名' }
    };
    const label = labels[name];
    const raw = (customResourceInput[name] || '').trim();
    if (!raw) {
      toast.warning(`请输入自定义${label.value}`);
      return;
    }
    const values = splitValues(raw);
    if (values.length === 0) {
      toast.warning('自定义值不能为空');
      return;
    }
    if (name !== 'database' && values.length > 1) {
      toast.warning(`自定义${label.noun}一次只能添加一个；多个${label.noun}请逐个添加`);
      return;
    }
    if (name === 'table' && flags.isHbaseService && !hbaseNamespace) {
      toast.warning('请先选择 HBase namespace，再手工添加表');
      return;
    }
    const current = splitValues(form.resources[name] || '');
    const fresh = values.filter(value => !current.includes(value));
    if (fresh.length === 0) {
      toast.info('该值已经在当前资源中');
      return;
    }
    const subject =
      name === 'table' && flags.isHbaseService
        ? `元数据中没有表「${values[0]}」（当前 namespace：${hbaseNamespace || '未选择'}）。确认该表真实存在后，将以自定义值提交。`
        : name === 'column-family'
          ? `当前表的列族元数据中没有「${values[0]}」。确认该列族真实存在后，将以自定义值提交。`
          : name === 'topic'
            ? `元数据中没有 topic「${values[0]}」。确认该 topic 真实存在后，将以自定义值提交。`
            : `元数据中没有：${values.join('、')}。确认这些库真实存在后，将以自定义值提交；会覆盖当前库名，且表名无法再按库限定。`;
    confirm({
      title: `添加自定义${label.noun}`,
      message: subject,
      onConfirm: () => {
        if (name === 'database') {
          setForm(prev => ({
            ...prev,
            resources: { ...prev.resources, database: values.join(', '), table: '' },
            tableFields: {}
          }));
        } else {
          setForm(prev => ({
            ...prev,
            resources: {
              ...prev.resources,
              [name]: [...splitValues(prev.resources[name] || ''), values[0]].join(', ')
            }
          }));
        }
        setCustomResourceInput(prev => ({ ...prev, [name]: '' }));
      }
    });
  };

  return {
    dialogOpen,
    form,
    submitLoading,
    customResourceInput,
    hbaseNamespace,
    flags,
    patchForm,
    openCreate,
    openEdit,
    closeDialog,
    submit,
    changeService,
    updateItem,
    addItem,
    removeItem,
    updateRoleItem,
    addRoleItem,
    removeRoleItem,
    updateTableField,
    changeHbaseNamespace,
    changeDatabase,
    changeCascadeTables,
    changeHbaseTables,
    changeResourceValue,
    updateCustomResourceInput,
    applyCustomResourceValue
  };
}

export type RangerPolicyFormApi = ReturnType<typeof useRangerPolicyForm>;
