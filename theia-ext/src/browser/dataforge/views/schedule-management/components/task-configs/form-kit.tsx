import React from 'react';
import { Plus, X } from 'lucide-react';
import type { DSLocalParam, DSDatasource, DSWorkflowTaskNode, DolphinSchedulerApi } from '../../../../types/dolphinscheduler';
import { DATASOURCE_TYPES } from '../../../../types/dolphinscheduler';

export interface TaskFormProps<T> {
  params: T;
  onChange: (params: T) => void;
  allNodes: DSWorkflowTaskNode[];
  currentCode: number;
  workflowDefinitions?: { code: number; name: string }[];
  api?: DolphinSchedulerApi;
  /**
   * 「应用名称」的自动值（`{project}.{workflow}.{task}`，见 utils/appName.ts）。
   * 传入时该字段渲染为**只读**并展示此值（提交入口传，保证与工作流基本信息一致）；
   * 不传时保持可编辑（调度管理里编辑已有工作流，允许沿用历史手工值）。
   */
  appName?: string;
}

/**
 * 「应用名称」输入项。
 *
 * 传了 `autoValue`（由项目 / 工作流 / 任务名派生的拼接值）时只读展示，
 * 否则退化成普通可编辑输入框 —— 字段位置与文案在两种模式下完全一致。
 */
export function AppNameField({
  autoValue,
  value,
  placeholder,
  onChange
}: {
  autoValue?: string;
  value: string;
  placeholder: string;
  onChange: (v: string) => void;
}) {
  if (autoValue !== undefined) {
    return (
      <div className="tc-field">
        <label>应用名称</label>
        <input type="text" value={autoValue} readOnly disabled title={autoValue} data-testid="task-app-name" />
        <div className="tc-help-text">由「项目.工作流.任务」自动生成，与工作流基本信息保持一致</div>
      </div>
    );
  }
  return (
    <div className="tc-field">
      <label>应用名称</label>
      <input type="text" value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} />
    </div>
  );
}

export function LocalParamsEditor({ params, onChange }: { params: DSLocalParam[]; onChange: (p: DSLocalParam[]) => void }) {
  const add = () => onChange([...params, { prop: '', direct: 'IN', type: 'VARCHAR', value: '' }]);
  const remove = (i: number) => onChange(params.filter((_, idx) => idx !== i));
  const update = (i: number, field: keyof DSLocalParam, value: string) => {
    const next = [...params];
    next[i] = { ...next[i], [field]: value };
    onChange(next);
  };

  return (
    <div className="tc-dynamic-list">
      {params.length > 0 && (
        <table className="tc-params-table">
          <thead>
            <tr>
              <th>参数名</th>
              <th>方向</th>
              <th>类型</th>
              <th>参数值</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {params.map((p, i) => (
              <tr key={i}>
                <td>
                  <input type="text" value={p.prop} onChange={e => update(i, 'prop', e.target.value)} placeholder="参数名" />
                </td>
                <td>
                  <select value={p.direct} onChange={e => update(i, 'direct', e.target.value)}>
                    <option value="IN">IN</option>
                    <option value="OUT">OUT</option>
                  </select>
                </td>
                <td>
                  <select value={p.type} onChange={e => update(i, 'type', e.target.value)}>
                    {['VARCHAR', 'INTEGER', 'LONG', 'FLOAT', 'DOUBLE', 'DATE', 'TIME', 'BOOLEAN', 'LIST', 'FILE'].map(t => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </td>
                <td>
                  <input type="text" value={p.value} onChange={e => update(i, 'value', e.target.value)} placeholder="参数值" />
                </td>
                <td>
                  <button className="tc-dynamic-list__remove" onClick={() => remove(i)}>
                    <X size={12} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <button className="tc-dynamic-list__add" onClick={add}>
        <Plus size={12} /> 添加自定义参数
      </button>
    </div>
  );
}

export function StatementsEditor({ items, onChange, label }: { items: string[]; onChange: (s: string[]) => void; label: string }) {
  const add = () => onChange([...items, '']);
  const remove = (i: number) => onChange(items.filter((_, idx) => idx !== i));
  const update = (i: number, val: string) => {
    const next = [...items];
    next[i] = val;
    onChange(next);
  };

  return (
    <div className="tc-statements">
      {items.map((s, i) => (
        <div key={i} className="tc-statements__item">
          <textarea value={s} onChange={e => update(i, e.target.value)} placeholder={label} />
          <button className="tc-dynamic-list__remove" onClick={() => remove(i)}>
            <X size={12} />
          </button>
        </div>
      ))}
      <button className="tc-dynamic-list__add" onClick={add}>
        <Plus size={12} /> 添加{label}
      </button>
    </div>
  );
}

export function DatasourceSelect({
  value,
  typeValue,
  onChange,
  onTypeChange,
  datasources,
  label
}: {
  value: number;
  typeValue: string;
  onChange: (v: number) => void;
  onTypeChange: (v: string) => void;
  datasources: DSDatasource[];
  label: string;
}) {
  const filtered = typeValue ? datasources.filter(d => d.type === typeValue) : datasources;
  return (
    <div className="tc-datasource-row">
      <select value={typeValue} onChange={e => onTypeChange(e.target.value)} style={{ maxWidth: 140 }}>
        <option value="">选择类型</option>
        {DATASOURCE_TYPES.map(t => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      <select value={value} onChange={e => onChange(Number(e.target.value))}>
        <option value={0}>选择{label}</option>
        {filtered.map(d => (
          <option key={d.code} value={d.code}>
            {d.name}
          </option>
        ))}
      </select>
    </div>
  );
}
