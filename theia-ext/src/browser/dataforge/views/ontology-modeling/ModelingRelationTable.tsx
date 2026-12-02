/**
 * 关系明细表：画布下方可折叠的关系清单，对应参考图的「对象属性与推导来源」。
 *
 * 模型里每条业务关系同时存了 A→B 与 B→A 两条（inverseOf 互相指向），
 * 这里默认按「先出现的一条」合并展示，并保留反向关系名，避免同一关系重复两遍。
 */

import React from 'react';
import { ArrowRight, Pencil, X } from 'lucide-react';
import type { ModelSpec, ModelSpecRelation } from '../../api/ontologyModeling';
import { DERIVATION_OPTIONS, cardinalityLabel, derivationMeta, relationDerivation, uniqueRelationPairs } from './ontologyModelSpec';

export interface ModelingRelationTableProps {
  model: ModelSpec;
  selection: { kind: 'entity' | 'relation'; code: string } | null;
  onSelect: (selection: { kind: 'relation'; code: string }) => void;
  onEditRelation: (relationCode: string) => void;
  onClose: () => void;
}

const evidenceText = (relation: ModelSpecRelation): string => {
  if (relation.evidence.length === 0) {
    return relation.derivationNote?.trim() || '无外键证据（按推导方式建立）';
  }
  return relation.evidence
    .map(evidence => {
      const constraint = evidence.constraintName ? `${evidence.constraintName}: ` : '';
      const columns = `${evidence.fromColumns.join(',')} → ${evidence.toColumns.join(',') || '?'}`;
      return `${constraint}${columns}`;
    })
    .join('；');
};

const ModelingRelationTable: React.FC<ModelingRelationTableProps> = ({ model, selection, onSelect, onEditRelation, onClose }) => {
  const [filter, setFilter] = React.useState<string>('all');
  const entityName = (code: string): string => model.entities.find(entity => entity.entityCode === code)?.name ?? code;
  const pairs = React.useMemo(() => uniqueRelationPairs(model), [model]);
  const counts = new Map<string, number>();
  pairs.forEach(({ relation }) => {
    const derivation = relationDerivation(relation);
    counts.set(derivation, (counts.get(derivation) ?? 0) + 1);
  });
  const visiblePairs = filter === 'all' ? pairs : pairs.filter(({ relation }) => relationDerivation(relation) === filter);

  return (
    <section className="om-relations">
      <div className="om-relations__head">
        <span className="om-relations__title">
          关系明细（{pairs.length} 组 · {model.relations.length} 条）
        </span>
        <span className="om-relations__hint">互为反向的成对关系已合并；点击行可选中画布连线</span>
        <button type="button" className="om-icon-btn" onClick={onClose} title="收起关系表">
          <X size={14} />
        </button>
      </div>
      <div className="om-relations__filters">
        <button
          type="button"
          className={`om-relations__filter ${filter === 'all' ? 'om-relations__filter--active' : ''}`}
          onClick={() => setFilter('all')}
        >
          全部 {pairs.length}
        </button>
        {DERIVATION_OPTIONS.filter(option => (counts.get(option.value) ?? 0) > 0).map(option => (
          <button
            type="button"
            key={option.value}
            className={`om-relations__filter ${filter === option.value ? 'om-relations__filter--active' : ''}`}
            style={filter === option.value ? { borderColor: `${option.color}88`, color: option.color } : undefined}
            onClick={() => setFilter(option.value)}
          >
            {option.label} {counts.get(option.value) ?? 0}
          </button>
        ))}
      </div>
      <div className="om-relations__body">
        {visiblePairs.length === 0 ? (
          <div className="om-empty-hint">{model.relations.length === 0 ? '还没有关系。可从实体卡片右侧把手拖到目标实体建立关系。' : '该推导方式下暂无关系。'}</div>
        ) : (
          <table className="om-relations__table">
            <thead>
              <tr>
                <th style={{ width: '26%' }}>业务关系</th>
                <th style={{ width: '26%' }}>起点 → 终点</th>
                <th style={{ width: '9%' }}>基数</th>
                <th style={{ width: '15%' }}>推导方式</th>
                <th>推导来源</th>
                <th style={{ width: '6%' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {visiblePairs.map(({ relation, inverse }) => {
                const derivation = relationDerivation(relation);
                const meta = derivationMeta(derivation);
                const selected =
                  selection?.kind === 'relation' &&
                  (selection.code === relation.relationCode || selection.code === inverse?.relationCode);
                return (
                  <tr
                    key={relation.relationCode}
                    className={selected ? 'om-relations__row--active' : ''}
                    onClick={() => onSelect({ kind: 'relation', code: relation.relationCode })}
                  >
                    <td>
                      <div className="om-relations__name">{relation.name || relation.relationCode}</div>
                      <div className="om-relations__code">{relation.relationCode}</div>
                      {inverse && (
                        <div className="om-relations__inverse" title={`反向关系：${inverse.name || inverse.relationCode}`}>
                          ↔ {inverse.name || inverse.relationCode}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="om-relations__endpoints">
                        <span>{entityName(relation.fromEntity)}</span>
                        <ArrowRight size={11} />
                        <span>{entityName(relation.toEntity)}</span>
                      </div>
                      <div className="om-relations__code">
                        {relation.fromEntity} → {relation.toEntity}
                      </div>
                    </td>
                    <td>{cardinalityLabel(relation.cardinality)}</td>
                    <td>
                      <span
                        className={`om-relations__badge ${derivation === 'declared_fk' ? 'om-relations__badge--fk' : ''}`}
                        style={{ borderColor: `${meta.color}66`, color: meta.color }}
                        title={meta.hint}
                      >
                        {meta.label}
                      </span>
                      <span className="om-relations__badge-desc">{meta.short} · {meta.hint}</span>
                    </td>
                    <td className="om-relations__evidence" title={evidenceText(relation)}>
                      {evidenceText(relation)}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="om-btn om-btn--small"
                        title="编辑关系"
                        onClick={event => {
                          event.stopPropagation();
                          onEditRelation(relation.relationCode);
                        }}
                      >
                        <Pencil size={11} /> 编辑
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
};

export default ModelingRelationTable;
