/**
 * 建模检查器：选中实体/关系后的详情编辑，以及未选中时的模型概览与问题清单。
 *
 * 所有修改都直接回写 ModelSpec（工作台负责压撤销栈），不打开弹窗。
 */

import React from 'react';
import { Trash2, Plus, AlertCircle, AlertTriangle, Info, GitBranch, Pencil } from 'lucide-react';
import type {
  AttributeRole,
  Cardinality,
  DdlContext,
  DdlContextTable,
  DerivationKind,
  EntityKind,
  EntityNature,
  ModelSpec,
  ModelSpecAttribute,
  ModelSpecEntity,
  ModelSpecEnumIndividual,
  ModelSpecEvidence,
  ModelSpecRelation,
  ValidationIssue
} from '../../api/ontologyModeling';
import {
  ATTRIBUTE_ROLE_OPTIONS,
  CARDINALITY_OPTIONS,
  DERIVATION_OPTIONS,
  ENTITY_KIND_OPTIONS,
  ENTITY_NATURE_OPTIONS,
  addMissingEntitiesFromContext,
  derivationMeta,
  domainColor,
  entityNatureOf,
  findTable,
  isDerivedEntity,
  normalizeCode,
  relationDerivation,
  uniqueRelationPairs
} from './ontologyModelSpec';
import AttributeValueDomainEditor from './AttributeValueDomainEditor';

type Selection = { kind: 'entity' | 'relation'; code: string } | null;

export interface ModelingInspectorProps {
  model: ModelSpec;
  context: DdlContext | null;
  selection: Selection;
  issues: ValidationIssue[];
  /** 三阶段是否已执行；未执行的阶段指标显示「待生成」而不是 0。 */
  stageProgress?: { entities: boolean; attributes: boolean; relations: boolean };
  onChange: (next: ModelSpec) => void;
  onSelect: (selection: Selection) => void;
  onEditEntity: (entityCode: string) => void;
  onEditRelation: (relationCode: string) => void;
  onDeleteEntity: (entityCode: string) => void;
  onDeleteRelation: (relationCode: string) => void;
}

const fieldLeaf = (assetId?: string): string => (assetId ? assetId.split('/').pop() || assetId : '');

const issueIcon = (severity: string): React.ReactNode => {
  if (severity === 'error' || severity === 'conflict') {
    return <AlertCircle size={13} />;
  }
  if (severity === 'warning') {
    return <AlertTriangle size={13} />;
  }
  return <Info size={13} />;
};

const issueLabel = (severity: string): string =>
  severity === 'error' ? '错误' : severity === 'conflict' ? '冲突' : severity === 'warning' ? '建议' : severity;

const IssueList: React.FC<{
  model: ModelSpec;
  issues: ValidationIssue[];
  onSelect: (selection: Selection) => void;
}> = ({ model, issues, onSelect }) => {
  if (issues.length === 0) {
    return <div className="om-empty-hint">暂无问题</div>;
  }
  return (
    <div className="om-issues">
      {issues.map((issue, index) => (
        <button
          type="button"
          className={`om-issue om-issue--${issue.severity}`}
          key={`${issue.code}-${issue.path}-${index}`}
          onClick={() => {
            const relationMatch = /\/relations\/(\d+)/.exec(issue.path);
            const relation = relationMatch ? model.relations[Number(relationMatch[1])] : undefined;
            if (relation) {
              onSelect({ kind: 'relation', code: relation.relationCode });
              return;
            }
            if (issue.entityCode && model.entities.some(entity => entity.entityCode === issue.entityCode)) {
              onSelect({ kind: 'entity', code: issue.entityCode });
              return;
            }
            const entityMatch = /\/entities\/(\d+)/.exec(issue.path);
            const entity = entityMatch ? model.entities[Number(entityMatch[1])] : undefined;
            onSelect(entity ? { kind: 'entity', code: entity.entityCode } : null);
          }}
          title={issue.path}
        >
          {issueIcon(issue.severity)}
          <span className="om-issue__body">
            <span className="om-issue__meta">
              {issue.code} · {issueLabel(issue.severity)}
            </span>
            <span className="om-issue__message">{issue.message}</span>
          </span>
        </button>
      ))}
    </div>
  );
};

const ModelingInspector: React.FC<ModelingInspectorProps> = ({
  model,
  context,
  selection,
  issues,
  stageProgress = { entities: true, attributes: true, relations: true },
  onChange,
  onSelect,
  onEditEntity,
  onEditRelation,
  onDeleteEntity,
  onDeleteRelation
}) => {
  const [newDomainCode, setNewDomainCode] = React.useState('');
  const [newDomainName, setNewDomainName] = React.useState('');

  const selectedEntity = selection?.kind === 'entity' ? model.entities.find(entity => entity.entityCode === selection.code) : undefined;
  const selectedRelation =
    selection?.kind === 'relation' ? model.relations.find(relation => relation.relationCode === selection.code) : undefined;

  const pairs = React.useMemo(() => uniqueRelationPairs(model), [model]);
  const entityName = React.useCallback(
    (code: string): string => model.entities.find(entity => entity.entityCode === code)?.name ?? code,
    [model.entities]
  );

  const updateEntity = (code: string, patch: Partial<ModelSpecEntity>): void => {
    onChange({
      ...model,
      entities: model.entities.map(entity => (entity.entityCode === code ? { ...entity, ...patch } : entity))
    });
  };

  const updateAttribute = (entityCode: string, attributeCode: string, patch: Partial<ModelSpecAttribute>): void => {
    onChange({
      ...model,
      entities: model.entities.map(entity =>
        entity.entityCode === entityCode
          ? {
              ...entity,
              attributes: entity.attributes.map(attribute =>
                attribute.attributeCode === attributeCode ? { ...attribute, ...patch } : attribute
              )
            }
          : entity
      )
    });
  };

  const removeAttribute = (entityCode: string, attributeCode: string): void => {
    onChange({
      ...model,
      entities: model.entities.map(entity =>
        entity.entityCode === entityCode
          ? {
              ...entity,
              attributes: entity.attributes.filter(attribute => attribute.attributeCode !== attributeCode),
              naturalKey: entity.naturalKey.filter(key => key !== attributeCode)
            }
          : entity
      )
    });
  };

  const updateRelation = (code: string, patch: Partial<ModelSpecRelation>): void => {
    onChange({
      ...model,
      relations: model.relations.map(relation => (relation.relationCode === code ? { ...relation, ...patch } : relation))
    });
  };

  const toggleDomain = (entity: ModelSpecEntity, domainCode: string): void => {
    const exists = entity.domainCodes.indexOf(domainCode) !== -1;
    updateEntity(entity.entityCode, {
      domainCodes: exists ? entity.domainCodes.filter(code => code !== domainCode) : [...entity.domainCodes, domainCode]
    });
  };

  const toggleNaturalKey = (entity: ModelSpecEntity, attributeCode: string): void => {
    const exists = entity.naturalKey.indexOf(attributeCode) !== -1;
    updateEntity(entity.entityCode, {
      naturalKey: exists ? entity.naturalKey.filter(code => code !== attributeCode) : [...entity.naturalKey, attributeCode]
    });
  };

  const toggleSubClassOf = (entity: ModelSpecEntity, parentCode: string): void => {
    const current = entity.subClassOf ?? [];
    const next = current.indexOf(parentCode) !== -1 ? current.filter(code => code !== parentCode) : [...current, parentCode];
    updateEntity(entity.entityCode, { subClassOf: next.length > 0 ? next : undefined });
  };

  const updateEnumIndividual = (
    entity: ModelSpecEntity,
    index: number,
    patch: Partial<ModelSpecEnumIndividual>
  ): void => {
    const individuals = (entity.enumIndividuals ?? []).map((individual, current) =>
      current === index ? { ...individual, ...patch } : individual
    );
    updateEntity(entity.entityCode, { enumIndividuals: individuals });
  };

  const addEnumIndividual = (entity: ModelSpecEntity): void => {
    const individuals = entity.enumIndividuals ?? [];
    const code = `value_${individuals.length + 1}`;
    updateEntity(entity.entityCode, {
      enumIndividuals: [...individuals, { code, label: code }]
    });
  };

  const removeEnumIndividual = (entity: ModelSpecEntity, index: number): void => {
    const individuals = (entity.enumIndividuals ?? []).filter((_, current) => current !== index);
    updateEntity(entity.entityCode, { enumIndividuals: individuals.length > 0 ? individuals : undefined });
  };

  const tablesOfEntity = (entity: ModelSpecEntity): DdlContextTable[] =>
    entity.representedBy.map(tableId => findTable(context, tableId)).filter((table): table is DdlContextTable => Boolean(table));

  const availableFields = (entity: ModelSpecEntity): Array<{ assetId: string; label: string }> => {
    const existing = new Set(entity.attributes.map(attribute => attribute.attributeCode));
    return tablesOfEntity(entity).flatMap(table =>
      table.columns
        .filter(column => !existing.has(normalizeCode(column.name, 'field')))
        .map(column => ({
          assetId: column.fieldAssetId,
          label: `${table.tableName}.${column.name}${column.comment ? ` · ${column.comment}` : ''}`
        }))
    );
  };

  const addAttribute = (entity: ModelSpecEntity, fieldAssetId: string): void => {
    if (!fieldAssetId) {
      return;
    }
    const table = tablesOfEntity(entity).find(item => fieldAssetId.startsWith(item.tableAssetId));
    const column = table?.columns.find(item => item.fieldAssetId === fieldAssetId);
    const attributeCode = normalizeCode(column?.name ?? fieldLeaf(fieldAssetId), 'field');
    if (entity.attributes.some(attribute => attribute.attributeCode === attributeCode)) {
      return;
    }
    onChange({
      ...model,
      entities: model.entities.map(item =>
        item.entityCode === entity.entityCode
          ? {
              ...item,
              attributes: [
                ...item.attributes,
                {
                  attributeCode,
                  name: column?.comment?.trim() || column?.name || attributeCode,
                  sourceFieldId: fieldAssetId,
                  ...(column?.primaryKey ? { role: 'natural_key' as AttributeRole } : {}),
                  required: column ? !column.nullable : false
                }
              ]
            }
          : item
      )
    });
  };

  const tableOptions = (entity: ModelSpecEntity): Array<{ id: string; label: string }> => {
    const chosen = new Set(entity.representedBy);
    const options: Array<{ id: string; label: string }> = [];
    for (const table of context?.tables ?? []) {
      if (!chosen.has(table.tableAssetId)) {
        options.push({
          id: table.tableAssetId,
          label: table.tableComment ? `${table.tableName} · ${table.tableComment}` : table.tableName
        });
      }
    }
    for (const table of context?.referencedTables ?? []) {
      if (!chosen.has(table.tableAssetId)) {
        options.push({ id: table.tableAssetId, label: `${table.tableName}（外部引用）` });
      }
    }
    return options;
  };

  const addRepresentedBy = (entity: ModelSpecEntity, tableId: string): void => {
    if (!tableId) {
      return;
    }
    updateEntity(entity.entityCode, {
      representedBy: entity.representedBy.indexOf(tableId) === -1 ? [...entity.representedBy, tableId] : entity.representedBy
    });
  };

  const removeRepresentedBy = (entity: ModelSpecEntity, tableId: string): void => {
    updateEntity(entity.entityCode, { representedBy: entity.representedBy.filter(code => code !== tableId) });
  };

  const parseColumns = (value: string): string[] =>
    value
      .split(',')
      .map(item => item.trim())
      .filter(Boolean);

  const updateEvidence = (
    relation: ModelSpecRelation,
    index: number,
    patch: Partial<ModelSpecEvidence>
  ): void => {
    updateRelation(relation.relationCode, {
      evidence: relation.evidence.map((evidence, current) =>
        current === index ? { ...evidence, ...patch } : evidence
      )
    });
  };

  const removeEvidence = (relation: ModelSpecRelation, index: number): void => {
    updateRelation(relation.relationCode, {
      evidence: relation.evidence.filter((_, current) => current !== index)
    });
  };

  const addEvidence = (relation: ModelSpecRelation): void => {
    const table = context?.tables?.[0];
    if (!table) {
      return;
    }
    updateRelation(relation.relationCode, {
      evidence: [
        ...relation.evidence,
        { tableAssetId: table.tableAssetId, constraintName: '', fromColumns: [], toColumns: [] }
      ]
    });
  };

  const createDomain = (): void => {
    const code = normalizeCode(newDomainCode, '');
    if (!code || model.domains.some(domain => domain.domainCode === code)) {
      return;
    }
    onChange({
      ...model,
      domains: [...model.domains, { domainCode: code, name: newDomainName.trim() || code }]
    });
    setNewDomainCode('');
    setNewDomainName('');
  };

  const issuesForEntity = (code: string): ValidationIssue[] => {
    const index = model.entities.findIndex(entity => entity.entityCode === code);
    return issues.filter(issue => issue.entityCode === code || issue.path.startsWith(`/entities/${index}/`));
  };

  const renderOverview = (): React.ReactNode => {
    const natureCounts = ENTITY_NATURE_OPTIONS.map(option => ({
      ...option,
      count: model.entities.filter(entity => entityNatureOf(entity) === option.value).length
    }));
    const derivationCounts = DERIVATION_OPTIONS.map(option => ({
      ...option,
      count: pairs.filter(({ relation }) => relationDerivation(relation) === option.value).length
    }));
    const individualCount = model.entities.reduce((sum, entity) => sum + (entity.enumIndividuals?.length ?? 0), 0);
    const declaredCount = pairs.filter(({ relation }) => relationDerivation(relation) === 'declared_fk').length;
    const derivedCount = pairs.length - declaredCount;
    const hierarchyCount = model.entities.reduce((sum, entity) => sum + (entity.subClassOf?.length ?? 0), 0);
    const domainStats = model.domains.map((domain, index) => {
      const members = model.entities.filter(entity => entity.domainCodes.indexOf(domain.domainCode) !== -1);
      return {
        ...domain,
        color: domainColor(index),
        count: members.length,
        members: members.map(entity => entity.name || entity.entityCode).join(' / ')
      };
    });
    const noDomainCount = model.entities.filter(entity => entity.domainCodes.length === 0).length;
    const entityByCode = new Map(model.entities.map(entity => [entity.entityCode, entity] as const));
    const childrenOf = new Map<string, string[]>();
    const hierarchyCodes = new Set<string>();
    model.entities.forEach(entity => {
      const parents = (entity.subClassOf ?? []).filter(code => entityByCode.has(code));
      if (parents.length === 0) {
        return;
      }
      hierarchyCodes.add(entity.entityCode);
      parents.forEach(parent => {
        hierarchyCodes.add(parent);
        childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), entity.entityCode]);
      });
    });
    const hierarchyRoots = [...hierarchyCodes].filter(
      code => !(entityByCode.get(code)?.subClassOf ?? []).some(parent => hierarchyCodes.has(parent))
    );
    const renderHierarchy = (code: string, depth: number, seen: Set<string>): React.ReactNode => {
      if (seen.has(code)) {
        return null;
      }
      const entity = entityByCode.get(code);
      if (!entity) {
        return null;
      }
      const nextSeen = new Set(seen).add(code);
      return (
        <React.Fragment key={`${code}-${depth}`}>
          <div className="om-tree__row" style={{ paddingLeft: depth * 14 }}>
            <span className="om-tree__mark">{depth === 0 ? '●' : '└'}</span>
            <span className={`om-tree__chip om-tree__chip--${entityNatureOf(entity)}`}>{entity.name || entity.entityCode}</span>
            <span className="om-tree__code">{entity.entityCode}</span>
          </div>
          {(childrenOf.get(code) ?? []).map(child => renderHierarchy(child, depth + 1, nextSeen))}
        </React.Fragment>
      );
    };
    const enumEntities = model.entities.filter(entity => (entity.enumIndividuals?.length ?? 0) > 0);
    return (
    <div className="om-inspector__section">
      <div className="om-inspector__title">模型概览</div>
      <div className="om-stats">
        <div className="om-stat">
          <span className="om-stat__value">{model.entities.length}</span>
          <span className="om-stat__label">实体</span>
        </div>
        <div className="om-stat" title={`共 ${model.relations.length} 条记录，互为反向的成对关系已合并`}>
          <span className="om-stat__value">{stageProgress.relations ? pairs.length : '—'}</span>
          <span className="om-stat__label">关系组{stageProgress.relations ? '' : '（待生成）'}</span>
        </div>
        <div className="om-stat">
          <span className="om-stat__value">{model.domains.length}</span>
          <span className="om-stat__label">业务域</span>
        </div>
        <div className="om-stat">
          <span className="om-stat__value">{individualCount}</span>
          <span className="om-stat__label">枚举个体</span>
        </div>
        <div className="om-stat">
          <span className="om-stat__value">{hierarchyCount}</span>
          <span className="om-stat__label">层级关系</span>
        </div>
        <div className="om-stat">
          <span className="om-stat__value">{issues.length}</span>
          <span className="om-stat__label">待处理</span>
        </div>
      </div>
      <div className="om-inspector__subtitle">业务域分布</div>
      <div className="om-domain-list">
        {domainStats.length === 0 && <div className="om-empty-hint">还没有业务域</div>}
        {domainStats.map(domain => (
          <div className="om-domain-row" key={domain.domainCode} title={domain.members || '暂无成员'}>
            <i style={{ background: domain.color }} />
            <span className="om-domain-row__name">{domain.name || domain.domainCode}</span>
            <span className="om-domain-row__count">{domain.count}</span>
          </div>
        ))}
        {noDomainCount > 0 && (
          <div className="om-domain-row" title="尚未归属业务域的概念">
            <i style={{ background: '#64748b' }} />
            <span className="om-domain-row__name">未归属</span>
            <span className="om-domain-row__count">{noDomainCount}</span>
          </div>
        )}
      </div>
      <div className="om-inspector__hint" style={{ marginTop: 4 }}>
        同一概念可归属多个域，这里按成员计；画布按主业务域着色，同域节点尽量相邻。
      </div>
      <div className="om-inspector__subtitle">生成进度</div>
      <div className="om-chips">
        <span className={`om-chip ${stageProgress.entities ? 'om-chip--active' : ''}`}>
          实体类 {stageProgress.entities ? '已生成' : '待生成'}
        </span>
        <span className={`om-chip ${stageProgress.attributes ? 'om-chip--active' : ''}`}>
          属性 {stageProgress.attributes ? '已生成' : '待生成'}
        </span>
        <span className={`om-chip ${stageProgress.relations ? 'om-chip--active' : ''}`}>
          关系 {stageProgress.relations ? '已生成' : '待生成'}
        </span>
      </div>
      <div className="om-inspector__subtitle">概念覆盖</div>
      <div className="om-chips">
        {natureCounts.map(item => (
          <span className="om-chip" key={item.value} title={item.hint}>
            {item.label} {item.count}
          </span>
        ))}
        <span className="om-chip" title="派生自物理表的概念数量">
          派生概念 {model.entities.filter(isDerivedEntity).length}
        </span>
        <span className="om-chip" title="枚举概念中的个体总数">
          枚举个体 {stageProgress.attributes || individualCount > 0 ? individualCount : '待属性阶段'}
        </span>
      </div>
      {hierarchyRoots.length > 0 && (
        <>
          <div className="om-inspector__subtitle">概念层级</div>
          <div className="om-tree">{hierarchyRoots.map(code => renderHierarchy(code, 0, new Set()))}</div>
        </>
      )}
      {enumEntities.length > 0 && (
        <>
          <div className="om-inspector__subtitle">枚举个体</div>
          <div className="om-enum-list">
            {enumEntities.map(entity => {
              const individuals = entity.enumIndividuals ?? [];
              const active = individuals.filter(individual => !individual.terminal);
              const terminal = individuals.filter(individual => individual.terminal);
              return (
                <div className="om-enum-item" key={entity.entityCode}>
                  <div className="om-enum-item__head">
                    <span className="om-enum-item__name">{entity.name || entity.entityCode}</span>
                    <span className="om-enum-item__count">{individuals.length} 个</span>
                  </div>
                  <div className="om-enum-item__values">
                    {active.map(individual => (
                      <span
                        className="om-enum-chip"
                        key={`${entity.entityCode}-${individual.code}`}
                        title={individual.code}
                      >
                        {individual.label}
                      </span>
                    ))}
                    {active.length === 0 && terminal.length > 0 && <span className="om-empty-hint">全部为终态</span>}
                  </div>
                  {terminal.length > 0 && (
                    <div className="om-enum-item__terminal">
                      <span className="om-enum-item__terminal-label">终态</span>
                      <div className="om-enum-item__values">
                        {terminal.map(individual => (
                          <span
                            className="om-enum-chip om-enum-chip--terminal"
                            key={`${entity.entityCode}-${individual.code}`}
                            title={individual.code}
                          >
                            {individual.label}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
      <div className="om-inspector__subtitle">关系统计</div>
      {stageProgress.relations ? (
        <>
          <div className="om-chips">
            {derivationCounts.map(item => (
              <span className="om-chip" key={item.value} title={item.hint} style={{ borderColor: `${item.color}66` }}>
                {item.label} {item.count}
              </span>
            ))}
          </div>
          <div className="om-inspector__hint">
            共 {pairs.length} 组业务关系（{model.relations.length} 条记录，含反向）：声明外键 {declaredCount} 组，推导 {derivedCount} 组。
          </div>
        </>
      ) : (
        <div className="om-inspector__hint">
          关系与六类推导（声明外键 / 身份归并 / 聚合 / 时间拆分 / 取值分类 / 地理归属 / 业务推演）将在第 3 阶段（关系）生成，当前尚未执行。
        </div>
      )}
      <div className="om-inspector__hint">点击画布上的实体或连线查看详情；拖右侧把手指向另一实体可建立关系。</div>
      <div className="om-inspector__subtitle">待处理</div>
      <IssueList model={model} issues={issues} onSelect={onSelect} />
    </div>
    );
  };

  const renderEntity = (entity: ModelSpecEntity): React.ReactNode => {
    const fields = availableFields(entity);
    const entityIssues = issuesForEntity(entity.entityCode);
    const blockingCount = entityIssues.filter(issue => issue.severity === 'error' || issue.severity === 'conflict').length;
    const relatedPairs = pairs.filter(
      ({ relation, inverse }) =>
        relation.fromEntity === entity.entityCode ||
        relation.toEntity === entity.entityCode ||
        inverse?.fromEntity === entity.entityCode ||
        inverse?.toEntity === entity.entityCode
    );
    return (
      <div className="om-inspector__section">
        <div className="om-inspector__title-row">
          <span className="om-inspector__title">{entity.name || entity.entityCode}</span>
          {blockingCount > 0 && (
            <span className="om-issue-flag" title="该节点存在阻断问题，请在下方「本实体待处理」中逐条处理">
              <AlertTriangle size={12} />
              {blockingCount} 个阻断，请及时处理
            </span>
          )}
          <button
            type="button"
            className="om-icon-btn"
            title="编辑节点"
            onClick={() => onEditEntity(entity.entityCode)}
          >
            <Pencil size={14} />
          </button>
          <button
            type="button"
            className="om-icon-btn om-icon-btn--danger"
            title="删除实体"
            onClick={() => onDeleteEntity(entity.entityCode)}
          >
            <Trash2 size={14} />
          </button>
        </div>
        <div className="om-field">
          <label className="om-field__label">名称</label>
          <input
            className="om-input"
            value={entity.name}
            onChange={event => updateEntity(entity.entityCode, { name: event.target.value })}
          />
        </div>
        <div className="om-field">
          <label className="om-field__label">编码</label>
          <input className="om-input om-input--readonly" value={entity.entityCode} readOnly />
        </div>
        <div className="om-field">
          <label className="om-field__label">种类</label>
          <select
            className="om-input"
            value={entity.entityKind ?? 'event'}
            onChange={event => updateEntity(entity.entityCode, { entityKind: event.target.value as EntityKind })}
          >
            {ENTITY_KIND_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>
                {option.label} · {option.hint}
              </option>
            ))}
          </select>
        </div>
        <div className="om-field">
          <label className="om-field__label">概念本质</label>
          <select
            className="om-input"
            value={entityNatureOf(entity)}
            onChange={event => updateEntity(entity.entityCode, { entityNature: event.target.value as EntityNature })}
          >
            {ENTITY_NATURE_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>
                {option.label} · {option.hint}
              </option>
            ))}
          </select>
          <label className="om-checkbox" style={{ marginTop: 6 }}>
            <input
              type="checkbox"
              checked={entity.abstract === true}
              onChange={event => updateEntity(entity.entityCode, { abstract: event.target.checked || undefined })}
            />
            抽象概念（不直接实例化）
          </label>
        </div>
        <div className="om-field">
          <label className="om-field__label">推导方式</label>
          <select
            className="om-input"
            value={entity.derivationKind ?? ''}
            onChange={event =>
              updateEntity(entity.entityCode, {
                derivationKind: (event.target.value || undefined) as DerivationKind | undefined
              })
            }
          >
            <option value="">不设置（物理概念）</option>
            {DERIVATION_OPTIONS.map(option => (
              <option key={option.value} value={option.value}>
                {option.label} · {option.hint}
              </option>
            ))}
          </select>
          <input
            className="om-input"
            style={{ marginTop: 6 }}
            placeholder="推导口径，例如：按稳定业务标识跨记录归并"
            value={entity.derivationNote ?? ''}
            onChange={event => updateEntity(entity.entityCode, { derivationNote: event.target.value || undefined })}
          />
        </div>
        <div className="om-field">
          <label className="om-field__label">父概念（子类 / 角色层级）</label>
          <div className="om-chips">
            {model.entities.filter(candidate => candidate.entityCode !== entity.entityCode).length === 0 && (
              <span className="om-empty-hint">还没有其他概念</span>
            )}
            {model.entities
              .filter(candidate => candidate.entityCode !== entity.entityCode)
              .map(candidate => (
                <button
                  type="button"
                  key={candidate.entityCode}
                  className={`om-chip ${(entity.subClassOf ?? []).indexOf(candidate.entityCode) !== -1 ? 'om-chip--active' : ''}`}
                  onClick={() => toggleSubClassOf(entity, candidate.entityCode)}
                >
                  {candidate.name || candidate.entityCode}
                </button>
              ))}
          </div>
        </div>
        {(entityNatureOf(entity) === 'enumerated' || (entity.enumIndividuals?.length ?? 0) > 0) && (
          <div className="om-field">
            <div className="om-field__label-row">
              <label className="om-field__label">枚举个体（{entity.enumIndividuals?.length ?? 0}）</label>
              <button type="button" className="om-btn om-btn--small" onClick={() => addEnumIndividual(entity)}>
                <Plus size={12} /> 添加
              </button>
            </div>
            <div className="om-attr-list">
              {(entity.enumIndividuals ?? []).length === 0 && <div className="om-empty-hint">暂无个体</div>}
              {(entity.enumIndividuals ?? []).map((individual, index) => (
                <div className="om-attr-row" key={`${individual.code}-${index}`}>
                  <div className="om-attr-row__main">
                    <input
                      className="om-input om-input--mini"
                      value={individual.code}
                      placeholder="个体编码"
                      onChange={event => updateEnumIndividual(entity, index, { code: event.target.value })}
                    />
                    <input
                      className="om-input om-input--mini"
                      value={individual.label}
                      placeholder="中文名"
                      onChange={event => updateEnumIndividual(entity, index, { label: event.target.value })}
                    />
                  </div>
                  <div className="om-attr-row__meta">
                    <label className="om-checkbox" title="终态">
                      <input
                        type="checkbox"
                        checked={individual.terminal === true}
                        onChange={event => updateEnumIndividual(entity, index, { terminal: event.target.checked || undefined })}
                      />
                      终态
                    </label>
                    <button
                      type="button"
                      className="om-icon-btn om-icon-btn--danger"
                      title="删除个体"
                      onClick={() => removeEnumIndividual(entity, index)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="om-field">
          <label className="om-field__label">粒度</label>
          <input
            className="om-input"
            placeholder="描述该实体的业务粒度（一行/一个个体代表什么）"
            value={entity.grain ?? ''}
            onChange={event => updateEntity(entity.entityCode, { grain: event.target.value })}
          />
        </div>
        <div className="om-field">
          <label className="om-field__label">描述</label>
          <textarea
            className="om-input om-textarea"
            rows={2}
            value={entity.description ?? ''}
            onChange={event => updateEntity(entity.entityCode, { description: event.target.value })}
          />
        </div>
        <div className="om-field">
          <label className="om-field__label">业务域</label>
          <div className="om-chips">
            {model.domains.length === 0 && <span className="om-empty-hint">还没有业务域</span>}
            {model.domains.map(domain => (
              <button
                type="button"
                key={domain.domainCode}
                className={`om-chip ${entity.domainCodes.indexOf(domain.domainCode) !== -1 ? 'om-chip--active' : ''}`}
                onClick={() => toggleDomain(entity, domain.domainCode)}
              >
                {domain.name || domain.domainCode}
              </button>
            ))}
          </div>
          <div className="om-inline-create">
            <input
              className="om-input om-input--mini"
              placeholder="域编码"
              value={newDomainCode}
              onChange={event => setNewDomainCode(event.target.value)}
            />
            <input
              className="om-input om-input--mini"
              placeholder="域名"
              value={newDomainName}
              onChange={event => setNewDomainName(event.target.value)}
            />
            <button type="button" className="om-btn om-btn--small" onClick={createDomain} disabled={!newDomainCode.trim()}>
              <Plus size={12} /> 新建
            </button>
          </div>
        </div>
        <div className="om-field">
          <label className="om-field__label">承载表（representedBy）</label>
          <div className="om-table-refs">
            {entity.representedBy.length === 0 && <span className="om-empty-hint">未绑定承载表</span>}
            {entity.representedBy.map(tableId => {
              const table = findTable(context, tableId);
              return (
                <span className="om-table-ref" key={tableId} title={tableId}>
                  {table ? table.tableName : fieldLeaf(tableId)}
                  <button
                    type="button"
                    className="om-icon-btn om-icon-btn--danger"
                    title="移除承载表"
                    onClick={() => removeRepresentedBy(entity, tableId)}
                  >
                    <Trash2 size={11} />
                  </button>
                </span>
              );
            })}
          </div>
          {tableOptions(entity).length > 0 && (
            <select
              className="om-input om-input--mini om-add-select"
              style={{ marginTop: 6 }}
              value=""
              onChange={event => {
                addRepresentedBy(entity, event.target.value);
                event.target.value = '';
              }}
            >
              <option value="">＋ 添加承载表</option>
              {tableOptions(entity).map(option => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
          <div className="om-inspector__hint">
            派生概念用 derivationSources 表达来源，通常保持为空；物理实体才声明承载表。
          </div>
        </div>
        <div className="om-field">
          <div className="om-field__label-row">
            <label className="om-field__label">属性（{entity.attributes.length}）</label>
            {fields.length > 0 && (
              <select
                className="om-input om-input--mini om-add-select"
                value=""
                onChange={event => {
                  addAttribute(entity, event.target.value);
                  event.target.value = '';
                }}
              >
                <option value="">＋ 从表字段添加</option>
                {fields.map(field => (
                  <option key={field.assetId} value={field.assetId}>
                    {field.label}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className="om-attr-list">
            {entity.attributes.length === 0 && <div className="om-empty-hint">暂无属性</div>}
            {entity.attributes.map(attribute => (
              <div className="om-attr-row" key={attribute.attributeCode}>
                <div className="om-attr-row__main">
                  <input
                    className="om-input om-input--mini"
                    value={attribute.name}
                    onChange={event => updateAttribute(entity.entityCode, attribute.attributeCode, { name: event.target.value })}
                  />
                  <span className="om-attr-row__source" title={attribute.sourceFieldId}>
                    {fieldLeaf(attribute.sourceFieldId) || '未绑定'}
                  </span>
                </div>
                <div className="om-attr-row__meta">
                  <button
                    type="button"
                    className={`om-star ${entity.naturalKey.indexOf(attribute.attributeCode) !== -1 ? 'om-star--on' : ''}`}
                    title="设为自然键"
                    onClick={() => toggleNaturalKey(entity, attribute.attributeCode)}
                  >
                    ★
                  </button>
                  <select
                    className="om-input om-input--mini"
                    value={attribute.role ?? ''}
                    onChange={event =>
                      updateAttribute(entity.entityCode, attribute.attributeCode, {
                        role: (event.target.value || null) as AttributeRole | null
                      })
                    }
                  >
                    {ATTRIBUTE_ROLE_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <label className="om-checkbox" title="必填">
                    <input
                      type="checkbox"
                      checked={attribute.required === true}
                      onChange={event => updateAttribute(entity.entityCode, attribute.attributeCode, { required: event.target.checked })}
                    />
                    必填
                  </label>
                  <button
                    type="button"
                    className="om-icon-btn om-icon-btn--danger"
                    title="删除属性"
                    onClick={() => removeAttribute(entity.entityCode, attribute.attributeCode)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                <AttributeValueDomainEditor
                  attribute={attribute}
                  onChange={valueDomain => updateAttribute(entity.entityCode, attribute.attributeCode, { valueDomain })}
                />
              </div>
            ))}
          </div>
        </div>
        {relatedPairs.length > 0 && (
          <>
            <div className="om-inspector__subtitle">关联关系（{relatedPairs.length}）</div>
            <div className="om-rel-list">
              {relatedPairs.map(({ relation }) => {
                const outgoing = relation.fromEntity === entity.entityCode;
                const meta = derivationMeta(relationDerivation(relation));
                return (
                  <button
                    type="button"
                    className="om-rel-row"
                    key={relation.relationCode}
                    onClick={() => onSelect({ kind: 'relation', code: relation.relationCode })}
                    title={relation.relationCode}
                  >
                    <span className={`om-rel-row__dir ${outgoing ? 'om-rel-row__dir--out' : 'om-rel-row__dir--in'}`}>
                      {outgoing ? '出' : '入'}
                    </span>
                    <span className="om-rel-row__body">
                      <span className="om-rel-row__name">{relation.name || relation.relationCode}</span>
                      <span className="om-rel-row__meta">
                        {entityName(relation.fromEntity)} → {entityName(relation.toEntity)}
                      </span>
                    </span>
                    <span
                      className="om-rel-row__badge"
                      style={{ color: meta.color, borderColor: `${meta.color}66` }}
                    >
                      {meta.short}
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
        {entityIssues.length > 0 && (
          <>
            <div className="om-inspector__subtitle">本实体待处理</div>
            <IssueList model={model} issues={entityIssues} onSelect={onSelect} />
          </>
        )}
      </div>
    );
  };

  const renderRelation = (relation: ModelSpecRelation): React.ReactNode => {
    const inverseRelation = relation.inverseOf
      ? model.relations.find(candidate => candidate.relationCode === relation.inverseOf)
      : undefined;
    return (
    <div className="om-inspector__section">
      <div className="om-inspector__title-row">
        <span className="om-inspector__title">
          <GitBranch size={14} /> {relation.name || relation.relationCode}
        </span>
        <button
          type="button"
          className="om-icon-btn"
          title="编辑关系"
          onClick={() => onEditRelation(relation.relationCode)}
        >
          <Pencil size={14} />
        </button>
        <button
          type="button"
          className="om-icon-btn om-icon-btn--danger"
          title="删除关系"
          onClick={() => onDeleteRelation(relation.relationCode)}
        >
          <Trash2 size={14} />
        </button>
      </div>
      <div className="om-field">
        <label className="om-field__label">名称</label>
        <input
          className="om-input"
          value={relation.name}
          onChange={event => updateRelation(relation.relationCode, { name: event.target.value })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">编码</label>
        <input className="om-input om-input--readonly" value={relation.relationCode} readOnly />
      </div>
      {inverseRelation && (
        <div className="om-inspector__hint">
          反向关系：
          <button
            type="button"
            className="om-link"
            onClick={() => onSelect({ kind: 'relation', code: inverseRelation.relationCode })}
          >
            {inverseRelation.name || inverseRelation.relationCode}
          </button>
          （画布与关系表已合并显示）
        </div>
      )}
      <div className="om-field">
        <label className="om-field__label">起点实体</label>
        <select
          className="om-input"
          value={relation.fromEntity}
          onChange={event => updateRelation(relation.relationCode, { fromEntity: event.target.value })}
        >
          {model.entities.map(entity => (
            <option key={entity.entityCode} value={entity.entityCode}>
              {entity.name} ({entity.entityCode})
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">终点实体</label>
        <select
          className="om-input"
          value={relation.toEntity}
          onChange={event => updateRelation(relation.relationCode, { toEntity: event.target.value })}
        >
          {model.entities.map(entity => (
            <option key={entity.entityCode} value={entity.entityCode}>
              {entity.name} ({entity.entityCode})
            </option>
          ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">基数</label>
        <select
          className="om-input"
          value={relation.cardinality}
          onChange={event => updateRelation(relation.relationCode, { cardinality: event.target.value as Cardinality })}
        >
          {CARDINALITY_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
        <div className="om-inspector__hint">{cardinalitySentence(relation)}</div>
      </div>
      <div className="om-field">
        <label className="om-field__label">推导方式</label>
        <select
          className="om-input"
          value={relation.derivation ?? ''}
          onChange={event =>
            updateRelation(relation.relationCode, {
              derivation: (event.target.value || undefined) as DerivationKind | undefined
            })
          }
        >
          <option value="">按证据自动推断</option>
          {DERIVATION_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label} · {option.hint}
            </option>
          ))}
        </select>
        <input
          className="om-input"
          style={{ marginTop: 6 }}
          placeholder="说明关系推导依据；无物理外键时不要编造证据"
          value={relation.derivationNote ?? ''}
          onChange={event => updateRelation(relation.relationCode, { derivationNote: event.target.value || undefined })}
        />
      </div>
      <div className="om-field">
        <label className="om-field__label">反向关系</label>
        <select
          className="om-input"
          value={relation.inverseOf ?? ''}
          onChange={event => updateRelation(relation.relationCode, { inverseOf: event.target.value || undefined })}
        >
          <option value="">不设置</option>
          {model.relations
            .filter(candidate => candidate.relationCode !== relation.relationCode)
            .map(candidate => (
              <option key={candidate.relationCode} value={candidate.relationCode}>
                {candidate.name || candidate.relationCode}
              </option>
            ))}
        </select>
      </div>
      <div className="om-field">
        <label className="om-field__label">角色名</label>
        <div className="om-inline">
          <input
            className="om-input om-input--mini"
            placeholder="起点角色"
            value={relation.fromRole ?? ''}
            onChange={event => updateRelation(relation.relationCode, { fromRole: event.target.value })}
          />
          <input
            className="om-input om-input--mini"
            placeholder="终点角色"
            value={relation.toRole ?? ''}
            onChange={event => updateRelation(relation.relationCode, { toRole: event.target.value })}
          />
        </div>
      </div>
      <label className="om-checkbox">
        <input
          type="checkbox"
          checked={relation.optional === true}
          onChange={event => updateRelation(relation.relationCode, { optional: event.target.checked })}
        />
        可选关系
      </label>
      <div className="om-field">
        <div className="om-field__label-row">
          <label className="om-field__label">外键证据</label>
          {(context?.tables?.length ?? 0) > 0 && (
            <button type="button" className="om-btn om-btn--small" onClick={() => addEvidence(relation)}>
              <Plus size={12} /> 添加
            </button>
          )}
        </div>
        {relation.evidence.length === 0 && <div className="om-empty-hint">无外键证据（置信度由后端推导为 inferred）</div>}
        {relation.evidence.map((evidence, index) => (
          <div className="om-evidence om-evidence--edit" key={`${evidence.tableAssetId}-${index}`}>
            <div className="om-inline">
              {context?.tables && context.tables.length > 0 ? (
                <select
                  className="om-input om-input--mini"
                  value={evidence.tableAssetId}
                  onChange={event => updateEvidence(relation, index, { tableAssetId: event.target.value })}
                >
                  {!context.tables.some(table => table.tableAssetId === evidence.tableAssetId) && (
                    <option value={evidence.tableAssetId}>{fieldLeaf(evidence.tableAssetId)}（不在上下文）</option>
                  )}
                  {context.tables.map(table => (
                    <option key={table.tableAssetId} value={table.tableAssetId}>
                      {table.tableName}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="om-input om-input--mini"
                  value={evidence.tableAssetId}
                  placeholder="证据表资产 id"
                  onChange={event => updateEvidence(relation, index, { tableAssetId: event.target.value })}
                />
              )}
              <input
                className="om-input om-input--mini"
                value={evidence.constraintName ?? ''}
                placeholder="约束名（可选）"
                onChange={event =>
                  updateEvidence(relation, index, { constraintName: event.target.value.trim() || undefined })
                }
              />
              <button
                type="button"
                className="om-icon-btn om-icon-btn--danger"
                title="删除证据"
                onClick={() => removeEvidence(relation, index)}
              >
                <Trash2 size={12} />
              </button>
            </div>
            <div className="om-inline" style={{ marginTop: 4 }}>
              <input
                className="om-input om-input--mini"
                value={evidence.fromColumns.join(', ')}
                placeholder="本地列，逗号分隔"
                onChange={event =>
                  updateEvidence(relation, index, { fromColumns: parseColumns(event.target.value) })
                }
              />
              <input
                className="om-input om-input--mini"
                value={evidence.toColumns.join(', ')}
                placeholder="引用列，逗号分隔"
                onChange={event =>
                  updateEvidence(relation, index, { toColumns: parseColumns(event.target.value) })
                }
              />
            </div>
          </div>
        ))}
        <div className="om-inspector__hint">
          证据只填 DDL 中的真实约束名与列名；IDENTITY:/AGG:/TIME_SPLIT: 等推导标记请写到「推导方式/推导说明」。
        </div>
        {relation.confidence && <div className="om-inspector__hint">置信度：{relation.confidence}（后端只读）</div>}
      </div>
    </div>
    );
  };

  return (
    <aside className="om-inspector">
      <div className="om-inspector__head">
        <span>{selectedEntity ? '实体详情' : selectedRelation ? '关系详情' : '详情与待处理'}</span>
      </div>
      <div className="om-inspector__body">
        {selectedEntity ? renderEntity(selectedEntity) : selectedRelation ? renderRelation(selectedRelation) : renderOverview()}
      </div>
      {!selectedEntity && !selectedRelation && (
        <div className="om-inspector__footer">
          <button
            type="button"
            className="om-btn om-btn--small"
            onClick={() => {
              if (!context) {
                return;
              }
              onChange(addMissingEntitiesFromContext(model, context));
            }}
            disabled={!context}
          >
            从表补齐实体
          </button>
        </div>
      )}
    </aside>
  );
};

const cardinalitySentence = (relation: ModelSpecRelation): string => {
  const from = relation.fromEntity;
  const to = relation.toEntity;
  switch (relation.cardinality) {
    case 'one_to_one':
      return `一个${from}对应一个${to}`;
    case 'one_to_many':
      return `一个${from}对应多个${to}`;
    case 'many_to_one':
      return `多个${from}属于一个${to}`;
    case 'many_to_many':
      return `多个${from}与多个${to}关联`;
    default:
      return '';
  }
};

export default ModelingInspector;
