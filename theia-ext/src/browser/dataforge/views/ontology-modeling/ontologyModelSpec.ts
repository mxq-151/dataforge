/** BusinessModel v2 前端展示与归一化辅助（纯函数）。 */
import type { BusinessModel, Entity, EntityKind, Relation, AttributeRole, AttributeSemanticType, Domain } from '../../api/ontologyModeling';

export const MODEL_SPEC_VERSION = 'business-model/v2';
export const NO_DOMAIN_KEY = '__none__';
export const DOMAIN_COLORS = ['#4dabf7', '#f783ac', '#ffd43b', '#69db7c', '#b197fc', '#ff922b', '#38d9a9', '#e599f7'];

export const emptyModelSpec = (): BusinessModel => ({
  schemaVersion: 'business-model/v2',
  meta: {
    modelKey: '',
    blueprintRevision: 1,
    stats: { tables: 0, columns: 0, ignoredTables: 0, ignoredColumns: 0, entities: 0, attributes: 0, relations: 0, openQuestions: 0 },
    relationLedger: { ignoredCandidates: [], openQuestionCandidates: [] },
    tableLedger: { carrierOverrides: [] }
  },
  domains: [],
  entities: [],
  relations: [],
  tableMappings: [],
  openQuestions: []
});

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const text = (source: Record<string, unknown>, key: string): string =>
  typeof source[key] === 'string' ? (source[key] as string).trim() : '';

export const isBusinessModelV2 = (raw: unknown): boolean => asObject(raw).schemaVersion === MODEL_SPEC_VERSION;

/** 收敛后端/本地草稿的 v2 模型形状（仅做防御性字段补齐，不做业务改写）。 */
export function normalizeModelSpec(raw: unknown): BusinessModel {
  const root = asObject(raw);
  if (!root || Object.keys(root).length === 0) return emptyModelSpec();
  if (root.schemaVersion && root.schemaVersion !== MODEL_SPEC_VERSION) {
    // 旧 v1 模型：交由上层展示只读/拒绝；这里返回空模型避免界面渲染崩溃。
    return emptyModelSpec();
  }
  const base = emptyModelSpec();
  const entities = asArray(root.entities).map(item => {
    const node = asObject(item);
    return {
      ...(node as unknown as Entity),
      code: text(node, 'code') || text(node, 'entityCode'),
      name: text(node, 'name') || text(node, 'code'),
      kind: (text(node, 'kind') || 'subject') as EntityKind,
      domainCode: text(node, 'domainCode'),
      grain: text(node, 'grain'),
      attributes: asArray(node.attributes).map(attr => {
        const a = asObject(attr);
        const code = text(a, 'code') || text(a, 'attributeCode');
        return {
          ...(a as unknown as BusinessModel['entities'][number]['attributes'][number]),
          code,
          name: text(a, 'name') || code,
          role: (text(a, 'role') || 'dimension') as AttributeRole,
          semanticType: (text(a, 'semanticType') || 'other') as AttributeSemanticType,
          evidence: asArray(a.evidence)
        };
      }),
      evidence: asArray(node.evidence),
      ...(typeof node.identityAttributes === 'undefined' ? {} : { identityAttributes: asArray(node.identityAttributes).map(String) })
    } as Entity;
  });
  return {
    ...base,
    ...root,
    schemaVersion: MODEL_SPEC_VERSION,
    domains: asArray(root.domains) as Domain[],
    entities,
    relations: asArray(root.relations) as Relation[],
    tableMappings: asArray(root.tableMappings) as BusinessModel['tableMappings'],
    openQuestions: asArray(root.openQuestions) as BusinessModel['openQuestions'],
    meta: {
      ...base.meta,
      ...asObject(root.meta),
      modelKey: text(asObject(root.meta), 'modelKey') || base.meta.modelKey,
      blueprintRevision: Number(asObject(root.meta).blueprintRevision) || 1,
      stats: { ...base.meta.stats, ...asObject(asObject(root.meta).stats) },
      relationLedger: {
        ignoredCandidates: asArray(asObject(asObject(root.meta).relationLedger).ignoredCandidates),
        openQuestionCandidates: asArray(asObject(asObject(root.meta).relationLedger).openQuestionCandidates)
      } as BusinessModel['meta']['relationLedger'],
      tableLedger: {
        carrierOverrides: asArray(asObject(asObject(root.meta).tableLedger).carrierOverrides)
      } as BusinessModel['meta']['tableLedger']
    }
  } as BusinessModel;
}

export const entityKindLabel = (kind?: string | null): string => {
  const map: Record<string, string> = { subject: '业务主体', event: '业务过程/事件', reference: '参考数据', detail: '从属明细', aggregate: '汇总数据集' };
  return (kind && map[kind]) || kind || '未分类';
};

export const roleLabel = (role?: string | null): string => {
  const map: Record<string, string> = { key: '标识', dimension: '维度', measure: '度量' };
  return (role && map[role]) || role || '-';
};

export const semanticTypeLabel = (type?: string | null): string => {
  const map: Record<string, string> = {
    identifier: '标识', code: '编码', name: '名称', status: '状态', category: '分类',
    time: '时间', geo: '地理', amount: '金额', quantity: '数量', rate: '比率',
    score: '评分', flag: '标志', text: '文本', reference: '引用', other: '其他'
  };
  return (type && map[type]) || type || '-';
};

export const cardinalityLabel = (cardinality?: string | null): string =>
  ({ one_to_one: '1 : 1', one_to_many: '1 : n', many_to_one: 'n : 1', many_to_many: 'n : m' } as Record<string, string>)[cardinality ?? ''] ?? (cardinality || 'n : 1');

export const tableRoleLabel = (role?: string | null): string =>
  ({ carrier: '业务承载', aggregate: '汇总数据集', ignored: '已忽略' } as Record<string, string>)[role ?? ''] ?? (role || '-');

export const domainColor = (index: number): string => DOMAIN_COLORS[(index >= 0 ? index : 0) % DOMAIN_COLORS.length];

export const primaryDomainOf = (entity: Entity): string => entity.domainCode || NO_DOMAIN_KEY;

export const entityDomainName = (model: BusinessModel, entity: Entity): string =>
  model.domains.find(domain => domain.code === entity.domainCode)?.name || entity.domainCode || '未归属';

export const relationSentence = (relation: Relation): string =>
  `${relation.fromEntity} ${cardinalityLabel(relation.cardinality)} ${relation.toEntity}`;

export const formatAttributeMeta = (attribute: BusinessModel['entities'][number]['attributes'][number]): string => {
  const parts = [roleLabel(attribute.role), semanticTypeLabel(attribute.semanticType)];
  if (attribute.unit) parts.push(attribute.unit);
  if (attribute.aggregation && attribute.aggregation !== 'none') parts.push(`聚合:${attribute.aggregation}`);
  if (attribute.additivity && attribute.additivity !== 'unknown') parts.push(`可加性:${attribute.additivity}`);
  return parts.join(' · ');
};
