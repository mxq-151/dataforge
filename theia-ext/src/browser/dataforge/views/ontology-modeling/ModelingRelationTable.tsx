/**
 * 关系明细表：画布下方可折叠的关系清单，对应参考图的「对象属性与推导来源」。
 *
 * 只读展示 ModelSpec.relations；点击行选中对应连线，便于在检查器中继续编辑。
 */

import React from 'react';
import { ArrowRight, X } from 'lucide-react';
import type { ModelSpec, ModelSpecRelation } from '../../api/ontologyModeling';
import { DERIVATION_OPTIONS, cardinalityLabel, derivationMeta, relationDerivation } from './ontologyModelSpec';

export interface ModelingRelationTableProps {
  model: ModelSpec;
  selection: { kind: 'entity' | 'relation'; code: string } | null;
  onSelect: (selection: { kind: 'relation'; code: string }) => void;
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

const ModelingRelationTable: React.FC<ModelingRelationTableProps> = ({ model, selection, onSelect, onClose }) => {
  const [filter, setFilter] = React.useState<string>('all');
  const entityName = (code: string): string => model.entities.find(entity => entity.entityCode === code)?.name ?? code;
  const counts = new Map<string, number>();
  model.relations.forEach(relation => {
    const derivation = relationDerivation(relation);
    counts.set(derivation, (counts.get(derivation) ?? 0) + 1);
  });
  const visibleRelations = filter === 'all' ? model.relations : model.relations.filter(relation => relationDerivation(relation) === filter);

  return (
    <section className="om-relations">
      <div className="om-relations__head">
        <span className="om-relations__title">关系明细（{model.relations.length}）</span>
        <span className="om-relations__hint">点击行可选中画布连线；基数与证据来自 ModelSpec</span>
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
          全部 {model.relations.length}
        </button>
        {DERIVATION_OPTIONS.map(option => (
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
        {visibleRelations.length === 0 ? (
          <div className="om-empty-hint">{model.relations.length === 0 ? '还没有关系。可从实体卡片右侧把手拖到目标实体建立关系。' : '该推导方式下暂无关系。'}</div>
        ) : (
          <table className="om-relations__table">
            <thead>
              <tr>
                <th style={{ width: '26%' }}>业务关系</th>
                <th style={{ width: '26%' }}>起点 → 终点</th>
                <th style={{ width: '10%' }}>基数</th>
                <th style={{ width: '14%' }}>推导方式</th>
                <th>推导来源</th>
              </tr>
            </thead>
            <tbody>
              {visibleRelations.map(relation => {
                const derivation = relationDerivation(relation);
                const meta = derivationMeta(derivation);
                const selected = selection?.kind === 'relation' && selection.code === relation.relationCode;
                return (
                  <tr
                    key={relation.relationCode}
                    className={selected ? 'om-relations__row--active' : ''}
                    onClick={() => onSelect({ kind: 'relation', code: relation.relationCode })}
                  >
                    <td>
                      <div className="om-relations__name">{relation.name || relation.relationCode}</div>
                      <div className="om-relations__code">{relation.relationCode}</div>
                      {relation.inverseOf && <div className="om-relations__code">↔ {relation.inverseOf}</div>}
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
                    </td>
                    <td className="om-relations__evidence" title={evidenceText(relation)}>
                      {evidenceText(relation)}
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
