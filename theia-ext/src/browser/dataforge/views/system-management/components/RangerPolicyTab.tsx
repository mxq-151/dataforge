import React, { useEffect } from 'react';
import type { RangerPolicyView } from '../../../api/ranger';
import { describeRangerError } from '../../../api/ranger';
import { rangerService } from '../../../services/ranger-service';
import { useToast } from '../../../components/Toast';
import { useConfirmDialog } from './PermissionShared';
import RangerPolicyHeader from './ranger-policy/RangerPolicyHeader';
import RangerPolicyList from './ranger-policy/RangerPolicyList';
import RangerPolicyDialog from './ranger-policy/RangerPolicyDialog';
import type { ResourceSectionActions } from './ranger-policy/RangerPolicyResourceSection';
import { splitValues } from './ranger-policy/types';
import { useRangerPolicyList } from './ranger-policy/useRangerPolicyList';
import { useRangerPrincipals } from './ranger-policy/useRangerPrincipals';
import { useRangerResourceMeta } from './ranger-policy/useRangerResourceMeta';
import { useRangerPolicyForm } from './ranger-policy/useRangerPolicyForm';

/**
 * 数据权限：Apache Ranger 策略管理。
 *
 * 策略读写全部经 dataforge-server /api/ranger/** 落到 Ranger，
 * 前端不再保存任何本地文件/库表权限配置。
 *
 * 本组件只做容器与编排；列表、主体、元数据、表单分别由
 * ranger-policy/ 下的 hook 与展示组件承担。
 */
const RangerPolicyTab: React.FC = () => {
  const toast = useToast();
  const { confirm, confirmModal } = useConfirmDialog();

  const list = useRangerPolicyList(toast);
  const principals = useRangerPrincipals();
  const meta = useRangerResourceMeta(toast, list.services);
  const formApi = useRangerPolicyForm({
    services: list.services,
    meta,
    unavailable: list.unavailable,
    unavailableTitle: list.unavailableTitle,
    toast,
    confirm,
    onSaved: async () => {
      await list.loadPolicies();
      await list.loadHealth();
    }
  });

  const { form, dialogOpen, flags } = formApi;

  // 弹窗里表名/库名变化时，按表拉取字段元数据（仅 hive 类「表 + 列」服务）。
  useEffect(() => {
    if (!dialogOpen || !flags.isTableColumnService) return;
    const databaseName = splitValues(form.resources.database || '')[0] || '';
    splitValues(form.resources.table || '').forEach(table => {
      void meta.loadColumnsFor(databaseName, table);
    });
  }, [dialogOpen, flags.isTableColumnService, form.resources.database, form.resources.table, meta.loadColumnsFor]);

  // HBase：按「namespace + 表」拉取列族元数据，供字段区域展示 ROWKEY/列族。
  useEffect(() => {
    if (!dialogOpen || !flags.isHbaseService || !formApi.hbaseNamespace) return;
    splitValues(form.resources.table || '').forEach(value => {
      if (value === '*' || value.includes(':')) return;
      void meta.loadFamiliesFor(formApi.hbaseNamespace, value);
    });
  }, [
    dialogOpen,
    flags.isHbaseService,
    formApi.hbaseNamespace,
    form.resources.table,
    meta.loadFamiliesFor
  ]);

  // 弹窗打开或切换 Ranger 服务时，重建库/表元数据；旧服务的结果不会残留。
  useEffect(() => {
    if (!dialogOpen) {
      meta.resetServiceResource();
      return;
    }
    if (meta.defsLoading) return;
    void meta.loadServiceResourceMeta(form.serviceName, meta.resourceDefs);
  }, [
    dialogOpen,
    meta.defsLoading,
    form.serviceName,
    meta.resourceDefs,
    meta.loadServiceResourceMeta,
    meta.resetServiceResource
  ]);

  const resourceActions: ResourceSectionActions = {
    changeDatabase: formApi.changeDatabase,
    changeCascadeTables: formApi.changeCascadeTables,
    changeHbaseTables: formApi.changeHbaseTables,
    changeHbaseNamespace: formApi.changeHbaseNamespace,
    changeResourceValue: formApi.changeResourceValue,
    updateTableField: formApi.updateTableField,
    setColumnSearch: meta.setColumnSearchFor,
    updateCustomInput: formApi.updateCustomResourceInput,
    addCustomResource: formApi.applyCustomResourceValue,
    retryServiceMeta: () => void meta.loadServiceResourceMeta(form.serviceName, meta.resourceDefs),
    retryColumns: (databaseName, table) => void meta.loadColumnsFor(databaseName, table, true),
    retryFamilies: (namespace, table) => void meta.loadFamiliesFor(namespace, table, true)
  };

  const handleDelete = (row: RangerPolicyView) => {
    confirm({
      title: '删除 Ranger 策略',
      message: `确定要删除策略"${row.name}"（id=${row.id}）吗？删除后 Ranger 中立即失效。`,
      onConfirm: async () => {
        try {
          await rangerService.deletePolicy(row.id);
          toast.info(`策略"${row.name}"已删除`);
          await list.loadPolicies();
          await list.loadHealth();
        } catch (e) {
          toast.error(`删除失败：${describeRangerError(e, { path: `DELETE /api/ranger/policies/${row.id}` })}`);
        }
      }
    });
  };

  return (
    <div className="sys-mgmt__section">
      <RangerPolicyHeader
        health={list.health}
        banner={list.banner}
        serviceCount={list.services.length}
        onRefresh={() => {
          void list.loadHealth();
          void list.loadServices();
          void list.loadPolicies();
        }}
      />

      <RangerPolicyList
        services={list.services}
        serviceName={list.serviceName}
        onServiceChange={name => {
          list.setServiceName(name);
          list.setPage(1);
        }}
        keyword={list.keyword}
        onKeywordChange={list.setKeyword}
        onSearch={() => {
          list.setPage(1);
          void list.loadPolicies();
        }}
        onReset={() => {
          list.setKeyword('');
          list.setPage(1);
        }}
        policies={list.policies}
        total={list.total}
        page={list.page}
        onPageChange={list.setPage}
        loading={list.loading}
        unavailable={list.unavailable}
        unavailableTitle={list.unavailableTitle}
        policyCountByService={list.policyCountByService}
        onCreate={() => void formApi.openCreate(list.serviceName)}
        onEdit={row => void formApi.openEdit(row)}
        onDelete={handleDelete}
      />

      <RangerPolicyDialog
        open={dialogOpen}
        form={form}
        services={list.services}
        resourceDefs={meta.resourceDefs}
        resourceValues={meta.resourceValues}
        accessTypes={meta.accessTypes}
        defsLoading={meta.defsLoading}
        serviceResourceMeta={meta.serviceResourceMeta}
        columnMeta={meta.columnMeta}
        columnSearch={meta.columnSearch}
        familyMeta={meta.familyMeta}
        hbaseNamespace={formApi.hbaseNamespace}
        customResourceInput={formApi.customResourceInput}
        userOptions={principals.userOptions}
        userLoadError={principals.userLoadError}
        roleMappings={principals.roleMappings}
        rangerRoleOptions={principals.rangerRoleOptions}
        flags={flags}
        submitLoading={formApi.submitLoading}
        unavailable={list.unavailable}
        actions={formApi}
        resourceActions={resourceActions}
        onClose={formApi.closeDialog}
      />

      {confirmModal}
    </div>
  );
};

export default RangerPolicyTab;
