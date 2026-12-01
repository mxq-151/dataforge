/**
 * 知识库「实体关系抽取」页签：只读展示本体抽取出的业务实体与业务关系。
 *
 * 数据来自 v2 资产读面（scope=latest，含草稿）：
 * - BusinessEntity：实体属性锚定源字段（payload.attributes[].sourceFieldId），承载表走 representedBy；
 * - BusinessRelation：两端实体走 fromEntity / toEntity，物理证据（外键约束）在 payload.evidence。
 *
 * 本页不提供编辑动作：抽取结果由后端生成，确认与发布在资产管理/发布历史完成。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, GitBranch, Link2, RefreshCw, Search, Table2 } from 'lucide-react';
import { businessModelApi } from '../../api/businessModel';
import type { BusinessEntityVO, BusinessRelationVO } from '../../api/businessModel';
import { leafOf } from '../asset-catalog/ontologyAssetModel';
import '../asset-catalog/OntologyPanel.css';
import './EntityRelationPanel.css';

/** 单次装载上限（与后端 /assets 单页上限一致）；超出时提示用关键字收窄。 */
const LIST_LIMIT = 200;

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  active: '生效',
  deprecated: '弃用',
  retired: '已退役',
  published: '已发布',
  deleted: '已删除'
};

const CARDINALITY_LABEL: Record<string, string> = {
  one_to_one: '1 : 1',
  one_to_many: '1 : n',
  many_to_one: 'n : 1',
  many_to_many: 'n : m'
};

const CONFIDENCE_LABEL: Record<string, string> = {
  verified: '已核实',
  declared: '声明',
  inferred: '推断'
};

const ATTRIBUTE_ROLE_LABEL: Record<string, string> = {
  natural_key: '自然键',
  descriptor: '描述',
  measure: '度量'
};

interface DomainOption {
  domainCode: string;
  name: string;
}

const statusLabel = (code: string): string => STATUS_LABEL[code] || code;
const cardinalityLabel = (code: string): string => CARDINALITY_LABEL[code] || code;
const confidenceLabel = (code: string): string => CONFIDENCE_LABEL[code] || code;
const attributeRoleLabel = (code?: string | null): string => (code ? ATTRIBUTE_ROLE_LABEL[code] || code : '—');

const textOrDash = (value?: string | null): string => (value && value.trim() ? value : '—');

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 表/字段资产 id → 可读名（表取末段，字段显示 `表.列`）。 */
const fieldLabel = (assetId: string): string => {
  if (!assetId) {
    return '—';
  }
  const body = assetId.includes(':') ? assetId.slice(assetId.indexOf(':') + 1) : assetId;
  const parts = body.split('/');
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  }
  return leafOf(assetId);
};

const EntityRelationPanel: React.FC = () => {
  const [entities, setEntities] = useState<BusinessEntityVO[]>([]);
  const [relations, setRelations] = useState<BusinessRelationVO[]>([]);
  const [entityTotal, setEntityTotal] = useState(0);
  const [relationTotal, setRelationTotal] = useState(0);
  const [domains, setDomains] = useState<DomainOption[]>([]);
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [domainFilter, setDomainFilter] = useState('');
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** 实体编码 → 名称，供关系两端显示。 */
  const entityByCode = useMemo(() => {
    const map = new Map<string, BusinessEntityVO>();
    entities.forEach(entity => map.set(entity.entityCode, entity));
    return map;
  }, [entities]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [entityRes, relationRes] = await Promise.all([
        businessModelApi.pageEntities({
          size: LIST_LIMIT,
          keyword: keyword || undefined,
          domainCode: domainFilter || undefined
        }),
        businessModelApi.pageRelations({ size: LIST_LIMIT })
      ]);
      const entityRows = entityRes.data.records || [];
      setEntities(entityRows);
      setEntityTotal(entityRes.data.total || 0);
      setRelations(relationRes.data.records || []);
      setRelationTotal(relationRes.data.total || 0);
      setSelectedCode(prev =>
        prev && entityRows.some(entity => entity.entityCode === prev)
          ? prev
          : entityRows[0]?.entityCode ?? null
      );
    } catch (err) {
      setEntities([]);
      setRelations([]);
      setEntityTotal(0);
      setRelationTotal(0);
      setSelectedCode(null);
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [keyword, domainFilter]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    businessModelApi
      .pageDomains({ size: 200 })
      .then(res =>
        setDomains(
          (res.data.records || [])
            .filter(row => row.status !== 'retired')
            .map(row => ({ domainCode: row.domainCode, name: row.name }))
        )
      )
      .catch(() => setDomains([]));
  }, []);

  const selected = useMemo(
    () => entities.find(entity => entity.entityCode === selectedCode) || null,
    [entities, selectedCode]
  );

  /** 选中实体参与的关系（起点或终点）。 */
  const selectedRelations = useMemo(() => {
    if (!selected) {
      return [];
    }
    return relations.filter(
      relation => relation.fromEntity === selected.entityCode || relation.toEntity === selected.entityCode
    );
  }, [relations, selected]);

  const applyKeyword = () => {
    setKeyword(keywordDraft.trim());
  };

  const entityNameOf = (code: string): string =>
    code ? entityByCode.get(code)?.name || code : '—';

  return (
    <div className="ontology-panel entity-relation">
      <div className="ontology-panel__header">
        <div className="entity-relation__header-left">
          <h3 className="ontology-panel__title">
            <GitBranch size={14} />
            实体关系抽取
          </h3>
          <span className="ontology-panel__stat">业务实体 {entityTotal}</span>
          <span className="ontology-panel__stat">业务关系 {relationTotal}</span>
        </div>
        <div className="entity-relation__header-right">
          <div className="entity-relation__search">
            <Search size={12} className="entity-relation__search-icon" />
            <input
              className="entity-relation__search-input"
              value={keywordDraft}
              placeholder="搜索实体编码 / 名称"
              spellCheck={false}
              onChange={event => setKeywordDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  applyKeyword();
                }
              }}
            />
            <button type="button" className="ontology-panel__btn" onClick={applyKeyword}>
              搜索
            </button>
          </div>
          <select
            className="entity-relation__select"
            value={domainFilter}
            onChange={event => setDomainFilter(event.target.value)}
            aria-label="业务域筛选"
          >
            <option value="">全部业务域</option>
            {domains.map(domain => (
              <option key={domain.domainCode} value={domain.domainCode}>
                {domain.name ? `${domain.name}（${domain.domainCode}）` : domain.domainCode}
              </option>
            ))}
          </select>
          <button className="ontology-panel__btn" onClick={load} disabled={loading} title="刷新">
            <RefreshCw size={13} className={loading ? 'ontology-panel__spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={13} />
          <span>实体关系读取失败：{error}</span>
          <button type="button" className="ontology-panel__btn" onClick={load}>
            重试
          </button>
        </div>
      )}

      <div className="ontology-panel__content">
        <div className="ontology-panel__tree">
          <div className="ontology-panel__tree-body">
            {loading && entities.length === 0 && <div className="ontology-panel__empty">加载中...</div>}
            {!loading && !error && entities.length === 0 && (
              <div className="ontology-panel__empty">
                <GitBranch size={20} />
                <span>暂无抽取的业务实体，发布业务建模资产后在此查看</span>
              </div>
            )}
            {entities.map(entity => {
              const active = entity.entityCode === selectedCode;
              return (
                <button
                  key={entity.entityCode}
                  type="button"
                  className={`ontology-panel__node entity-relation__entity ${active ? 'ontology-panel__node--active' : ''}`}
                  onClick={() => setSelectedCode(entity.entityCode)}
                >
                  <span className="entity-relation__entity-main">
                    <span className="ontology-panel__node-label">{entity.name || entity.entityCode}</span>
                    <span className="entity-relation__entity-code">{entity.entityCode}</span>
                  </span>
                  <span className={`ontology-panel__badge ${entity.status === 'active' ? 'ontology-panel__badge--fact' : ''}`}>
                    {statusLabel(entity.status)}
                  </span>
                </button>
              );
            })}
            {entityTotal > entities.length && (
              <div className="entity-relation__cap-note">
                共 {entityTotal} 个实体，仅展示前 {entities.length} 个；请用关键字或业务域收窄
              </div>
            )}
          </div>
        </div>

        <div className="ontology-panel__detail">
          {!selected && (
            <div className="ontology-panel__detail-empty">从左侧选择业务实体查看抽取详情</div>
          )}

          {selected && (
            <>
              <h3 className="ontology-panel__detail-title">
                <GitBranch size={15} />
                {selected.name || selected.entityCode}
              </h3>
              <div className="ontology-panel__badges">
                <span className="ontology-panel__badge">{selected.entityCode}</span>
                <span className="ontology-panel__badge ontology-panel__badge--domain">
                  业务域 {textOrDash(selected.domainCode)}
                </span>
                <span className="ontology-panel__badge">状态 {statusLabel(selected.status)}</span>
                {selected.grain && <span className="ontology-panel__badge">粒度 {selected.grain}</span>}
                {selected.deprecated && <span className="ontology-panel__badge ontology-panel__badge--status-deleted">已弃用</span>}
              </div>

              <p className="ontology-panel__description">{textOrDash(selected.description)}</p>

              <div className="ontology-panel__section-title">基础信息</div>
              <div className="entity-relation__info">
                <div className="entity-relation__info-item">
                  <span className="entity-relation__info-key">负责人</span>
                  <span className="entity-relation__info-value">{textOrDash(selected.owner)}</span>
                </div>
                <div className="entity-relation__info-item">
                  <span className="entity-relation__info-key">自然键</span>
                  <span className="entity-relation__info-value">
                    {selected.naturalKey.length > 0 ? selected.naturalKey.join('、') : '—'}
                  </span>
                </div>
              </div>

              <div className="ontology-panel__section-title">
                <Table2 size={12} />
                承载表（{selected.representedBy.length}）
              </div>
              {selected.representedBy.length === 0 ? (
                <div className="entity-relation__muted">尚未锚定承载表</div>
              ) : (
                <div className="ontology-panel__chips">
                  {selected.representedBy.map(tableId => (
                    <span key={tableId} className="ontology-panel__chip entity-relation__chip" title={tableId}>
                      {leafOf(tableId)}
                    </span>
                  ))}
                </div>
              )}

              <div className="ontology-panel__section-title">属性（{selected.attributes.length}）</div>
              {selected.attributes.length === 0 ? (
                <div className="entity-relation__muted">暂无抽取属性</div>
              ) : (
                <table className="entity-relation__table">
                  <thead>
                    <tr>
                      <th>属性编码</th>
                      <th>名称</th>
                      <th>来源字段</th>
                      <th>角色</th>
                      <th>必填</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.attributes.map(attribute => (
                      <tr key={attribute.attributeCode}>
                        <td className="entity-relation__td-code">{attribute.attributeCode}</td>
                        <td>{textOrDash(attribute.name)}</td>
                        <td title={attribute.sourceFieldId || undefined}>{fieldLabel(attribute.sourceFieldId)}</td>
                        <td>{attributeRoleLabel(attribute.role)}</td>
                        <td>{attribute.required ? '是' : '否'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              <div className="ontology-panel__section-title">
                <Link2 size={12} />
                关系（{selectedRelations.length}）
              </div>
              {relationTotal > relations.length && (
                <div className="entity-relation__muted">
                  关系总数 {relationTotal}，当前仅装载前 {relations.length} 条
                </div>
              )}
              {selectedRelations.length === 0 ? (
                <div className="entity-relation__muted">该实体暂无抽取关系</div>
              ) : (
                <table className="entity-relation__table">
                  <thead>
                    <tr>
                      <th>关系</th>
                      <th>方向</th>
                      <th>基数</th>
                      <th>置信度</th>
                      <th>物理证据</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedRelations.map(relation => {
                      const evidence = relation.evidence
                        .map(item =>
                          `${leafOf(item.tableAssetId)}${
                            item.fromColumns.length > 0 || item.toColumns.length > 0
                              ? `（${item.fromColumns.join(',')} → ${item.toColumns.join(',')}）`
                              : ''
                          }`
                        )
                        .join('；');
                      return (
                        <tr key={relation.relationCode}>
                          <td>
                            <div className="entity-relation__relation-name">{relation.name || relation.relationCode}</div>
                            <div className="entity-relation__relation-code">{relation.relationCode}</div>
                          </td>
                          <td>
                            {entityNameOf(relation.fromEntity)} → {entityNameOf(relation.toEntity)}
                          </td>
                          <td>{cardinalityLabel(relation.cardinality)}</td>
                          <td>{relation.confidence ? confidenceLabel(relation.confidence) : '—'}</td>
                          <td title={evidence || undefined}>{evidence || '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default EntityRelationPanel;
