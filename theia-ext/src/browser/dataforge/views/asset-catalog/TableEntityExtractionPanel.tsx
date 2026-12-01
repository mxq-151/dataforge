/**
 * TableEntityExtractionPanel — 「数据资产」页表详情右侧的实体关系抽取。
 *
 * 以表为粒度：
 * - 业务实体：只保留 representedBy 命中当前表的 BusinessEntity，属性只列锚定到本表字段的项；
 * - 业务关系：只保留物理证据落在当前表的 BusinessRelation（外键约束表）。
 *
 * 「Agent 抽取」由前端驱动 agentkit 中专用的 `er-extractor`（kit: entity-extract）：
 * 把本表字段/主键/外键交给 agent，拿回结构化草稿并在右侧预览；用户勾选确认后才提交后端，
 * 提交成功再刷新本体结果。agent 不直接写本体。
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, GitBranch, Link2, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import { businessModelApi } from '../../api/businessModel';
import type {
  BusinessEntityAttributeVO,
  BusinessEntityVO,
  BusinessRelationVO,
  EntityExtractionRelationPayload,
  EntityExtractionSubmitPayload
} from '../../api/businessModel';
import { getApiHost } from '../../api/index';
import { useAuth } from '../../contexts/AuthContext';
import { runEntityExtraction, validateExtractionForSubmit } from '../../services/entityExtraction';
import type {
  EntityExtractionResult,
  ExtractedEntity,
  ExtractedRelation,
  ExtractionField,
  PhysicalForeignKey,
  RelatedTableDomains
} from '../../services/entityExtraction';
import { normalizeDomainCodes } from '../../services/entityExtractionModel';
import { leafOf } from './ontologyAssetModel';

const LIST_LIMIT = 200;

const STATUS_LABEL: Record<string, string> = {
  draft: '草稿',
  published: '已发布',
  active: '生效',
  deleted: '已删除'
};

const CARDINALITY_LABEL: Record<string, string> = {
  one_to_one: '1 : 1',
  one_to_many: '1 : n',
  many_to_one: 'n : 1',
  many_to_many: 'n : m'
};

const ATTRIBUTE_ROLE_LABEL: Record<string, string> = {
  natural_key: '自然键',
  descriptor: '描述',
  measure: '度量'
};

const ENTITY_KIND_LABEL: Record<string, string> = {
  master: '主数据',
  event: '事件',
  reference: '参考',
  relationship: '关联'
};

const entityKindLabel = (kind?: string | null): string => (kind ? ENTITY_KIND_LABEL[kind] || kind : '未分类');

const statusLabel = (code: string): string => STATUS_LABEL[code] || code;
const cardinalityLabel = (code: string): string => CARDINALITY_LABEL[code] || code;
const roleLabel = (code?: string | null): string => (code ? ATTRIBUTE_ROLE_LABEL[code] || code : '');
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 字段资产 id → 列名（`table:cluster/db/tbl/col` → `col`）。 */
const fieldLeaf = (assetId: string): string => assetId.split('/').pop() || leafOf(assetId);

const belongsToTable = (ref: string, tableAssetId: string): boolean =>
  ref === tableAssetId || ref.startsWith(`${tableAssetId}/`);

interface TableEntityExtractionPanelProps {
  tableAssetId: string;
  tableName: string;
  db?: string;
  /** 当前表字段（含资产 id / 主键 / 外键），作为抽取上下文与提交时的字段锚点。 */
  fields: ExtractionField[];
  /** 本次抽取表的业务域（belongsToBusinessDomain / payload.businessDomains）。 */
  domains: string[];
  /** 外键目标表的业务域，随提示词交给 agent，并用于校验 domainCodes。 */
  relatedTables: RelatedTableDomains[];
  /** 表名（小写，不含库）→ 承载表资产与业务域，用于解析占位实体。 */
  tableInfoByName: Record<string, { assetId: string; domains: string[] }>;
  /** 本表物理外键，提交前用于逐列校验证据。 */
  foreignKeys: PhysicalForeignKey[];
}

interface ExtractionPreview {
  runId: string;
  result: EntityExtractionResult;
}

const TableEntityExtractionPanel: React.FC<TableEntityExtractionPanelProps> = ({
  tableAssetId,
  tableName,
  db,
  fields,
  domains,
  relatedTables,
  tableInfoByName,
  foreignKeys
}) => {
  const { user } = useAuth();
  const [entities, setEntities] = useState<BusinessEntityVO[]>([]);
  const [relations, setRelations] = useState<BusinessRelationVO[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [extracting, setExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExtractionPreview | null>(null);
  const [excludedEntities, setExcludedEntities] = useState<string[]>([]);
  const [excludedRelations, setExcludedRelations] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [entityRes, relationRes] = await Promise.all([
        businessModelApi.pageEntities({ size: LIST_LIMIT }),
        businessModelApi.pageRelations({ size: LIST_LIMIT })
      ]);
      const tableEntities = (entityRes.data.records || []).filter(entity =>
        entity.representedBy.some(ref => belongsToTable(ref, tableAssetId))
      );
      const entityCodes = new Set(tableEntities.map(entity => entity.entityCode));
      const tableRelations = (relationRes.data.records || []).filter(
        relation =>
          relation.evidence.some(item => belongsToTable(item.tableAssetId, tableAssetId)) ||
          entityCodes.has(relation.fromEntity) ||
          entityCodes.has(relation.toEntity)
      );
      setEntities(tableEntities);
      setRelations(tableRelations);
      setLoaded(true);
    } catch (err) {
      setEntities([]);
      setRelations([]);
      setLoaded(true);
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [tableAssetId]);

  useEffect(() => {
    setLoaded(false);
    setPreview(null);
    setExtractError(null);
    setSubmitError(null);
    setSubmitMessage(null);
    load();
  }, [load]);

  /** 本表字段对应的实体属性：右侧只解释「这张表」的字段，其他表的锚点不展开。 */
  const attributesByEntity = useMemo(() => {
    const map = new Map<string, BusinessEntityAttributeVO[]>();
    entities.forEach(entity => {
      map.set(
        entity.entityCode,
        entity.attributes.filter(attribute => belongsToTable(attribute.sourceFieldId, tableAssetId))
      );
    });
    return map;
  }, [entities, tableAssetId]);

  const fieldByName = useMemo(() => new Map(fields.map(field => [field.name, field])), [fields]);

  /** agent 只允许从上下文给出的业务域中选择；未知域直接丢弃，避免后端 400。 */
  const allowedDomains = useMemo(
    () => new Set([...domains, ...relatedTables.flatMap(table => table.domains)]),
    [domains, relatedTables]
  );

  /** 占位实体按外键目标表名解析承载表；解析不到时置空（后端允许）。 */
  const resolveEntityTableId = useCallback(
    (entity: ExtractedEntity): string | null => {
      if (!entity.provisional) {
        return tableAssetId;
      }
      const byCode = tableInfoByName[entity.entityCode.toLowerCase()];
      const byName = tableInfoByName[entity.name.toLowerCase()];
      return byCode?.assetId || byName?.assetId || null;
    },
    [tableAssetId, tableInfoByName]
  );

  const domainsOfTable = useCallback(
    (assetId: string | null): string[] => {
      if (!assetId) {
        return [];
      }
      if (assetId === tableAssetId) {
        return domains;
      }
      const entry = Object.values(tableInfoByName).find(info => info.assetId === assetId);
      return entry?.domains || [];
    },
    [domains, tableAssetId, tableInfoByName]
  );

  const entityDomains = useCallback(
    (entity: ExtractedEntity, tableId: string | null): string[] =>
      normalizeDomainCodes([
        ...domainsOfTable(tableId),
        ...entity.domainCodes.filter(code => allowedDomains.has(code))
      ]),
    [allowedDomains, domainsOfTable]
  );

  const startExtraction = async (): Promise<void> => {
    setExtracting(true);
    setExtractError(null);
    setSubmitError(null);
    setSubmitMessage(null);
    const runId = `ex_${Date.now().toString(36)}`;
    // 与抽取工作区约定一致：~/{backend_host}/{user_name}/extract/{runId}/
    const host = getApiHost().replace(/^https?:\/\//i, '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
    const username = user?.username || 'anonymous';
    const workspace = `~/${host}/${username}/extract/${runId}/`;
    try {
      const result = await runEntityExtraction({
        tableAssetId,
        tableName,
        db,
        fields,
        runId,
        workspace,
        domains,
        relatedTables,
        foreignKeys
      });
      if (result.entities.length === 0 && result.relations.length === 0) {
        setPreview(null);
        setExtractError('agent 未抽取到实体或关系，请检查字段注释与外键后重试');
        return;
      }
      setPreview({ runId, result });
      setExcludedEntities([]);
      setExcludedRelations([]);
    } catch (err) {
      setExtractError(errorMessage(err));
    } finally {
      setExtracting(false);
    }
  };

  const toggle = (
    code: string,
    excluded: string[],
    setExcluded: React.Dispatch<React.SetStateAction<string[]>>
  ): void => {
    setExcluded(excluded.includes(code) ? excluded.filter(item => item !== code) : [...excluded, code]);
  };

  const previewEntities = preview
    ? preview.result.entities.filter(entity => !excludedEntities.includes(entity.entityCode))
    : [];
  const previewRelations = preview
    ? preview.result.relations.filter(relation => !excludedRelations.includes(relation.relationCode))
    : [];

  const submitPreview = async (): Promise<void> => {
    if (!preview) {
      return;
    }
    if (previewEntities.length === 0 && previewRelations.length === 0) {
      setSubmitError('请至少保留一个实体或关系');
      return;
    }

    // 占位实体承载表按外键目标表解析；解析不到允许为空（后端只要求占位实体不挂本表）。
    const resolvedEntities = new Map<string, { tableId: string | null; domains: string[] }>();
    previewEntities.forEach(entity => {
      const tableId = resolveEntityTableId(entity);
      resolvedEntities.set(entity.entityCode, { tableId, domains: entityDomains(entity, tableId) });
    });

    const relationDomains = (relation: ExtractedRelation): string[] =>
      normalizeDomainCodes([
        ...(resolvedEntities.get(relation.fromEntity)?.domains || []),
        ...(resolvedEntities.get(relation.toEntity)?.domains || []),
        ...domains,
        ...relation.domainCodes.filter(code => allowedDomains.has(code))
      ]);

    const issues = validateExtractionForSubmit({
      tableAssetId,
      entities: previewEntities.map(entity => ({
        entityCode: entity.entityCode,
        entityKind: entity.entityKind,
        provisional: entity.provisional,
        tableAssetId: resolvedEntities.get(entity.entityCode)?.tableId ?? null,
        attributes: entity.attributes.map(attribute => ({ sourceFieldName: attribute.sourceFieldName }))
      })),
      relations: previewRelations.map(relation => ({
        relationCode: relation.relationCode,
        fromEntity: relation.fromEntity,
        toEntity: relation.toEntity,
        evidence: relation.evidence.map(item => ({ tableAssetId, ...item }))
      })),
      foreignKeys
    });
    if (issues.length > 0) {
      setSubmitError(issues.join('；'));
      return;
    }

    const provisionalCodes = new Set(
      preview.result.entities.filter(entity => entity.provisional).map(entity => entity.entityCode)
    );
    const payload: EntityExtractionSubmitPayload = {
      runId: preview.runId,
      tableAssetId,
      entities: previewEntities.map(entity => {
        const resolved = resolvedEntities.get(entity.entityCode)!;
        return {
          entityCode: entity.entityCode,
          name: entity.name,
          description: entity.description,
          grain: entity.grain,
          naturalKey: entity.naturalKey,
          provisional: entity.provisional,
          tableAssetId: resolved.tableId,
          entityKind: entity.entityKind,
          domainCodes: resolved.domains,
          attributes: entity.attributes.flatMap(attribute => {
            const field = fieldByName.get(attribute.sourceFieldName);
            if (!field) {
              return [];
            }
            return [{
              attributeCode: attribute.attributeCode,
              name: attribute.name,
              sourceFieldId: field.assetId,
              role: attribute.role,
              required: attribute.required
            }];
          })
        };
      }),
      relations: previewRelations.map(relation => ({
        relationCode: relation.relationCode,
        name: relation.name,
        description: relation.description,
        fromEntity: relation.fromEntity,
        toEntity: relation.toEntity,
        cardinality: relation.cardinality,
        fromRole: relation.fromRole,
        toRole: relation.toRole,
        optional: relation.optional,
        confidence: relation.confidence,
        provisional: provisionalCodes.has(relation.fromEntity) || provisionalCodes.has(relation.toEntity),
        domainCodes: relationDomains(relation),
        evidence: relation.evidence.map(item => ({
          tableAssetId,
          constraintName: item.constraintName,
          fromColumns: item.fromColumns,
          toColumns: item.toColumns
        }))
      }))
    };
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await businessModelApi.submitEntityExtraction(payload);
      if (res.code !== 200) {
        throw new Error(res.message || '提交失败');
      }
      setSubmitMessage(
        `已提交 ${payload.entities.length} 个实体、${payload.relations.length} 条关系（runId: ${preview.runId}）`
      );
      setPreview(null);
      await load();
    } catch (err) {
      setSubmitError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="teer">
      <div className="teer__header">
        <h3 className="teer__title">
          <GitBranch size={14} />
          实体关系抽取
        </h3>
        <span className="teer__stat">{loaded ? `实体 ${entities.length} · 关系 ${relations.length}` : '—'}</span>
        <span className="teer__spacer" />
        <button className="ontology-panel__btn" onClick={load} disabled={loading || submitting} title="刷新抽取结果">
          <RefreshCw size={12} className={loading ? 'ontology-panel__spin' : ''} />
        </button>
        <button
          className="teer__agent-btn"
          onClick={() => void startExtraction()}
          disabled={extracting || submitting || fields.length === 0}
          title="调用 agentkit 的 er-extractor：基于当前表字段与外键生成草稿，确认后再提交"
        >
          {extracting ? <Loader2 size={12} className="ontology-panel__spin" /> : <Sparkles size={12} />}
          {extracting ? '抽取中...' : 'Agent 抽取'}
        </button>
      </div>

      {error && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={12} />
          <span>抽取结果读取失败：{error}</span>
        </div>
      )}

      {extractError && (
        <div className="ontology-panel__notice ontology-panel__notice--error">
          <AlertCircle size={12} />
          <span>{extractError}</span>
        </div>
      )}

      {submitMessage && (
        <div className="ontology-panel__notice">
          <Check size={12} />
          <span>{submitMessage}</span>
        </div>
      )}

      {preview && (
        <div className="teer__preview">
          <div className="teer__preview-head">
            <span className="teer__preview-title">抽取结果（确认后提交）</span>
            <span className="teer__muted">runId: {preview.runId}</span>
          </div>

          <div className="ontology-panel__section-title">
            业务实体（已选 {previewEntities.length} / {preview.result.entities.length}）
          </div>
          {preview.result.entities.length === 0 && <div className="teer__muted">未抽取到实体</div>}
          <div className="teer__preview-list">
            {preview.result.entities.map(entity => (
              <label key={entity.entityCode} className="teer__preview-item">
                <input
                  type="checkbox"
                  checked={!excludedEntities.includes(entity.entityCode)}
                  onChange={() => toggle(entity.entityCode, excludedEntities, setExcludedEntities)}
                />
                <span className="teer__entity-name">{entity.name}</span>
                <span className="teer__entity-code">{entity.entityCode}</span>
                <span className="teer__tag">{entityKindLabel(entity.entityKind)}</span>
                {entity.provisional && <span className="teer__tag">待补充</span>}
                <span className="teer__muted">{entity.attributes.length} 个属性</span>
              </label>
            ))}
          </div>

          <div className="ontology-panel__section-title">
            <Link2 size={11} /> 业务关系（已选 {previewRelations.length} / {preview.result.relations.length}）
          </div>
          {preview.result.relations.length === 0 && <div className="teer__muted">未抽取到关系</div>}
          <div className="teer__preview-list">
            {preview.result.relations.map(relation => (
              <label key={relation.relationCode} className="teer__preview-item">
                <input
                  type="checkbox"
                  checked={!excludedRelations.includes(relation.relationCode)}
                  onChange={() => toggle(relation.relationCode, excludedRelations, setExcludedRelations)}
                />
                <span className="teer__entity-name">{relation.name}</span>
                <span className="teer__relation-dir">
                  {relation.fromEntity} → {relation.toEntity}
                </span>
                <span className="teer__tag">{cardinalityLabel(relation.cardinality)}</span>
                {relation.confidence && <span className="teer__muted">{relation.confidence}</span>}
              </label>
            ))}
          </div>

          {submitError && (
            <div className="ontology-panel__notice ontology-panel__notice--error">
              <AlertCircle size={12} />
              <span>{submitError}</span>
            </div>
          )}

          <div className="teer__preview-actions">
            <button
              className="teer__agent-btn"
              onClick={() => void submitPreview()}
              disabled={submitting || (previewEntities.length === 0 && previewRelations.length === 0)}
            >
              {submitting ? <Loader2 size={12} className="ontology-panel__spin" /> : <Check size={12} />}
              {submitting ? '提交中...' : '确认提交'}
            </button>
            <button
              className="ontology-panel__btn teer__cancel"
              onClick={() => setPreview(null)}
              disabled={submitting}
            >
              <X size={12} />
              放弃
            </button>
          </div>
        </div>
      )}

      {!error && loading && !loaded && <div className="teer__muted">抽取结果加载中...</div>}
      {!error && loaded && entities.length === 0 && relations.length === 0 && (
        <div className="teer__empty">
          <GitBranch size={18} />
          <span>这张表还没有抽取结果</span>
          <span className="teer__muted">点「Agent 抽取」由 er-extractor 基于字段与外键生成草稿，确认后提交</span>
        </div>
      )}

      {entities.length > 0 && (
        <>
          <div className="ontology-panel__section-title">业务实体（{entities.length}）</div>
          <div className="teer__entities">
            {entities.map(entity => {
              const attributes = attributesByEntity.get(entity.entityCode) || [];
              return (
                <div key={entity.entityCode} className="teer__entity">
                  <div className="teer__entity-head">
                    <span className="teer__entity-name">{entity.name || entity.entityCode}</span>
                    <span className={`ontology-panel__badge ${entity.status === 'published' ? 'ontology-panel__badge--fact' : ''}`}>
                      {statusLabel(entity.status)}
                    </span>
                    {entity.entityKind && <span className="teer__tag">{entityKindLabel(entity.entityKind)}</span>}
                    <span className="teer__entity-code">{entity.entityCode}</span>
                  </div>
                  {entity.grain && <div className="teer__entity-meta">粒度：{entity.grain}</div>}
                  {attributes.length === 0 ? (
                    <div className="teer__muted">本表字段未作为该实体属性</div>
                  ) : (
                    <ul className="teer__attrs">
                      {attributes.map(attribute => (
                        <li key={attribute.attributeCode}>
                          <span className="teer__attr-field">{fieldLeaf(attribute.sourceFieldId)}</span>
                          <span className="teer__attr-arrow">→</span>
                          <span className="teer__attr-name">{attribute.name || attribute.attributeCode}</span>
                          {roleLabel(attribute.role) && <span className="teer__attr-role">{roleLabel(attribute.role)}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {relations.length > 0 && (
        <>
          <div className="ontology-panel__section-title">
            <Link2 size={11} /> 业务关系（{relations.length}）
          </div>
          <table className="teer__relations">
            <thead>
              <tr>
                <th>关系</th>
                <th>方向</th>
                <th>基数</th>
                <th>证据</th>
              </tr>
            </thead>
            <tbody>
              {relations.map(relation => {
                const evidence = relation.evidence
                  .filter(item => belongsToTable(item.tableAssetId, tableAssetId))
                  .map(item =>
                    item.fromColumns.length > 0 || item.toColumns.length > 0
                      ? `${item.fromColumns.join(',')} → ${item.toColumns.join(',')}`
                      : leafOf(item.tableAssetId)
                  )
                  .join('；');
                return (
                  <tr key={relation.relationCode}>
                    <td>
                      <div>{relation.name || relation.relationCode}</div>
                      <div className="teer__relation-code">{relation.relationCode}</div>
                    </td>
                    <td className="teer__relation-dir">
                      {relation.fromEntity} → {relation.toEntity}
                    </td>
                    <td>{cardinalityLabel(relation.cardinality)}</td>
                    <td title={evidence || undefined}>{evidence || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
};

export default TableEntityExtractionPanel;
