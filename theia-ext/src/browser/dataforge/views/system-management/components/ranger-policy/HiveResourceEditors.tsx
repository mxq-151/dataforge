import React, { useMemo } from 'react';
import type { RangerResourceDef } from '../../../../api/ranger';
import MultiSelect, { type MultiSelectOption } from '../MultiSelect';
import { splitValues, type ServiceResourceMeta } from './types';

interface DatabaseEditorProps {
  def: RangerResourceDef;
  meta: ServiceResourceMeta | null;
  databaseValue: string;
  customValue: string;
  onChange: (value: string) => void;
  onCustomInput: (value: string) => void;
  onAddCustom: () => void;
}

/** 库名：单选下拉（元数据库列表 / * / 自定义兜底）。 */
export const DatabaseResourceEditor: React.FC<DatabaseEditorProps> = ({
  def,
  meta,
  databaseValue,
  customValue,
  onChange,
  onCustomInput,
  onAddCustom
}) => {
  const loading = !meta || meta.status === 'loading';
  const metadataDatabases =
    meta && (meta.status === 'ready' || meta.status === 'error') ? meta.databases : [];
  const databaseValues = splitValues(databaseValue);
  const selectedDatabase = databaseValues[0] || '';
  const databaseOptions = useMemo(() => {
    const list = [...metadataDatabases];
    if (selectedDatabase && selectedDatabase !== '*' && !list.includes(selectedDatabase)) list.push(selectedDatabase);
    return list;
  }, [metadataDatabases, selectedDatabase]);
  const isCustom =
    !!selectedDatabase && selectedDatabase !== '*' && !metadataDatabases.includes(selectedDatabase);

  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || '库名'}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
        <span className="sys-mgmt__ranger-inline-note">来自平台元数据；选 * 表示全部库</span>
      </label>
      <select className="sys-mgmt__select" value={selectedDatabase} disabled={loading} onChange={e => onChange(e.target.value)}>
        <option value="">{loading ? '元数据加载中…' : '请选择库'}</option>
        <option value="*">全部库（*）</option>
        {isCustom && <option value={selectedDatabase}>{selectedDatabase}（元数据未收录）</option>}
        {databaseOptions
          .filter(db => !isCustom || db !== selectedDatabase)
          .map(db => (
            <option key={db} value={db}>
              {db}
            </option>
          ))}
      </select>
      {databaseValues.length > 1 && (
        <div className="sys-mgmt__ranger-form-hint">
          当前策略包含多个库：{databaseValues.join('、')}。下拉选择会替换为单个库；需要多库时用下方自定义输入按逗号一次录入。
        </div>
      )}
      {selectedDatabase === '*' && (
        <div className="sys-mgmt__ranger-form-hint">
          已选全部库：表名无法按库限定，可用 *（全部表）或按需手工添加。
        </div>
      )}
      <div className="sys-mgmt__ranger-custom-add">
        <input
          className="sys-mgmt__input"
          placeholder="元数据中没有？手工添加库名（多个用英文逗号分隔）"
          value={customValue}
          onChange={e => onCustomInput(e.target.value)}
        />
        <button className="sys-mgmt__btn" onClick={onAddCustom}>
          添加自定义库
        </button>
      </div>
    </div>
  );
};

interface TableEditorProps {
  def: RangerResourceDef;
  meta: ServiceResourceMeta | null;
  databaseValue: string;
  tableValue: string;
  supportsDatabaseDim: boolean;
  customValue: string;
  onChange: (values: string[]) => void;
  onCustomInput: (value: string) => void;
  onAddCustom: () => void;
}

/** 表名：多选下拉（只列所选库下的表 / * / 自定义兜底）。 */
export const TableResourceEditor: React.FC<TableEditorProps> = ({
  def,
  meta,
  databaseValue,
  tableValue,
  supportsDatabaseDim,
  customValue,
  onChange,
  onCustomInput,
  onAddCustom
}) => {
  const loading = !meta || meta.status === 'loading';
  const selectedDatabase = splitValues(databaseValue)[0] || '';
  const databaseTables = useMemo(() => {
    if (!supportsDatabaseDim) {
      // HBase 这类没有库维度的服务：表名取元数据里的全部表。
      const set = new Set<string>();
      Object.values(meta?.tablesByDatabase || {}).forEach(tables => {
        tables.forEach(table => set.add(table));
      });
      return Array.from(set).sort((a, b) => a.localeCompare(b));
    }
    return meta?.tablesByDatabase?.[selectedDatabase] || [];
  }, [supportsDatabaseDim, meta, selectedDatabase]);
  const selectedTables = splitValues(tableValue);
  const tableOptions = useMemo(() => {
    const set = new Set(databaseTables);
    selectedTables.forEach(table => set.add(table));
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [databaseTables, tableValue]);
  const knownTables = new Set(databaseTables);
  const options: MultiSelectOption<string>[] = [
    { value: '*', label: '全部表（*）', tag: '通配' },
    ...tableOptions.map(table => ({
      value: table,
      label: table,
      tag: knownTables.has(table) ? undefined : '元数据未收录'
    }))
  ];

  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || '表名'}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
        <span className="sys-mgmt__ranger-inline-note">
          {supportsDatabaseDim ? '仅列出所选库下的表；可搜索、多选' : '来自平台元数据；可搜索、多选'}
        </span>
      </label>
      <MultiSelect
        options={options}
        selectedValues={selectedTables}
        onChange={onChange}
        placeholder={
          selectedDatabase
            ? `选择 ${selectedDatabase} 下的表（可搜索）`
            : supportsDatabaseDim
              ? '请先选择库名，或选择通配 *'
              : '选择表（可搜索），或使用通配 *'
        }
        enableSelectAll
        disabled={loading}
      />
      {meta?.status === 'ready' &&
        databaseTables.length === 0 &&
        (!supportsDatabaseDim || (!!selectedDatabase && selectedDatabase !== '*')) && (
          <div className="sys-mgmt__ranger-form-hint">
            {supportsDatabaseDim
              ? `元数据中库 ${selectedDatabase} 下暂无表；可选择 *（全部表）或手工添加。`
              : '元数据中暂未同步到表；可选择 *（全部表）或手工添加。'}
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
