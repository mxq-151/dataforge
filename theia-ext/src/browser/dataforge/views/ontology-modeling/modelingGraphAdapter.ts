/**
 * 画布展示适配层：把 BusinessModel v2 投影为原 ModelingCanvas 使用的只读视图模型与布局辅助。
 * 仅用于图展示，不参与业务语义、校验或持久化；持久化的唯一事实源仍是 BusinessModel v2。
 */
import type { BusinessModel, EntityKind } from '../../api/ontologyModeling';

export type LegacyEntityKind = 'master' | 'event' | 'reference' | 'relationship';

export interface CanvasAttribute {
  attributeCode: string;
  name: string;
  role?: 'natural_key' | 'descriptor' | 'measure' | null;
  valueDomain?: unknown;
}

export interface CanvasEnumIndividual {
  code: string;
  label: string;
  terminal?: boolean;
}

export interface CanvasEntity {
  entityCode: string;
  name: string;
  entityKind: LegacyEntityKind;
  domainCodes: string[];
  description?: string;
  representedBy: string[];
  naturalKey: string[];
  attributes: CanvasAttribute[];
  enumIndividuals?: CanvasEnumIndividual[];
  derivationKind?: string;
  entityNature?: string;
  subClassOf?: string[];
  abstract?: boolean;
}

export interface CanvasRelation {
  relationCode: string;
  fromEntity: string;
  toEntity: string;
  name: string;
  cardinality: string;
  fromRole?: string;
  toRole?: string;
  optional?: boolean;
  derivationKind?: string;
  evidence: unknown[];
  inverseOf?: string;
}

export interface CanvasValidationIssue {
  code: string;
  severity: string;
  path?: string;
  message: string;
  entityCode?: string | null;
  relationCode?: string | null;
}

export interface CanvasModel {
  domains: Array<{ domainCode: string; name: string }>;
  entities: CanvasEntity[];
  relations: CanvasRelation[];
}

export const ENTITY_NODE_WIDTH = 250;
export const ENTITY_NODE_HEIGHT = 172;
export const DOMAIN_COLORS = ['#4dabf7', '#f783ac', '#ffd43b', '#69db7c', '#b197fc', '#ff922b', '#38d9a9', '#e599f7'];
export const NO_DOMAIN_KEY = '__none__';

const LEGACY_KIND: Record<EntityKind, LegacyEntityKind> = {
  subject: 'master',
  event: 'event',
  reference: 'reference',
  detail: 'relationship',
  aggregate: 'event'
};

export function domainColor(index: number): string {
  return DOMAIN_COLORS[(index >= 0 ? index : 0) % DOMAIN_COLORS.length];
}

export function toCanvasModel(model: BusinessModel): CanvasModel {
  const tablesByEntity = new Map<string, string[]>();
  for (const mapping of model.tableMappings ?? []) {
    if (mapping.role === 'ignored') continue;
    for (const code of mapping.entityCodes ?? []) {
      const list = tablesByEntity.get(code) ?? [];
      list.push(mapping.tableName || mapping.tableAssetId.split('/').pop() || mapping.tableAssetId);
      tablesByEntity.set(code, list);
    }
  }
  const entities: CanvasEntity[] = (model.entities ?? []).map(entity => {
    const enumIndividuals: CanvasEnumIndividual[] = [];
    for (const attribute of entity.attributes ?? []) {
      const values = attribute.valueDomain?.values ?? [];
      if (values.length > 0) {
        for (const value of values.slice(0, 8)) {
          if (!enumIndividuals.some(item => item.code === value.code)) {
            enumIndividuals.push({ code: value.code, label: value.label || value.code, ...(value.terminal ? { terminal: true } : {}) });
          }
        }
        break;
      }
    }
    return {
      entityCode: entity.code,
      name: entity.name,
      entityKind: LEGACY_KIND[entity.kind] ?? 'event',
      domainCodes: entity.domainCode ? [entity.domainCode] : [],
      ...(entity.definition ? { description: entity.definition } : {}),
      representedBy: tablesByEntity.get(entity.code) ?? [],
      naturalKey: [...(entity.identityAttributes ?? [])],
      attributes: (entity.attributes ?? []).map(attribute => ({
        attributeCode: attribute.code,
        name: attribute.name,
        role: attribute.role === 'key' ? 'natural_key' : attribute.role === 'measure' ? 'measure' : 'descriptor',
        ...(attribute.valueDomain ? { valueDomain: attribute.valueDomain } : {})
      })),
      ...(enumIndividuals.length > 0 ? { enumIndividuals } : {}),
      entityNature: 'physical',
      subClassOf: []
    };
  });
  const relations: CanvasRelation[] = (model.relations ?? []).map(relation => ({
    relationCode: relation.code,
    fromEntity: relation.fromEntity,
    toEntity: relation.toEntity,
    name: relation.name,
    cardinality: relation.cardinality,
    ...(relation.fromRole ? { fromRole: relation.fromRole } : {}),
    ...(relation.toRole ? { toRole: relation.toRole } : {}),
    optional: relation.optional,
    derivationKind: (relation.bindings ?? []).some(binding => binding.type === 'declared_fk') ? 'declared_fk' : 'business_inference',
    evidence: relation.evidence ?? []
  }));
  return {
    domains: (model.domains ?? []).map(domain => ({ domainCode: domain.code, name: domain.name })),
    entities,
    relations
  };
}

export const entityKindLabel = (kind?: string | null): string =>
  ({ master: '主数据', event: '事件', reference: '参考', relationship: '关联' } as Record<string, string>)[kind ?? ''] ?? '未分类';

export const entityNatureLabel = (nature?: string | null): string =>
  ({ physical: '物理概念', derived: '派生概念', enumerated: '枚举概念', role: '角色概念', abstract: '抽象概念' } as Record<string, string>)[nature ?? ''] ?? '物理概念';

export const DERIVATION_OPTIONS = [
  { value: 'declared_fk', label: '声明外键', short: '外键', color: '#4d9cf7' },
  { value: 'identity_merge', label: '身份归并', short: '归并', color: '#c26bf0' },
  { value: 'aggregation', label: '聚合', short: '聚合', color: '#2ec4a6' },
  { value: 'time_split', label: '时间拆分', short: '拆分', color: '#f08c2e' },
  { value: 'value_enum', label: '取值分类', short: '枚举', color: '#f0659b' },
  { value: 'geo_rollup', label: '地理归属', short: '地理', color: '#8bc34a' },
  { value: 'business_inference', label: '业务推演', short: '推演', color: '#9aa5b1' }
] as const;

export const derivationMeta = (derivation?: string | null): (typeof DERIVATION_OPTIONS)[number] =>
  DERIVATION_OPTIONS.find(option => option.value === derivation) ?? DERIVATION_OPTIONS[DERIVATION_OPTIONS.length - 1];

export const relationDerivation = (relation: CanvasRelation): string =>
  relation.derivationKind ?? (relation.evidence.length > 0 ? 'declared_fk' : 'business_inference');

export const entityNatureOf = (entity: CanvasEntity): string => entity.entityNature ?? 'physical';

export const isDerivedEntity = (entity: CanvasEntity): boolean =>
  (entity.enumIndividuals?.length ?? 0) > 0 || (entity.subClassOf?.length ?? 0) > 0 || Boolean(entity.derivationKind);

export const cardinalityLabel = (cardinality?: string | null): string =>
  ({ one_to_one: '1 : 1', one_to_many: '1 : n', many_to_one: 'n : 1', many_to_many: 'n : m' } as Record<string, string>)[cardinality ?? ''] ?? (cardinality || 'n : 1');

export const primaryDomainOf = (entity: CanvasEntity): string => entity.domainCodes[0] ?? NO_DOMAIN_KEY;

export interface RelationPair {
  relation: CanvasRelation;
  inverse?: CanvasRelation;
}

export function uniqueRelationPairs(model: CanvasModel): RelationPair[] {
  // v2 只存单向规范关系，不再需要合并 inverse 副本
  return model.relations.map(relation => ({ relation }));
}

export interface RadialLayoutOptions {
  nodeWidth: number;
  nodeHeight: number;
  firstRadius: number;
  ringGap: number;
  padding?: number;
  edgeGap?: number;
  maxRings?: number;
}

export interface RadialLayoutResult {
  positions: Record<string, { x: number; y: number }>;
  centerCode: string | null;
  degrees: Record<string, number>;
  depths: Record<string, number>;
  width: number;
  height: number;
}

/** 中心发散环布局：度数最高的实体居中，其余按 BFS 层级与业务域角序分布成环。 */
export function radialLayout(model: CanvasModel, options: RadialLayoutOptions): RadialLayoutResult {
  const { nodeWidth, nodeHeight, firstRadius, ringGap, maxRings = 3 } = options;
  const padding = options.padding ?? 48;
  const edgeGap = options.edgeGap ?? 28;
  const entities = [...model.entities];
  const positions: Record<string, { x: number; y: number }> = {};
  if (entities.length === 0) {
    return { positions, centerCode: null, degrees: {}, depths: {}, width: 0, height: 0 };
  }
  const entityByCode = new Map(entities.map(entity => [entity.entityCode, entity] as const));
  const adjacency = new Map<string, Set<string>>();
  const degrees = new Map<string, number>();
  const addEdge = (from: string, to: string): void => {
    if (!entityByCode.has(from) || !entityByCode.has(to) || from === to) return;
    if (!adjacency.has(from)) adjacency.set(from, new Set());
    if (!adjacency.has(to)) adjacency.set(to, new Set());
    adjacency.get(from)?.add(to);
    adjacency.get(to)?.add(from);
    degrees.set(from, (degrees.get(from) ?? 0) + 1);
    degrees.set(to, (degrees.get(to) ?? 0) + 1);
  };
  uniqueRelationPairs(model).forEach(({ relation }) => addEdge(relation.fromEntity, relation.toEntity));

  const domainSizes = new Map<string, number>();
  for (const entity of entities) {
    const key = primaryDomainOf(entity);
    domainSizes.set(key, (domainSizes.get(key) ?? 0) + 1);
  }
  const center = [...entities].sort((left, right) => {
    const degreeDiff = (degrees.get(right.entityCode) ?? 0) - (degrees.get(left.entityCode) ?? 0);
    if (degreeDiff !== 0) return degreeDiff;
    const sizeDiff = (domainSizes.get(primaryDomainOf(right)) ?? 0) - (domainSizes.get(primaryDomainOf(left)) ?? 0);
    return sizeDiff !== 0 ? sizeDiff : left.name.localeCompare(right.name);
  })[0];
  const centerCode = center.entityCode;

  const depths = new Map<string, number>([[centerCode, 0]]);
  const queue = [centerCode];
  for (let index = 0; index < queue.length; index += 1) {
    const code = queue[index];
    adjacency.get(code)?.forEach(next => {
      if (!depths.has(next)) {
        depths.set(next, (depths.get(code) ?? 0) + 1);
        queue.push(next);
      }
    });
  }
  const maxDepth = Math.max(0, ...depths.values());
  for (const entity of entities) {
    if (!depths.has(entity.entityCode)) depths.set(entity.entityCode, maxDepth + 1);
  }

  const declaredOrder = model.domains.map(domain => domain.domainCode);
  const domainAngles = new Map<string, number>();
  const sortedDomains = [...domainSizes.keys()].sort((left, right) => {
    const li = declaredOrder.indexOf(left);
    const ri = declaredOrder.indexOf(right);
    const rank = (code: string, idx: number): number => (code === NO_DOMAIN_KEY ? 9999 : idx < 0 ? 999 : idx);
    return rank(left, li) - rank(right, ri) || left.localeCompare(right);
  });
  let cursor = -Math.PI / 2;
  for (const key of sortedDomains) {
    const size = domainSizes.get(key) ?? 0;
    const span = (size / entities.length) * Math.PI * 2;
    domainAngles.set(key, cursor + span / 2);
    cursor += span;
  }

  const centers = new Map<string, { x: number; y: number }>([[centerCode, { x: 0, y: 0 }]]);
  const kindRank: Record<string, number> = { master: 0, event: 1, relationship: 2, reference: 3 };
  const ringOf = (code: string): number => Math.min(depths.get(code) ?? maxRings, maxRings);
  for (let ring = 1; ring <= maxRings; ring += 1) {
    const ringEntities = entities
      .filter(entity => ringOf(entity.entityCode) === ring)
      .sort((left, right) => {
        const angleDiff = (domainAngles.get(primaryDomainOf(left)) ?? 0) - (domainAngles.get(primaryDomainOf(right)) ?? 0);
        if (angleDiff !== 0) return angleDiff;
        const rankDiff = (kindRank[left.entityKind] ?? 3) - (kindRank[right.entityKind] ?? 3);
        return rankDiff !== 0 ? rankDiff : left.name.localeCompare(right.name);
      });
    if (ringEntities.length === 0) continue;
    const capacityRadius = (ringEntities.length * (nodeWidth + edgeGap)) / (Math.PI * 2);
    const radius = Math.max(firstRadius + (ring - 1) * ringGap, capacityRadius);
    let sinSum = 0;
    let cosSum = 0;
    ringEntities.forEach((entity, index) => {
      const slot = -Math.PI / 2 + ((index + 0.5) / ringEntities.length) * Math.PI * 2;
      const delta = (domainAngles.get(primaryDomainOf(entity)) ?? 0) - slot;
      sinSum += Math.sin(delta);
      cosSum += Math.cos(delta);
    });
    const offset = sinSum === 0 && cosSum === 0 ? 0 : Math.atan2(sinSum, cosSum);
    ringEntities.forEach((entity, index) => {
      const angle = -Math.PI / 2 + ((index + 0.5) / ringEntities.length) * Math.PI * 2 + offset;
      centers.set(entity.entityCode, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    });
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const entity of entities) {
    const point = centers.get(entity.entityCode) ?? { x: 0, y: 0 };
    minX = Math.min(minX, point.x - nodeWidth / 2);
    minY = Math.min(minY, point.y - nodeHeight / 2);
    maxX = Math.max(maxX, point.x + nodeWidth / 2);
    maxY = Math.max(maxY, point.y + nodeHeight / 2);
  }
  const shiftX = padding - minX;
  const shiftY = padding - minY;
  for (const entity of entities) {
    const point = centers.get(entity.entityCode) ?? { x: 0, y: 0 };
    positions[entity.entityCode] = {
      x: point.x - nodeWidth / 2 + shiftX,
      y: point.y - nodeHeight / 2 + shiftY
    };
  }
  return {
    positions,
    centerCode,
    degrees: Object.fromEntries(degrees),
    depths: Object.fromEntries(depths),
    width: maxX - minX + padding * 2,
    height: maxY - minY + padding * 2
  };
}

export const CANVAS_RADIAL_OPTIONS: RadialLayoutOptions = {
  nodeWidth: ENTITY_NODE_WIDTH,
  nodeHeight: 190,
  firstRadius: 260,
  ringGap: 130,
  padding: 24,
  edgeGap: 16,
  maxRings: 2
};
