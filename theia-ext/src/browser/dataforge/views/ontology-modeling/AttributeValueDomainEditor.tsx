/**
 * 属性值域编辑：允许枚举、业务允许范围、数据画像观测范围分开维护。
 * 所有边界保持字符串，避免 JSON number 违反后端十进制字符串契约。
 */
import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type {
  ModelSpecAttribute,
  ModelSpecValueDomain,
  ValueDomainAllowedValue,
  ValueDomainObservedRange,
  ValueDomainRange
} from '../../api/ontologyModeling';

interface Props {
  attribute: ModelSpecAttribute;
  onChange: (domain: ModelSpecValueDomain | undefined) => void;
}

const hasRangeValue = (range: ValueDomainRange | undefined): boolean =>
  Boolean(range && (range.min || range.max || range.includeMin !== undefined || range.includeMax !== undefined));

const patchRange = <T extends ValueDomainRange>(range: T | undefined, patch: Partial<T>, observed = false): T | undefined => {
  const next = { ...(range ?? {}), ...patch } as T;
  if (!next.min && !next.max && (!observed || (next as ValueDomainObservedRange).sampleSize === undefined)) {
    return undefined;
  }
  return next;
};

const RangeFields: React.FC<{
  range: ValueDomainRange | ValueDomainObservedRange | undefined;
  observed?: boolean;
  onChange: (range: ValueDomainRange | undefined) => void;
}> = ({ range, observed = false, onChange }) => {
  const current = range ?? {};
  const update = (patch: Partial<ValueDomainObservedRange>): void => {
    const next = patchRange(current, patch, observed);
    onChange(next);
  };
  return (
    <div className="om-vd-range">
      <input
        className="om-input om-input--mini"
        value={current.min ?? ''}
        placeholder="最小值（十进制字符串）"
        onChange={event => update({ min: event.target.value })}
      />
      <input
        className="om-input om-input--mini"
        value={current.max ?? ''}
        placeholder="最大值（十进制字符串）"
        onChange={event => update({ max: event.target.value })}
      />
      {observed && (
        <input
          className="om-input om-input--mini"
          value={(current as ValueDomainObservedRange).sampleSize ?? ''}
          placeholder="样本数"
          inputMode="numeric"
          onChange={event => update({ sampleSize: event.target.value === '' ? undefined : Number(event.target.value) })}
        />
      )}
      <label className="om-checkbox" title="最小值包含边界">
        <input
          type="checkbox"
          checked={current.includeMin !== false}
          onChange={event => update({ includeMin: event.target.checked })}
        />
        含 min
      </label>
      <label className="om-checkbox" title="最大值包含边界">
        <input
          type="checkbox"
          checked={current.includeMax !== false}
          onChange={event => update({ includeMax: event.target.checked })}
        />
        含 max
      </label>
    </div>
  );
};

const AttributeValueDomainEditor: React.FC<Props> = ({ attribute, onChange }) => {
  const domain = attribute.valueDomain;
  if (!domain) {
    return (
      <button
        type="button"
        className="om-btn om-btn--small om-vd-enable"
        onClick={() => onChange({ source: 'manual_confirmed', confirmed: false })}
      >
        <Plus size={11} /> 配置值域
      </button>
    );
  }

  const patch = (next: Partial<ModelSpecValueDomain>): void => onChange({ ...domain, ...next });
  const allowedValues = domain.allowedValues ?? [];
  const updateValue = (index: number, next: Partial<ValueDomainAllowedValue>): void => {
    const rows = allowedValues.map((row, rowIndex) => (rowIndex === index ? { ...row, ...next } : row));
    patch({ allowedValues: rows });
  };

  return (
    <div className="om-vd">
      <div className="om-vd__head">
        <span>值域</span>
        <button type="button" className="om-icon-btn om-icon-btn--danger" title="移除整个值域" onClick={() => onChange(undefined)}>
          <Trash2 size={11} />
        </button>
      </div>

      <div className="om-vd__row">
        <input
          className="om-input om-input--mini"
          value={domain.unit ?? ''}
          placeholder="单位，如 BRL / 元"
          onChange={event => patch({ unit: event.target.value || undefined })}
        />
        <select
          className="om-input om-input--mini"
          value={domain.source ?? 'agent_declared'}
          onChange={event => patch({
            source: event.target.value,
            ...(event.target.value === 'manual_confirmed' ? {} : { confirmed: false })
          })}
        >
          <option value="manual_confirmed">人工确认</option>
          <option value="agent_declared">Agent 声明</option>
          <option value="ddl_declared">DDL 声明</option>
          <option value="data_profile">数据画像</option>
        </select>
        <label className="om-checkbox" title="只有人工确认来源允许 confirmed=true">
          <input
            type="checkbox"
            checked={domain.confirmed === true && domain.source === 'manual_confirmed'}
            disabled={domain.source !== 'manual_confirmed'}
            onChange={event => patch({ confirmed: event.target.checked })}
          />
          已确认
        </label>
      </div>

      <div className="om-vd__section">
        <div className="om-vd__section-head">
          <span>允许枚举</span>
          <button
            type="button"
            className="om-icon-btn"
            title="添加枚举值"
            onClick={() => patch({ allowedValues: [...allowedValues, { code: '', label: '' }] })}
          >
            <Plus size={11} />
          </button>
        </div>
        {allowedValues.map((value, index) => (
          <div className="om-vd__row" key={index}>
            <input
              className="om-input om-input--mini"
              value={value.code}
              placeholder="code"
              onChange={event => updateValue(index, { code: event.target.value })}
            />
            <input
              className="om-input om-input--mini"
              value={value.label ?? ''}
              placeholder="标签"
              onChange={event => updateValue(index, { label: event.target.value })}
            />
            <button
              type="button"
              className="om-icon-btn om-icon-btn--danger"
              title="删除枚举值"
              onClick={() => patch({ allowedValues: allowedValues.filter((_, rowIndex) => rowIndex !== index) })}
            >
              <Trash2 size={11} />
            </button>
          </div>
        ))}
      </div>

      <div className="om-vd__section">
        <div className="om-vd__section-head">
          <span>业务允许范围</span>
          {!hasRangeValue(domain.allowedRange) && (
            <button
              type="button"
              className="om-icon-btn"
              title="添加允许范围"
              onClick={() => patch({ allowedRange: { min: '', max: '', includeMin: true, includeMax: true } })}
            >
              <Plus size={11} />
            </button>
          )}
        </div>
        {domain.allowedRange && (
          <RangeFields
            range={domain.allowedRange}
            onChange={range => patch({ allowedRange: range as ValueDomainRange | undefined })}
          />
        )}
      </div>

      <div className="om-vd__section">
        <div className="om-vd__section-head">
          <span>观测范围（仅画像事实，不是业务上限）</span>
          {!hasRangeValue(domain.observedRange) && (
            <button
              type="button"
              className="om-icon-btn"
              title="添加观测范围"
              onClick={() => patch({ observedRange: { min: '', max: '', sampleSize: undefined } })}
            >
              <Plus size={11} />
            </button>
          )}
        </div>
        {domain.observedRange && (
          <RangeFields
            observed
            range={domain.observedRange}
            onChange={range => patch({ observedRange: range as ValueDomainObservedRange | undefined })}
          />
        )}
      </div>
    </div>
  );
};

export default AttributeValueDomainEditor;
