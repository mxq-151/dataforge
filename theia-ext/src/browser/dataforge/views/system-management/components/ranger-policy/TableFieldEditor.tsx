import React from 'react';
import { tableFieldKey, type ColumnMeta, type TableFieldForm, type TableFieldMode } from './types';

interface TableFieldEditorProps {
  databaseName: string;
  table: string;
  field: TableFieldForm;
  meta?: ColumnMeta;
  keyword: string;
  onChange: (patch: Partial<TableFieldForm>) => void;
  onSearch: (value: string) => void;
  onRetry: () => void;
}

/** 单张表的字段选择器：全部字段 / 指定字段（元数据）/ 表级。 */
export const TableFieldEditor: React.FC<TableFieldEditorProps> = ({
  databaseName,
  table,
  field,
  meta,
  keyword,
  onChange,
  onSearch,
  onRetry
}) => {
  const filtered = (meta?.columns || []).filter(
    column => !keyword || column.toLowerCase().includes(keyword.toLowerCase())
  );
  const badge =
    field.mode === 'all' ? '全部字段' : field.mode === 'none' ? '表级授权' : `已选 ${field.columns.length} 个字段`;
  return (
    <div key={table} className="sys-mgmt__ranger-table-field">
      <div className="sys-mgmt__ranger-table-field-head">
        <span className="sys-mgmt__ranger-table-name">表 {table}</span>
        <span className="sys-mgmt__tag sys-mgmt__tag--info">{badge}</span>
      </div>
      <div className="sys-mgmt__ranger-field-modes">
        <label className="sys-mgmt__checkbox-item">
          <input type="radio" checked={field.mode === 'all'} onChange={() => onChange({ mode: 'all' })} />
          全部字段（*）
        </label>
        <label className="sys-mgmt__checkbox-item">
          <input type="radio" checked={field.mode === 'specific'} onChange={() => onChange({ mode: 'specific' })} />
          指定字段
        </label>
        <label className="sys-mgmt__checkbox-item">
          <input type="radio" checked={field.mode === 'none'} onChange={() => onChange({ mode: 'none' })} />
          表级授权（不指定字段）
        </label>
      </div>
      {field.mode === 'specific' &&
        (meta?.status === 'error' ? (
          <div className="sys-mgmt__ranger-form-hint">
            字段元数据不可用：{meta.error}（无法选择具体字段，可改为「全部字段」或重试）
            <button className="sys-mgmt__btn-link" onClick={onRetry}>
              重试
            </button>
          </div>
        ) : !meta || meta.status === 'loading' ? (
          <div className="sys-mgmt__ranger-form-hint">字段元数据加载中…</div>
        ) : meta.columns.length === 0 ? (
          <div className="sys-mgmt__ranger-form-hint">元数据中该表没有字段，无法按字段授权；可改为「全部字段」。</div>
        ) : (
          <>
            <input
              className="sys-mgmt__input"
              placeholder="搜索字段"
              value={keyword}
              onChange={e => onSearch(e.target.value)}
            />
            <div className="sys-mgmt__ranger-column-picker">
              {filtered.map(column => (
                <label key={column} className="sys-mgmt__checkbox-item">
                  <input
                    type="checkbox"
                    checked={field.columns.includes(column)}
                    onChange={e =>
                      onChange({
                        columns: e.target.checked
                          ? [...field.columns, column]
                          : field.columns.filter(item => item !== column)
                      })
                    }
                  />
                  {column}
                </label>
              ))}
              {filtered.length === 0 && <div className="sys-mgmt__ranger-form-hint">无匹配字段</div>}
            </div>
          </>
        ))}
    </div>
  );
};

interface TableFieldsPanelProps {
  databaseName: string;
  tables: string[];
  tableFields: Record<string, TableFieldForm>;
  columnMeta: Record<string, ColumnMeta>;
  columnSearch: Record<string, string>;
  onChange: (table: string, patch: Partial<TableFieldForm>) => void;
  onSearch: (table: string, value: string) => void;
  onRetry: (table: string) => void;
}

/** 按表展示的字段授权区域（hive 类「表 + 列」服务）。 */
export const TableFieldsPanel: React.FC<TableFieldsPanelProps> = ({
  databaseName,
  tables,
  tableFields,
  columnMeta,
  columnSearch,
  onChange,
  onSearch,
  onRetry
}) => (
  <div className="sys-mgmt__ranger-table-fields">
    <label>字段（按表展示）</label>
    {tables.length === 0 ? (
      <div className="sys-mgmt__ranger-form-hint">先填写「表」资源，再按表选择字段。</div>
    ) : (
      tables.map(table => (
        <TableFieldEditor
          key={table}
          databaseName={databaseName}
          table={table}
          field={tableFields[table] || { mode: 'all' as TableFieldMode, columns: [] }}
          meta={columnMeta[tableFieldKey(databaseName, table)]}
          keyword={columnSearch[table] || ''}
          onChange={patch => onChange(table, patch)}
          onSearch={value => onSearch(table, value)}
          onRetry={() => onRetry(table)}
        />
      ))
    )}
  </div>
);
