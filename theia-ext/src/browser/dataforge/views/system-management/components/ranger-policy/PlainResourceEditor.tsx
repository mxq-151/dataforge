import React from 'react';
import type { RangerResourceDef } from '../../../../api/ranger';

interface Props {
  def: RangerResourceDef;
  /** 已有策略中出现过的值，仅作输入候选。 */
  suggestions: string[];
  value: string;
  onChange: (value: string) => void;
}

/** 无平台元数据来源的普通资源维度：手工填写 + * 快捷填入 + 历史候选。 */
const PlainResourceEditor: React.FC<Props> = ({ def, suggestions, value, onChange }) => {
  const reason =
    def.name === 'topic'
      ? '未能关联到可用的 Kafka 数据源，无法列出 topic；请手工填写（多个用英文逗号分隔）。'
      : def.name === 'path'
        ? '平台暂无 HDFS 路径元数据，无法列出可选路径；请按实际路径手工填写。'
        : def.name === 'column'
          ? '该服务没有表级元数据可关联，无法列出字段；请按 Ranger 字段名手工填写。'
          : def.name === 'table' || def.name === 'database'
            ? '未找到可用的平台数据源，无法列出库/表；请手工填写（多个用英文逗号分隔）。'
            : '该资源维度没有平台元数据来源，只能手工填写（多个用英文逗号分隔）。';
  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || def.name}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
      </label>
      <div className="sys-mgmt__ranger-custom-add">
        <input
          className="sys-mgmt__input"
          list={`ranger-res-${def.name}`}
          value={value}
          placeholder={def.name === 'topic' ? '如 orders_events 或 *' : def.name === 'path' ? '/data/dw/orders' : '如 dw 或 *'}
          onChange={e => onChange(e.target.value)}
        />
        <button className="sys-mgmt__btn" title="填入通配符 *（表示全部）" onClick={() => onChange('*')}>
          填入 *
        </button>
      </div>
      <datalist id={`ranger-res-${def.name}`}>
        {suggestions.map(item => (
          <option key={item} value={item} />
        ))}
      </datalist>
      <div className="sys-mgmt__ranger-form-hint">
        {reason}
        {suggestions.length > 0 && ' 输入候选来自已有策略中出现过的值，仅供参考。'}
      </div>
    </div>
  );
};

export default PlainResourceEditor;
