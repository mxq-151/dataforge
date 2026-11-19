import React, { useMemo } from 'react';
import type { RangerResourceDef } from '../../../../api/ranger';
import MultiSelect, { type MultiSelectOption } from '../MultiSelect';
import { splitValues, tableFieldKey, type HbaseFamilyMeta, type ServiceResourceMeta } from './types';

interface NamespaceEditorProps {
  meta: ServiceResourceMeta | null;
  namespace: string;
  onChange: (namespace: string) => void;
}

/** HBase namespace 选择（仅界面状态，提交时拼进 table 资源）。 */
export const HbaseNamespaceEditor: React.FC<NamespaceEditorProps> = ({ meta, namespace, onChange }) => {
  const loading = !meta || meta.status === 'loading';
  const metadataDatabases = meta && (meta.status === 'ready' || meta.status === 'error') ? meta.databases : [];
  const hbaseNamespaceOptions = useMemo(() => {
    const list = [...metadataDatabases];
    if (namespace && !list.includes(namespace)) list.push(namespace);
    return list.sort((a, b) => a.localeCompare(b));
  }, [metadataDatabases, namespace]);

  return (
    <div className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        Namespace
        <span className="sys-mgmt__ranger-inline-note">
          来自 HBase 元数据；提交时按 Ranger 语义拼成 namespace:table
        </span>
      </label>
      <select className="sys-mgmt__select" value={namespace} disabled={loading} onChange={e => onChange(e.target.value)}>
        <option value="">{loading ? 'namespace 元数据加载中…' : '请选择 namespace'}</option>
        {hbaseNamespaceOptions.map(ns => (
          <option key={ns} value={ns}>
            {ns}
          </option>
        ))}
      </select>
      {meta?.status === 'ready' && hbaseNamespaceOptions.length === 0 && (
        <div className="sys-mgmt__ranger-form-hint">元数据中未读取到 namespace；无法选择表时只能使用通配 *。</div>
      )}
      {!namespace && (
        <div className="sys-mgmt__ranger-form-hint">
          未选择 namespace 时只能提交通配 *，或保留已包含 namespace 的历史值。
        </div>
      )}
    </div>
  );
};

interface HbaseTableEditorProps {
  def: RangerResourceDef;
  meta: ServiceResourceMeta | null;
  namespace: string;
  tableValue: string;
  customValue: string;
  onChange: (values: string[]) => void;
  onCustomInput: (value: string) => void;
  onAddCustom: () => void;
}

/** HBase 表：级联于 namespace 的多选下拉（值保持裸表名，提交时再拼 namespace）。 */
export const HbaseTableEditor: React.FC<HbaseTableEditorProps> = ({
  def,
  meta,
  namespace,
  tableValue,
  customValue,
  onChange,
  onCustomInput,
  onAddCustom
}) => {
  const loading = !meta || meta.status === 'loading';
  const knownTables = new Set(meta?.tablesByDatabase?.[namespace] || []);
  const selectedTables = splitValues(tableValue);
  const hbaseBareTables = selectedTables.filter(table => table !== '*' && !table.includes(':'));
  const hbaseForeignTables = selectedTables.filter(table => table.includes(':'));
  const hbaseTables = useMemo(() => {
    const set = new Set(meta?.tablesByDatabase?.[namespace] || []);
    hbaseBareTables.forEach(table => set.add(table));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [meta, namespace, tableValue]);
  const options: MultiSelectOption<string>[] = [
    { value: '*', label: '全部表（*）', tag: '通配' },
    ...hbaseTables.map(table => ({
      value: table,
      label: table,
      tag: knownTables.has(table) ? undefined : '元数据未收录'
    })),
    ...hbaseForeignTables
      .filter(value => !hbaseTables.includes(value))
      .map(value => ({ value, label: value, tag: '其他 namespace' }))
  ];

  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || '表名'}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
        <span className="sys-mgmt__ranger-inline-note">
          {namespace ? `仅列出 ${namespace} 下的表；可搜索、多选` : '先选择 namespace；可搜索、多选'}
        </span>
      </label>
      <MultiSelect
        options={options}
        selectedValues={selectedTables}
        onChange={onChange}
        placeholder={namespace ? `选择 ${namespace} 下的表（可搜索）` : '请先选择 namespace，或选择通配 *'}
        enableSelectAll
        disabled={loading}
      />
      {meta?.status === 'ready' && namespace && hbaseTables.length === 0 && (
        <div className="sys-mgmt__ranger-form-hint">
          元数据中 namespace {namespace} 下暂无表；可选择 *（全部表）或手工添加。
        </div>
      )}
      {hbaseForeignTables.length > 0 && (
        <div className="sys-mgmt__ranger-form-hint">
          当前策略还包含其他 namespace 的表：{hbaseForeignTables.join('、')}。切换 namespace 不会移除这些历史值。
        </div>
      )}
      <div className="sys-mgmt__ranger-custom-add">
        <input
          className="sys-mgmt__input"
          placeholder="元数据中没有？手工添加表名（一次一个）"
          value={customValue}
          onChange={e => onCustomInput(e.target.value)}
        />
        <button className="sys-mgmt__btn" onClick={onAddCustom}>
          添加自定义表
        </button>
      </div>
    </div>
  );
};

interface HbaseFamilyEditorProps {
  def: RangerResourceDef;
  namespace: string;
  tableValue: string;
  familyMeta: Record<string, HbaseFamilyMeta>;
  value: string;
  customValue: string;
  onChange: (value: string) => void;
  onCustomInput: (value: string) => void;
  onAddCustom: () => void;
}

/** HBase 列族资源：选项来自所选表的元数据，保留 * 与手工兜底。 */
export const HbaseFamilyEditor: React.FC<HbaseFamilyEditorProps> = ({
  def,
  namespace,
  tableValue,
  familyMeta,
  value,
  customValue,
  onChange,
  onCustomInput,
  onAddCustom
}) => {
  const hbaseBareTables = splitValues(tableValue).filter(table => table !== '*' && !table.includes(':'));
  const hbaseFamilyOptions = useMemo(() => {
    const set = new Set<string>();
    hbaseBareTables.forEach(table => {
      const meta = familyMeta[tableFieldKey(namespace, table)];
      (meta?.rows || [])
        .filter(row => (row.columnType || '').toUpperCase() === 'COLUMNFAMILY')
        .forEach(row => row.columnName && set.add(row.columnName));
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [familyMeta, namespace, tableValue]);
  const selected = splitValues(value);
  const known = new Set(hbaseFamilyOptions);
  const options: MultiSelectOption<string>[] = [
    { value: '*', label: '全部列族（*）', tag: '通配' },
    ...hbaseFamilyOptions.map(family => ({ value: family, label: family, tag: 'COLUMNFAMILY' })),
    ...selected
      .filter(item => item !== '*' && !known.has(item))
      .map(item => ({ value: item, label: item, tag: '手工/元数据未收录' }))
  ];

  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || 'column-family'}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
        <span className="sys-mgmt__ranger-inline-note">来自所选表的列族元数据；可搜索、多选</span>
      </label>
      <MultiSelect
        options={options}
        selectedValues={selected}
        onChange={values => onChange(values.join(', '))}
        placeholder={
          hbaseFamilyOptions.length > 0
            ? '选择列族（可搜索），或使用通配 *'
            : '暂无可选列族，可使用通配 * 或手工添加'
        }
        enableSelectAll
      />
      <div className="sys-mgmt__ranger-custom-add">
        <input
          className="sys-mgmt__input"
          placeholder="元数据中没有？手工添加列族（一次一个）"
          value={customValue}
          onChange={e => onCustomInput(e.target.value)}
        />
        <button className="sys-mgmt__btn" onClick={onAddCustom}>
          添加自定义列族
        </button>
      </div>
    </div>
  );
};

interface HbaseFamilyPanelProps {
  namespace: string;
  bareTables: string[];
  familyMeta: Record<string, HbaseFamilyMeta>;
  onRetry: (namespace: string, table: string) => void;
}

/** HBase 字段/列区域：按表展示 ROWKEY 说明与列族；取不到时如实提示，不编造。 */
export const HbaseFamilyPanel: React.FC<HbaseFamilyPanelProps> = ({ namespace, bareTables, familyMeta, onRetry }) => {
  if (!namespace) {
    return <div className="sys-mgmt__ranger-form-hint">先选择 namespace 和表，再展示列族元数据。</div>;
  }
  if (bareTables.length === 0) {
    return <div className="sys-mgmt__ranger-form-hint">先选择具体表，再展示列族元数据（通配 * 不展开）。</div>;
  }
  return (
    <>
      {bareTables.map(table => {
        const meta = familyMeta[tableFieldKey(namespace, table)];
        const families = (meta?.rows || []).filter(
          row => (row.columnType || '').toUpperCase() === 'COLUMNFAMILY'
        );
        const rowkey = (meta?.rows || []).find(row => (row.columnName || '').toUpperCase() === 'ROWKEY');
        return (
          <div key={table} className="sys-mgmt__ranger-table-field">
            <div className="sys-mgmt__ranger-table-field-head">
              <span className="sys-mgmt__ranger-table-name">
                {namespace}:{table}
              </span>
              {meta?.status === 'ready' && (
                <span className="sys-mgmt__tag sys-mgmt__tag--info">{families.length} 个列族</span>
              )}
            </div>
            {meta?.status === 'error' ? (
              <div className="sys-mgmt__ranger-form-hint">
                列族元数据不可用：{meta.error}（不会编造列族，可重试）
                <button className="sys-mgmt__btn-link" onClick={() => onRetry(namespace, table)}>
                  重试
                </button>
              </div>
            ) : !meta || meta.status === 'loading' ? (
              <div className="sys-mgmt__ranger-form-hint">列族元数据加载中…</div>
            ) : (
              <>
                <div className="sys-mgmt__ranger-res-columns">
                  <span className="sys-mgmt__tag sys-mgmt__tag--success">ROWKEY</span>
                  <span className="sys-mgmt__ranger-inline-note">
                    {rowkey ? `行键（${rowkey.columnType || 'ROWKEY'}）` : '行键：HBase 每条记录的唯一键'}
                  </span>
                </div>
                {families.length === 0 ? (
                  <div className="sys-mgmt__ranger-form-hint">元数据中未记录该表的列族，无法按列族展示。</div>
                ) : (
                  <div className="sys-mgmt__ranger-res-columns">
                    {families.map(family => (
                      <span key={family.columnName} className="sys-mgmt__tag sys-mgmt__tag--info">
                        {family.columnName}（COLUMNFAMILY）
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        );
      })}
    </>
  );
};
