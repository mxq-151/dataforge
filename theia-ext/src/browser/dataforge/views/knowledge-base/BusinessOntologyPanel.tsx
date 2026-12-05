/**
 * 知识库「业务本体」页签（原「实体关系抽取」）：只读展示发布版中的业务实体与业务关系。
 *
 * 数据来自发布版资源清单（GET /api/ontology/v2/publish/assets，唯一发布版读面）：
 * - entityType=BusinessEntity,BusinessRelation,BusinessDomain 一次合并请求，offset 分页累加
 *   （collectPublishedAssets），includePayload=true 内容（{ payload, relations } 包裹）随行带回；
 * - BusinessEntity：实体属性锚定源字段（payload.attributes[].sourceFieldId），承载表走
 *   representedBy 关系；BusinessRelation：两端实体走 fromEntity / toEntity，
 *   物理证据（外键约束）在 payload.evidence；BusinessDomain 只用于域筛选下拉；
 * - VO 构建复用 businessModel 的 toEntityVO/toRelationVO（发布版行 payload 直接送入）。
 *
 * 原页签走 scope=latest 草稿读面（/assets 已随 2026-12 接口收敛下线），现改读发布版：
 * 展示口径为「发布本体后的业务建模资产」，发布动作在发布历史页签完成。本页对资产只读。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, GitBranch, Link2, RefreshCw, Search, Table2 } from 'lucide-react';
import { ontologyApi } from '../../api/ontology';
import type { PublishedAssetVO } from '../../api/ontology';
import { toEntityVO, toRelationVO } from '../../api/businessModel';
import type { BusinessEntityVO, BusinessRelationVO } from '../../api/businessModel';
import { contentOf, collectPublishedAssets, leafOf } from '../asset-catalog/ontologyAssetModel';
import '../asset-catalog/OntologyPanel.css';
import './BusinessOntologyPanel.css';

/** 一个页签一次合并请求拉三类（业务本体），单页 100（后端上限），最多 20 页。 */
const ONTOLOGY_ENTITY_TYPES = 'BusinessEntity,BusinessRelation,BusinessDomain';
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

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

const textOf = (payload: Record<string, unknown>, key: string): string => {
  const value = payload[key];
  return value === null || value === undefined ? '' : String(value);
};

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

/** 发布版 BusinessDomain 行 → 域筛选下拉选项（domainCode + 中文名）。 */
const domainOptionOf = (row: PublishedAssetVO): DomainOption => {
  const { payload } = contentOf({ payload: row.payload ?? {}, relations: null });
  const raw = textOf(payload, 'domainCode') || leafOf(row.assetId);
  const domainCode = raw.startsWith('bdomain:') ? raw.slice('bdomain:'.length) : raw;
  return { domainCode, name: textOf(payload, 'name') };
};

const BusinessOntologyPanel: React.FC = () => {
  const [entities, setEntities] = useState<BusinessEntityVO[]>([]);
  const [relations, setRelations] = useState<BusinessRelationVO[]>([]);
  const [domains, setDomains] = useState<DomainOption[]>([]);
  /** 服务端总数与截断标记（三类合并清单的口径，不受展示筛选影响）。 */
  const [serverTotal, setServerTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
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
      const result = await collectPublishedAssets<PublishedAssetVO>(async (offset, limit) => {
        const res = await ontologyApi.listPublishedAssets({
          entityType: ONTOLOGY_ENTITY_TYPES,
          offset,
          limit,
          includePayload: true
        });
        if (res.code !== 200 || !res.data) {
          throw new Error(`业务本体清单读取失败: HTTP ${res.code}`);
        }
        return { assets: res.data.assets ?? [], total: res.data.total ?? 0 };
      }, { pageSize: PAGE_SIZE, maxPages: MAX_PAGES });
      const entityRows: BusinessEntityVO[] = [];
      const relationRows: BusinessRelationVO[] = [];
      const domainRows: DomainOption[] = [];
      for (const row of result.rows) {
        if (row.entityType === 'BusinessEntity') {
          entityRows.push(toEntityVO(row));
        } else if (row.entityType === 'BusinessRelation') {
          relationRows.push(toRelationVO(row));
        } else if (row.entityType === 'BusinessDomain') {
          domainRows.push(domainOptionOf(row));
        }
      }
      entityRows.sort((left, right) => left.entityCode.localeCompare(right.entityCode));
      relationRows.sort((left, right) => left.relationCode.localeCompare(right.relationCode));
      domainRows.sort((left, right) => left.domainCode.localeCompare(right.domainCode));
      setEntities(entityRows);
      setRelations(relationRows);
      setDomains(domainRows);
      setServerTotal(result.total);
      setTruncated(result.truncated);
      setSelectedCode(prev =>
        prev && entityRows.some(entity => entity.entityCode === prev)
          ? prev
          : entityRows[0]?.entityCode ?? null
      );
    } catch (err) {
      setEntities([]);
      setRelations([]);
      setDomains([]);
      setServerTotal(0);
      setTruncated(false);
      setSelectedCode(null);
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /** 关键字 / 业务域客户端过滤（清单一次装载，筛选不重发请求）。 */
  const filteredEntities = useMemo(() => {
    const needle = keyword.trim().toLowerCase();
    return entities.filter(entity => {
      const hitKeyword =
        !needle ||
        [entity.entityCode, entity.name, entity.description]
          .filter((value): value is string => Boolean(value))
          .some(value => value.toLowerCase().includes(needle));
      return hitKeyword && (!domainFilter || entity.domainCode === domainFilter);
    });
  }, [entities, keyword, domainFilter]);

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
            业务本体
          </h3>
          <span className="ontology-panel__stat">业务实体 {entities.length}</span>
          <span className="ontology-panel__stat">业务关系 {relations.length}</span>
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
          <span>业务本体读取失败：{error}</span>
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
                <span>暂无已发布的业务实体，发布业务建模资产后在此查看</span>
              </div>
            )}
            {filteredEntities.map(entity => {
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
                  <span className={`ontology-panel__badge ${entity.status === 'published' ? 'ontology-panel__badge--fact' : ''}`}>
                    {statusLabel(entity.status)}
                  </span>
                </button>
              );
            })}
            {filteredEntities.length === 0 && entities.length > 0 && (
              <div className="entity-relation__cap-note">没有匹配关键字 / 业务域的实体</div>
            )}
            {truncated && (
              <div className="entity-relation__cap-note">
                发布版共 {serverTotal} 个资产，本次最多装载 {MAX_PAGES * PAGE_SIZE} 条，可能缺实体或关系
              </div>
            )}
          </div>
        </div>

        <div className="ontology-panel__detail">
          {!selected && (
            <div className="ontology-panel__detail-empty">从左侧选择业务实体查看本体详情</div>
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
                <div className="entity-relation__muted">暂无已发布属性</div>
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
              {selectedRelations.length === 0 ? (
                <div className="entity-relation__muted">该实体暂无已发布关系</div>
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

export default BusinessOntologyPanel;
