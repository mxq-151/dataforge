import React from 'react';
import type { RangerResourceDef } from '../../../../api/ranger';
import MultiSelect, { type MultiSelectOption } from '../MultiSelect';
import { splitValues, type ServiceResourceMeta } from './types';

interface Props {
  def: RangerResourceDef;
  meta: ServiceResourceMeta | null;
  value: string;
  customValue: string;
  onChange: (value: string) => void;
  onCustomInput: (value: string) => void;
  onAddCustom: () => void;
}

/**
 * Kafka topic：可搜索多选下拉，展示分区数，内部 topic 有明确标记。
 * 保留 * 通配与手工兜底；实时元数据失败时回退到已同步 topic（标注非实时）。
 */
const KafkaTopicEditor: React.FC<Props> = ({ def, meta, value, customValue, onChange, onCustomInput, onAddCustom }) => {
  const loading = !meta || meta.status === 'loading';
  const liveTopics = meta?.kafkaTopics || [];
  const syncedTopics = meta?.tablesByDatabase?.kafka || [];
  const known = new Set<string>([...liveTopics.map(topic => topic.name), ...syncedTopics]);
  const selected = splitValues(value);
  const options: MultiSelectOption<string>[] = [
    { value: '*', label: '全部 topic（*）', tag: '通配' },
    ...liveTopics.map(topic => ({
      value: topic.name,
      label: `${topic.name} · ${topic.partitions} 分区`,
      tag: topic.internal ? '内部 topic' : undefined,
      tagColor: topic.internal ? '#d97706' : undefined
    })),
    ...syncedTopics
      .filter(name => !liveTopics.some(topic => topic.name === name))
      .map(name => ({ value: name, label: name, tag: '已同步' })),
    ...selected
      .filter(item => item !== '*' && !known.has(item))
      .map(item => ({ value: item, label: item, tag: '手工/元数据未收录' }))
  ];
  const internalCount = liveTopics.filter(topic => topic.internal).length;

  return (
    <div key={def.name} className="sys-mgmt__form-group" style={{ marginBottom: 8 }}>
      <label>
        {def.label || 'topic'}
        {def.mandatory && <span className="sys-mgmt__required"> *</span>}
        <span className="sys-mgmt__ranger-inline-note">来自 Kafka 实时元数据；可搜索、多选</span>
      </label>
      <MultiSelect
        options={options}
        selectedValues={selected}
        onChange={values => onChange(values.join(', '))}
        placeholder={loading ? 'topic 元数据加载中…' : '选择 topic（可搜索），或使用通配 *'}
        enableSelectAll
        disabled={loading}
      />
      {meta?.source === 'synced' && (
        <div className="sys-mgmt__ranger-form-hint">
          实时 topic 元数据不可用，以下为平台已同步 topic（无分区信息，可能不是最新）。
        </div>
      )}
      {meta?.status === 'ready' && liveTopics.length === 0 && (
        <div className="sys-mgmt__ranger-form-hint">Kafka 集群中暂无 topic；可选择 *（全部）或手工添加。</div>
      )}
      {internalCount > 0 && (
        <div className="sys-mgmt__ranger-form-hint">
          共 {liveTopics.length} 个 topic，其中 {internalCount} 个为内部 topic（如 __consumer_offsets），
          通常不建议授权给业务角色。
        </div>
      )}
      <div className="sys-mgmt__ranger-custom-add">
        <input
          className="sys-mgmt__input"
          placeholder="元数据中没有？手工添加 topic（一次一个）"
          value={customValue}
          onChange={e => onCustomInput(e.target.value)}
        />
        <button className="sys-mgmt__btn" onClick={onAddCustom}>
          添加自定义 topic
        </button>
      </div>
    </div>
  );
};

export default KafkaTopicEditor;
