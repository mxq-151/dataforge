import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { IntegrationFieldVO, IntegrationOptionsVO, IntegrationTableVO } from '../../api/dataIntegration';

export const STATUS_CLASS: Record<string, string> = {
  DRAFT: 'di-status--draft',
  PUBLISHED: 'di-status--published',
  RUNNING: 'di-status--running',
  FAILED: 'di-status--failed',
  OFFLINE: 'di-status--offline'
};

export const ACTION_LABEL: Record<string, string> = {
  SUBMIT: '上线',
  OFFLINE: '下线',
  STATUS: '状态同步'
};

/** 文件系统目标端（HDFS / S3）的文件格式 → 支持的压缩算法，与后端 FileSinkOptions 保持一致 */
export const FILE_SINK_COMPRESSION: Record<string, string[]> = {
  parquet: ['none', 'snappy', 'gzip', 'lzo', 'brotli', 'lz4', 'zstd'],
  orc: ['none', 'zlib', 'snappy', 'lzo', 'lz4'],
  avro: ['none', 'deflate', 'snappy', 'bzip2', 'xz', 'zstandard', 'zstd'],
  csv: ['none'],
  json: ['none']
};

export function formatTime(value?: string | null): string {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function typeLabel(options: IntegrationOptionsVO | null, type: string): string {
  const found = [...(options?.sourceTypes || []), ...(options?.targetTypes || [])].find(item => item.code === type);
  return found?.label || type;
}

export const StatusBadge: React.FC<{ status: string; label?: string }> = ({ status, label }) => (
  <span className={`di-status ${STATUS_CLASS[status] || ''}`}>{label || status}</span>
);

// ------------------------------------------------------------------ 动态连接参数表单

export const DynamicFields: React.FC<{
  fields: IntegrationFieldVO[];
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}> = ({ fields, value, onChange }) => {
  if (fields.length === 0) {
    return <div className="di-form__hint">请选择类型后填写连接参数</div>;
  }
  const setField = (key: string, next: string) => onChange({ ...value, [key]: next });
  return (
    <div className="di-form__grid">
      {fields.map(field => {
        const wide = field.type === 'textarea';
        return (
          <label key={field.key} className={`di-field ${wide ? 'di-field--wide' : ''}`}>
            <span className="di-field__label">
              {field.label}
              {field.required && <em className="di-field__required">*</em>}
            </span>
            {field.type === 'textarea' ? (
              <textarea
                className="di-input di-textarea"
                rows={2}
                value={value[field.key] ?? ''}
                placeholder={field.placeholder}
                onChange={e => setField(field.key, e.target.value)}
              />
            ) : field.type === 'select' ? (
              <select className="di-input di-select" value={value[field.key] ?? ''} onChange={e => setField(field.key, e.target.value)}>
                <option value="">{field.required ? `请选择${field.label}` : field.placeholder}</option>
                {(field.options || []).map(option => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="di-input"
                type={field.type === 'password' ? 'password' : 'text'}
                value={value[field.key] ?? ''}
                placeholder={field.placeholder}
                onChange={e => setField(field.key, e.target.value)}
              />
            )}
          </label>
        );
      })}
    </div>
  );
};

// ------------------------------------------------------------------ 额外参数编辑器

export interface ParamRow {
  key: string;
  value: string;
}

export const ParamsEditor: React.FC<{
  rows: ParamRow[];
  jsonText: string;
  mode: 'kv' | 'json';
  onRowsChange: (rows: ParamRow[]) => void;
  onJsonChange: (text: string) => void;
  onModeChange: (mode: 'kv' | 'json') => void;
}> = ({ rows, jsonText, mode, onRowsChange, onJsonChange, onModeChange }) => {
  const switchMode = (next: 'kv' | 'json') => {
    if (next === mode) return;
    if (next === 'json') {
      const obj: Record<string, string> = {};
      rows.forEach(row => {
        if (row.key.trim()) obj[row.key.trim()] = row.value;
      });
      onJsonChange(JSON.stringify(obj, null, 2));
    } else {
      try {
        const parsed = JSON.parse(jsonText || '{}') as Record<string, unknown>;
        const nextRows = Object.entries(parsed).map(([key, value]) => ({
          key,
          value: value === null || value === undefined ? '' : String(value)
        }));
        onRowsChange(nextRows.length > 0 ? nextRows : [{ key: '', value: '' }]);
      } catch {
        // JSON 不合法时保持原 key-value 不变，避免清空用户输入
      }
    }
    onModeChange(next);
  };

  return (
    <div className="di-params">
      <div className="di-params__modes">
        <button type="button" className={`di-chip ${mode === 'kv' ? 'di-chip--active' : ''}`} onClick={() => switchMode('kv')}>
          键值对
        </button>
        <button type="button" className={`di-chip ${mode === 'json' ? 'di-chip--active' : ''}`} onClick={() => switchMode('json')}>
          JSON
        </button>
        <span className="di-form__hint">透传给集群，写入 Flink 作业 SET 项</span>
      </div>
      {mode === 'kv' ? (
        <div className="di-params__rows">
          {rows.map((row, index) => (
            <div key={index} className="di-params__row">
              <input
                className="di-input"
                placeholder="参数名，如 pipeline.name"
                value={row.key}
                onChange={e => {
                  const next = [...rows];
                  next[index] = { ...row, key: e.target.value };
                  onRowsChange(next);
                }}
              />
              <input
                className="di-input"
                placeholder="参数值"
                value={row.value}
                onChange={e => {
                  const next = [...rows];
                  next[index] = { ...row, value: e.target.value };
                  onRowsChange(next);
                }}
              />
              <button
                type="button"
                className="di-btn di-btn--ghost di-btn--icon"
                title="删除该参数"
                onClick={() => onRowsChange(rows.filter((_, i) => i !== index))}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          <button type="button" className="di-btn di-btn--ghost di-btn--xs" onClick={() => onRowsChange([...rows, { key: '', value: '' }])}>
            <Plus size={12} /> 添加参数
          </button>
        </div>
      ) : (
        <textarea
          className="di-input di-textarea di-params__json"
          rows={6}
          value={jsonText}
          onChange={e => onJsonChange(e.target.value)}
          placeholder='{"pipeline.name": "di_demo"}'
        />
      )}
    </div>
  );
};

let uidSeq = 1;
const nextUid = () => `u${uidSeq++}`;

/** 需要同步的一张表（表单态，排除字段以逗号分隔文本编辑） */
export interface TableForm {
  uid: string;
  sourceTable: string;
  excludeColumnsText: string;
}

export interface FormState {
  id?: number;
  taskName: string;
  taskCode: string;
  description: string;
  /** 所属项目（dev_project.id），上线时其项目编码作为数据血缘 namespace */
  projectId: number | '';
  clusterType: string;
  jobMode: string;
  triggerType: string;
  triggerConfig: string;
  sourceType: string;
  sourceConfig: Record<string, string>;
  targetType: string;
  targetConfig: Record<string, string>;
  tables: TableForm[];
  readParallelism: number;
  writeParallelism: number;
  paramMode: 'kv' | 'json';
  paramRows: ParamRow[];
  paramJson: string;
}

export const emptyTable = (): TableForm => ({ uid: nextUid(), sourceTable: '', excludeColumnsText: '' });

export function toTableForm(table: IntegrationTableVO): TableForm {
  return {
    uid: nextUid(),
    sourceTable: table.sourceTable || '',
    excludeColumnsText: (table.excludeColumns || []).join(', ')
  };
}

/** 逗号分隔文本 → 去空、去重（忽略大小写）的字段列表 */
export function parseColumns(text: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  text.split(',').forEach(part => {
    const name = part.trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(name);
  });
  return result;
}

export function toStringRecord(config: Record<string, unknown> | null | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  Object.entries(config || {}).forEach(([key, value]) => {
    if (value !== null && value !== undefined) {
      result[key] = String(value);
    }
  });
  return result;
}
