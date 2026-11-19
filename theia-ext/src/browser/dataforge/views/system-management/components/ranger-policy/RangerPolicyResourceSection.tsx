import React from 'react';
import type { RangerResourceDef } from '../../../../api/ranger';
import MetadataStatus from './MetadataStatus';
import { DatabaseResourceEditor, TableResourceEditor } from './HiveResourceEditors';
import KafkaTopicEditor from './KafkaTopicEditor';
import {
  HbaseFamilyEditor,
  HbaseFamilyPanel,
  HbaseNamespaceEditor,
  HbaseTableEditor
} from './HbaseResourceEditors';
import PlainResourceEditor from './PlainResourceEditor';
import { TableFieldsPanel } from './TableFieldEditor';
import {
  splitValues,
  type ColumnMeta,
  type CustomResourceName,
  type HbaseFamilyMeta,
  type PolicyForm,
  type ServiceResourceMeta,
  type TableFieldForm
} from './types';
import type { RangerServiceFlags } from './useRangerServiceFlags';

export interface ResourceSectionActions {
  changeDatabase: (value: string) => void;
  changeCascadeTables: (values: string[]) => void;
  changeHbaseTables: (values: string[]) => void;
  changeHbaseNamespace: (namespace: string) => void;
  changeResourceValue: (name: string, value: string) => void;
  updateTableField: (table: string, patch: Partial<TableFieldForm>) => void;
  setColumnSearch: (table: string, value: string) => void;
  updateCustomInput: (name: string, value: string) => void;
  addCustomResource: (name: CustomResourceName) => void;
  retryServiceMeta: () => void;
  retryColumns: (databaseName: string, table: string) => void;
  retryFamilies: (namespace: string, table: string) => void;
}

interface Props {
  form: PolicyForm;
  resourceDefs: RangerResourceDef[];
  resourceValues: Record<string, string[]>;
  defsLoading: boolean;
  serviceResourceMeta: ServiceResourceMeta | null;
  columnMeta: Record<string, ColumnMeta>;
  columnSearch: Record<string, string>;
  familyMeta: Record<string, HbaseFamilyMeta>;
  hbaseNamespace: string;
  customResourceInput: Record<string, string>;
  flags: RangerServiceFlags;
  actions: ResourceSectionActions;
}

const EMPTY_ARRAY: string[] = [];

/** 资源区：元数据状态、HBase namespace、按服务分发的资源编辑器、字段/列族区域。 */
const RangerPolicyResourceSection: React.FC<Props> = ({
  form,
  resourceDefs,
  resourceValues,
  defsLoading,
  serviceResourceMeta,
  columnMeta,
  columnSearch,
  familyMeta,
  hbaseNamespace,
  customResourceInput,
  flags,
  actions
}) => {
  const { isHbaseService, isKafkaService, isTableColumnService, cascadeEnabled, supportsDatabaseDim } = flags;
  const metaStatus = serviceResourceMeta?.status;
  const editorDatabaseName = splitValues(form.resources.database || '')[0] || '';
  const tables = splitValues(form.resources.table || '');
  const bareTables = tables.filter(table => table !== '*' && !table.includes(':'));

  return (
    <div className="sys-mgmt__form-group">
      <label>
        资源 <span className="sys-mgmt__required">*</span>
        <span style={{ color: '#808080', marginLeft: 8, fontWeight: 400 }}>每个维度单独填写；* 表示全部</span>
      </label>
      {defsLoading ? (
        <div style={{ color: '#888', fontSize: 12 }}>资源维度加载中...</div>
      ) : resourceDefs.length === 0 ? (
        <div style={{ color: '#888', fontSize: 12 }}>该服务未返回资源维度</div>
      ) : (
        <>
          {(cascadeEnabled || isKafkaService) && (
            <MetadataStatus
              meta={serviceResourceMeta}
              isKafkaService={isKafkaService}
              isHbaseService={isHbaseService}
              onRetry={actions.retryServiceMeta}
            />
          )}
          {isHbaseService && metaStatus !== 'unmapped' && (
            <HbaseNamespaceEditor
              meta={serviceResourceMeta}
              namespace={hbaseNamespace}
              onChange={actions.changeHbaseNamespace}
            />
          )}
          {resourceDefs.map(def => {
            // hive 类服务的字段维度改用下方「按表分组」编辑器。
            if (isTableColumnService && def.name === 'column') return null;
            if (isKafkaService && def.name === 'topic' && metaStatus !== 'unmapped') {
              return (
                <KafkaTopicEditor
                  key={def.name}
                  def={def}
                  meta={serviceResourceMeta}
                  value={form.resources.topic || ''}
                  customValue={customResourceInput.topic || ''}
                  onChange={value => actions.changeResourceValue('topic', value)}
                  onCustomInput={value => actions.updateCustomInput('topic', value)}
                  onAddCustom={() => actions.addCustomResource('topic')}
                />
              );
            }
            if (isHbaseService && def.name === 'table' && metaStatus !== 'unmapped') {
              return (
                <HbaseTableEditor
                  key={def.name}
                  def={def}
                  meta={serviceResourceMeta}
                  namespace={hbaseNamespace}
                  tableValue={form.resources.table || ''}
                  customValue={customResourceInput.table || ''}
                  onChange={actions.changeHbaseTables}
                  onCustomInput={value => actions.updateCustomInput('table', value)}
                  onAddCustom={() => actions.addCustomResource('table')}
                />
              );
            }
            if (isHbaseService && def.name === 'column-family' && metaStatus !== 'unmapped') {
              return (
                <HbaseFamilyEditor
                  key={def.name}
                  def={def}
                  namespace={hbaseNamespace}
                  tableValue={form.resources.table || ''}
                  familyMeta={familyMeta}
                  value={form.resources[def.name] || ''}
                  customValue={customResourceInput[def.name] || ''}
                  onChange={value => actions.changeResourceValue(def.name, value)}
                  onCustomInput={value => actions.updateCustomInput(def.name, value)}
                  onAddCustom={() => actions.addCustomResource('column-family')}
                />
              );
            }
            if (cascadeEnabled && def.name === 'database') {
              return metaStatus === 'unmapped' ? (
                <PlainResourceEditor
                  key={def.name}
                  def={def}
                  suggestions={resourceValues[def.name] || EMPTY_ARRAY}
                  value={form.resources[def.name] || ''}
                  onChange={value => actions.changeResourceValue(def.name, value)}
                />
              ) : (
                <DatabaseResourceEditor
                  key={def.name}
                  def={def}
                  meta={serviceResourceMeta}
                  databaseValue={form.resources.database || ''}
                  customValue={customResourceInput.database || ''}
                  onChange={actions.changeDatabase}
                  onCustomInput={value => actions.updateCustomInput('database', value)}
                  onAddCustom={() => actions.addCustomResource('database')}
                />
              );
            }
            if (cascadeEnabled && def.name === 'table') {
              return metaStatus === 'unmapped' ? (
                <PlainResourceEditor
                  key={def.name}
                  def={def}
                  suggestions={resourceValues[def.name] || EMPTY_ARRAY}
                  value={form.resources[def.name] || ''}
                  onChange={value => actions.changeResourceValue(def.name, value)}
                />
              ) : (
                <TableResourceEditor
                  key={def.name}
                  def={def}
                  meta={serviceResourceMeta}
                  databaseValue={form.resources.database || ''}
                  tableValue={form.resources.table || ''}
                  supportsDatabaseDim={supportsDatabaseDim}
                  customValue={customResourceInput.table || ''}
                  onChange={actions.changeCascadeTables}
                  onCustomInput={value => actions.updateCustomInput('table', value)}
                  onAddCustom={() => actions.addCustomResource('table')}
                />
              );
            }
            return (
              <PlainResourceEditor
                key={def.name}
                def={def}
                suggestions={resourceValues[def.name] || EMPTY_ARRAY}
                value={form.resources[def.name] || ''}
                onChange={value => actions.changeResourceValue(def.name, value)}
              />
            );
          })}
          {isHbaseService && (
            <div className="sys-mgmt__ranger-table-fields">
              <label>字段 / 列（按列族展示）</label>
              <HbaseFamilyPanel
                namespace={hbaseNamespace}
                bareTables={bareTables}
                familyMeta={familyMeta}
                onRetry={actions.retryFamilies}
              />
            </div>
          )}
        </>
      )}
      {isTableColumnService && (
        <TableFieldsPanel
          databaseName={editorDatabaseName}
          tables={tables}
          tableFields={form.tableFields}
          columnMeta={columnMeta}
          columnSearch={columnSearch}
          onChange={actions.updateTableField}
          onSearch={actions.setColumnSearch}
          onRetry={table => actions.retryColumns(editorDatabaseName, table)}
        />
      )}
    </div>
  );
};

export default RangerPolicyResourceSection;
