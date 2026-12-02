/**
 * ModelSpec 前端纯函数层：归一化、从表上下文生成初稿、编码与布局。
 *
 * 画布坐标只保存在本地 layout，不写入 ModelSpec（业务契约里不混展示信息）。
 */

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
  ModelSpecDerivationSource,
  ModelSpecDomain,
  ModelSpecEntity,
  ModelSpecEnumIndividual,
  ModelSpecRelation
} from '../../api/ontologyModeling';

export const MODEL_SPEC_VERSION = 'model-spec/v1';

export const ENTITY_NATURE_OPTIONS: Array<{ value: EntityNature; label: string; hint: string }> = [
  { value: 'physical', label: '物理概念', hint: '直接由承载表表达' },
  { value: 'derived', label: '派生概念', hint: '由物理表归并/拆分/推演' },
  { value: 'enumerated', label: '枚举概念', hint: '由枚举列提升，含个体' },
  { value: 'role', label: '角色概念', hint: '交易中承担的角色' },
  { value: 'abstract', label: '抽象概念', hint: '父类，不直接实例化' }
];

export const DERIVATION_OPTIONS: Array<{
  value: DerivationKind;
  label: string;
  short: string;
  color: string;
  hint: string;
}> = [
  { value: 'declared_fk', label: '声明外键', short: '外键', color: '#4d9cf7', hint: 'DDL 外键声明' },
  { value: 'identity_merge', label: '身份归并', short: '归并', color: '#c26bf0', hint: '按业务标识归并要求主体' },
  { value: 'aggregation', label: '聚合', short: '聚合', color: '#2ec4a6', hint: '由明细聚合出上层主体' },
  { value: 'time_split', label: '时间拆分', short: '拆分', color: '#f08c2e', hint: '由时间列拆出履约过程' },
  { value: 'value_enum', label: '取值分类', short: '枚举', color: '#f0659b', hint: '枚举列提升为概念个体' },
  { value: 'geo_rollup', label: '地理归属', short: '地理', color: '#8bc34a', hint: '邮编 / 城市 / 州归属' },
  { value: 'business_inference', label: '业务推演', short: '推演', color: '#9aa5b1', hint: '业务语义推演' }
];

export const ENTITY_KIND_OPTIONS: Array<{ value: EntityKind; label: string; hint: string }> = [
  { value: 'master', label: '主数据', hint: '客户、商品、区域等维度' },
  { value: 'event', label: '事件', hint: '订单、支付、流水等事实' },
  { value: 'reference', label: '参考', hint: '状态码、币种等码表' },
  { value: 'relationship', label: '关联', hint: '桥接、明细等关系表' }
];

export const CARDINALITY_OPTIONS: Array<{ value: Cardinality; label: string; hint: string }> = [
  { value: 'one_to_one', label: '1 : 1', hint: '一对一' },
  { value: 'one_to_many', label: '1 : n', hint: '一对多' },
  { value: 'many_to_one', label: 'n : 1', hint: '多对一' },
  { value: 'many_to_many', label: 'n : m', hint: '多对多' }
];

export const ATTRIBUTE_ROLE_OPTIONS: Array<{ value: AttributeRole | ''; label: string }> = [
  { value: 'natural_key', label: '自然键' },
  { value: 'descriptor', label: '描述' },
  { value: 'measure', label: '度量' },
  { value: '', label: '不设置' }
];

const ENTITY_KIND_SET = new Set<string>(ENTITY_KIND_OPTIONS.map(option => option.value));
const CARDINALITY_SET = new Set<string>(CARDINALITY_OPTIONS.map(option => option.value));
const ATTRIBUTE_ROLE_SET = new Set<string>(['natural_key', 'descriptor', 'measure']);
const ENTITY_NATURE_SET = new Set<string>(ENTITY_NATURE_OPTIONS.map(option => option.value));
const DERIVATION_SET = new Set<string>(DERIVATION_OPTIONS.map(option => option.value));

export const emptyModelSpec = (): ModelSpec => ({
  specVersion: MODEL_SPEC_VERSION,
  domains: [],
  entities: [],
  relations: [],
  terms: [],
  openQuestions: []
});

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const text = (source: Record<string, unknown>, key: string): string =>
  typeof source[key] === 'string' ? (source[key] as string).trim() : '';

const textList = (value: unknown): string[] =>
  asArray(value)
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);

export const normalizeCode = (input: string, fallback = 'item'): string => {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || fallback;
};

const uniqueCode = (base: string, existing: Set<string>): string => {
  if (!existing.has(base)) {
    existing.add(base);
    return base;
  }
  let index = 2;
  while (existing.has(`${base}_${index}`)) {
    index += 1;
  }
  const code = `${base}_${index}`;
  existing.add(code);
  return code;
};

const normalizeAttribute = (raw: unknown): ModelSpecAttribute | null => {
  const node = asObject(raw);
  const attributeCode = text(node, 'attributeCode');
  if (!attributeCode) {
    return null;
  }
  const role = text(node, 'role');
  const sourceFieldId = text(node, 'sourceFieldId');
  return {
    attributeCode,
    name: text(node, 'name') || attributeCode,
    ...(sourceFieldId ? { sourceFieldId } : {}),
    ...(ATTRIBUTE_ROLE_SET.has(role) ? { role: role as AttributeRole } : {}),
    required: node.required === true
  };
};

const uniqueTextList = (value: unknown): string[] => [...new Set(textList(value))];

const normalizeDerivationSource = (raw: unknown): ModelSpecDerivationSource | null => {
  const node = asObject(raw);
  const tableAssetId = text(node, 'tableAssetId');
  const fieldIds = uniqueTextList(node.fieldIds);
  const columns = uniqueTextList(node.columns);
  const note = text(node, 'note');
  if (!tableAssetId && fieldIds.length === 0 && columns.length === 0 && !note) {
    return null;
  }
  return {
    ...(tableAssetId ? { tableAssetId } : {}),
    ...(fieldIds.length > 0 ? { fieldIds } : {}),
    ...(columns.length > 0 ? { columns } : {}),
    ...(note ? { note } : {})
  };
};

const normalizeEnumIndividual = (raw: unknown): ModelSpecEnumIndividual | null => {
  const node = asObject(raw);
  const code = text(node, 'code');
  if (!code) {
    return null;
  }
  const description = text(node, 'description');
  return {
    code,
    label: text(node, 'label') || code,
    ...(description ? { description } : {}),
    ...(node.terminal === true ? { terminal: true } : {})
  };
};

/** 把后端/Agent 的任意 JSON 收敛成画布可直接编辑的 ModelSpec。 */
export function normalizeModelSpec(raw: unknown): ModelSpec {
  const root = asObject(raw);
  const domains: ModelSpecDomain[] = [];
  const domainCodes = new Set<string>();
  for (const item of asArray(root.domains)) {
    const node = asObject(item);
    const domainCode = text(node, 'domainCode');
    if (!domainCode || domainCodes.has(domainCode)) {
      continue;
    }
    domainCodes.add(domainCode);
    domains.push({
      domainCode,
      name: text(node, 'name') || domainCode,
      ...(text(node, 'description') ? { description: text(node, 'description') } : {}),
      ...(text(node, 'owner') ? { owner: text(node, 'owner') } : {})
    });
  }

  const entities: ModelSpecEntity[] = [];
  const entityCodes = new Set<string>();
  for (const item of asArray(root.entities)) {
    const node = asObject(item);
    const entityCode = text(node, 'entityCode');
    if (!entityCode || entityCodes.has(entityCode)) {
      continue;
    }
    entityCodes.add(entityCode);
    const entityKind = text(node, 'entityKind');
    const entityNature = text(node, 'entityNature');
    const derivationKind = text(node, 'derivationKind');
    const derivationNote = text(node, 'derivationNote');
    const attributes = asArray(node.attributes)
      .map(normalizeAttribute)
      .filter((attribute): attribute is ModelSpecAttribute => attribute !== null);
    const enumIndividuals: ModelSpecEnumIndividual[] = [];
    const enumCodes = new Set<string>();
    for (const raw of asArray(node.enumIndividuals)) {
      const individual = normalizeEnumIndividual(raw);
      if (!individual || enumCodes.has(individual.code)) {
        continue;
      }
      enumCodes.add(individual.code);
      enumIndividuals.push(individual);
    }
    const derivationSources = asArray(node.derivationSources)
      .map(normalizeDerivationSource)
      .filter((source): source is ModelSpecDerivationSource => source !== null);
    const subClassOf = uniqueTextList(node.subClassOf).filter(code => code !== entityCode);
    entities.push({
      entityCode,
      name: text(node, 'name') || entityCode,
      ...(ENTITY_KIND_SET.has(entityKind) ? { entityKind: entityKind as EntityKind } : { entityKind: 'event' }),
      ...(text(node, 'description') ? { description: text(node, 'description') } : {}),
      ...(text(node, 'grain') ? { grain: text(node, 'grain') } : {}),
      domainCodes: textList(node.domainCodes),
      representedBy: textList(node.representedBy),
      naturalKey: textList(node.naturalKey),
      attributes,
      ...(ENTITY_NATURE_SET.has(entityNature) ? { entityNature: entityNature as EntityNature } : {}),
      ...(DERIVATION_SET.has(derivationKind) ? { derivationKind: derivationKind as DerivationKind } : {}),
      ...(derivationNote ? { derivationNote } : {}),
      ...(derivationSources.length > 0 ? { derivationSources } : {}),
      ...(node.abstract === true ? { abstract: true } : {}),
      ...(subClassOf.length > 0 ? { subClassOf } : {}),
      ...(enumIndividuals.length > 0 ? { enumIndividuals } : {})
    });
  }

  const relations: ModelSpecRelation[] = [];
  const relationCodes = new Set<string>();
  for (const item of asArray(root.relations)) {
    const node = asObject(item);
    const relationCode = text(node, 'relationCode');
    const fromEntity = text(node, 'fromEntity');
    const toEntity = text(node, 'toEntity');
    if (!relationCode || !fromEntity || !toEntity || relationCodes.has(relationCode)) {
      continue;
    }
    relationCodes.add(relationCode);
    const cardinality = text(node, 'cardinality');
    const derivation = text(node, 'derivation');
    const inverseOf = text(node, 'inverseOf');
    relations.push({
      relationCode,
      name: text(node, 'name') || relationCode,
      fromEntity,
      toEntity,
      cardinality: (CARDINALITY_SET.has(cardinality) ? cardinality : 'many_to_one') as Cardinality,
      ...(text(node, 'fromRole') ? { fromRole: text(node, 'fromRole') } : {}),
      ...(text(node, 'toRole') ? { toRole: text(node, 'toRole') } : {}),
      optional: node.optional === true,
      ...(text(node, 'confidence') ? { confidence: text(node, 'confidence') } : {}),
      domainCodes: textList(node.domainCodes),
      ...(DERIVATION_SET.has(derivation) ? { derivation: derivation as DerivationKind } : {}),
      ...(text(node, 'derivationNote') ? { derivationNote: text(node, 'derivationNote') } : {}),
      ...(inverseOf && inverseOf !== relationCode ? { inverseOf } : {}),
      evidence: asArray(node.evidence)
        .map(evidence => {
          const entry = asObject(evidence);
          const tableAssetId = text(entry, 'tableAssetId');
          const fromColumns = textList(entry.fromColumns);
          const toColumns = textList(entry.toColumns);
          if (!tableAssetId || fromColumns.length === 0) {
            return null;
          }
          return {
            tableAssetId,
            ...(text(entry, 'constraintName') ? { constraintName: text(entry, 'constraintName') } : {}),
            fromColumns,
            toColumns
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    });
  }

  return {
    specVersion: text(root, 'specVersion') || MODEL_SPEC_VERSION,
    domains,
    entities,
    relations,
    terms: asArray(root.terms)
      .map(item => {
        const node = asObject(item);
        const termCode = text(node, 'termCode');
        if (!termCode) {
          return null;
        }
        return {
          termCode,
          canonicalName: text(node, 'canonicalName') || termCode,
          ...(text(node, 'locale') ? { locale: text(node, 'locale') } : {}),
          ...(text(node, 'owner') ? { owner: text(node, 'owner') } : {})
        };
      })
      .filter((term): term is NonNullable<typeof term> => term !== null),
    openQuestions: asArray(root.openQuestions)
      .map(item => {
        const node = asObject(item);
        const question = text(node, 'question');
        if (!question) {
          return null;
        }
        const status = text(node, 'status');
        return {
          question,
          category: text(node, 'category') || 'other',
          blocking: node.blocking === true,
          ...(text(node, 'targetRef') ? { targetRef: text(node, 'targetRef') } : {}),
          ...(status === 'open' || status === 'answered' || status === 'deferred'
            ? { status: status as 'open' | 'answered' | 'deferred' }
            : {})
        };
      })
      .filter((question): question is NonNullable<typeof question> => question !== null),
    ...(root.provenance && typeof root.provenance === 'object' ? { provenance: root.provenance as Record<string, unknown> } : {})
  };
}

/** 从一张已同步表生成实体初稿：注释→名称、表名→编码、主键→自然键、列→属性。 */
export function entityFromTable(table: DdlContextTable, existingCodes: Set<string>): ModelSpecEntity {
  const entityCode = uniqueCode(normalizeCode(table.tableName, 'entity'), existingCodes);
  const primaryColumns = table.columns.filter(column => column.primaryKey);
  const kind: EntityKind =
    table.tableKind === 'fact' || /fact|event|log|order|payment|transaction/i.test(table.tableName) ? 'event' : 'master';
  return {
    entityCode,
    name: table.tableComment?.trim() || table.tableName,
    entityKind: kind,
    description: table.tableComment?.trim() || '',
    grain: '',
    domainCodes: (table.businessDomains ?? []).filter(Boolean),
    representedBy: [table.tableAssetId],
    naturalKey: primaryColumns.map(column => normalizeCode(column.name, 'key')),
    attributes: table.columns.map(column => ({
      attributeCode: normalizeCode(column.name, 'field'),
      name: column.comment?.trim() || column.name,
      sourceFieldId: column.fieldAssetId,
      ...(column.primaryKey ? { role: 'natural_key' as AttributeRole } : {}),
      required: !column.nullable
    }))
  };
}

/** 用 DdlContext 里尚未建模的表补齐实体。 */
export function modelFromContext(context: DdlContext): ModelSpec {
  const spec = emptyModelSpec();
  const domains = new Map<string, ModelSpecDomain>();
  context.existingDomains.forEach(domain => domains.set(domain.domainCode, { ...domain }));
  context.tables.forEach(table => {
    (table.businessDomains ?? []).forEach(code => {
      if (code && !domains.has(code)) {
        domains.set(code, { domainCode: code, name: code });
      }
    });
  });
  spec.domains = [...domains.values()];
  const codes = new Set<string>();
  context.tables.forEach(table => {
    spec.entities.push(entityFromTable(table, codes));
  });
  return spec;
}

export function addMissingEntitiesFromContext(model: ModelSpec, context: DdlContext): ModelSpec {
  const coveredTables = new Set(model.entities.flatMap(entity => entity.representedBy));
  const codes = new Set(model.entities.map(entity => entity.entityCode));
  const domains = new Map(model.domains.map(domain => [domain.domainCode, domain]));
  context.existingDomains.forEach(domain => {
    if (!domains.has(domain.domainCode)) {
      domains.set(domain.domainCode, { ...domain });
    }
  });
  const entities = [...model.entities];
  context.tables.forEach(table => {
    if (coveredTables.has(table.tableAssetId)) {
      return;
    }
    (table.businessDomains ?? []).forEach(code => {
      if (code && !domains.has(code)) {
        domains.set(code, { domainCode: code, name: code });
      }
    });
    entities.push(entityFromTable(table, codes));
  });
  return { ...model, domains: [...domains.values()], entities };
}

export const findTable = (context: DdlContext | null, tableAssetId: string): DdlContextTable | undefined =>
  context?.tables.find(table => table.tableAssetId === tableAssetId);

export const tableLabel = (table: DdlContextTable): string =>
  table.tableComment ? `${table.tableName} · ${table.tableComment}` : table.tableName;

export const entityKindLabel = (kind?: string | null): string =>
  ENTITY_KIND_OPTIONS.find(option => option.value === kind)?.label ?? '未分类';

export const entityNatureLabel = (nature?: string | null): string =>
  ENTITY_NATURE_OPTIONS.find(option => option.value === nature)?.label ?? '物理概念';

export const derivationMeta = (derivation?: string | null): (typeof DERIVATION_OPTIONS)[number] =>
  DERIVATION_OPTIONS.find(option => option.value === derivation) ??
  DERIVATION_OPTIONS[DERIVATION_OPTIONS.length - 1];

export const derivationLabel = (derivation?: string | null): string => derivationMeta(derivation).label;

/** 关系的推导方式：显式优先，其次按证据推断。 */
export const relationDerivation = (relation: ModelSpecRelation): DerivationKind =>
  relation.derivation ?? (relation.evidence.length > 0 ? 'declared_fk' : 'business_inference');

/** 是否为非物理概念。 */
export const isDerivedEntity = (entity: ModelSpecEntity): boolean =>
  (entity.entityNature !== undefined && entity.entityNature !== 'physical') ||
  entity.derivationKind !== undefined ||
  entity.abstract === true ||
  (entity.subClassOf?.length ?? 0) > 0 ||
  (entity.enumIndividuals?.length ?? 0) > 0;

export const entityNatureOf = (entity: ModelSpecEntity): EntityNature => {
  if (entity.entityNature) {
    return entity.entityNature;
  }
  if (entity.abstract === true) {
    return 'abstract';
  }
  if ((entity.subClassOf?.length ?? 0) > 0) {
    return 'role';
  }
  if ((entity.enumIndividuals?.length ?? 0) > 0) {
    return 'enumerated';
  }
  return entity.derivationKind !== undefined ? 'derived' : 'physical';
};

export const cardinalityLabel = (cardinality?: string | null): string =>
  CARDINALITY_OPTIONS.find(option => option.value === cardinality)?.label ?? (cardinality || 'n : 1');

export const relationSentence = (relation: ModelSpecRelation): string => {
  const label = cardinalityLabel(relation.cardinality);
  return `${relation.fromEntity} ${label} ${relation.toEntity}`;
};

/** 画布节点尺寸与域配色（画布、图例、关系表共用，保证语义一致）。 */
export const ENTITY_NODE_WIDTH = 250;
export const ENTITY_NODE_HEIGHT = 172;
export const DOMAIN_COLORS = ['#4dabf7', '#f783ac', '#ffd43b', '#69db7c', '#b197fc', '#ff922b', '#38d9a9', '#e599f7'];

export function domainColor(index: number): string {
  return DOMAIN_COLORS[(index >= 0 ? index : 0) % DOMAIN_COLORS.length];
}

/** 默认布局：先按业务域聚簇，再在簇内按实体种类排版，最后铺成 3 列网格，避免重叠与过度缩放。 */
export function autoLayout(model: ModelSpec): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {};
  const entities = [...model.entities];
  if (entities.length === 0) {
    return positions;
  }

  const domainKey = (entity: ModelSpecEntity): string => entity.domainCodes[0] ?? '__none__';
  const domainCount = new Map<string, number>();
  entities.forEach(entity => {
    const key = domainKey(entity);
    domainCount.set(key, (domainCount.get(key) ?? 0) + 1);
  });
  const kindRank: Record<string, number> = { master: 0, reference: 1, relationship: 2, event: 3 };
  const natureRank: Record<string, number> = { abstract: 0, role: 1, enumerated: 2, derived: 3, physical: 4 };
  const rankOf = (entity: ModelSpecEntity): number =>
    (natureRank[entityNatureOf(entity)] ?? 4) * 10 + (kindRank[entity.entityKind ?? 'event'] ?? 3);

  // 域内聚簇：域大的排前，域内先维度/参考、再关联、最后事件，再按名称稳定排序
  const sorted = entities.sort((left, right) => {
    const leftDomain = domainKey(left);
    const rightDomain = domainKey(right);
    if (leftDomain !== rightDomain) {
      const countDiff = (domainCount.get(rightDomain) ?? 0) - (domainCount.get(leftDomain) ?? 0);
      return countDiff !== 0 ? countDiff : leftDomain.localeCompare(rightDomain);
    }
    const kindDiff = rankOf(left) - rankOf(right);
    return kindDiff !== 0 ? kindDiff : (left.name || left.entityCode).localeCompare(right.name || right.entityCode);
  });

  const columns = Math.min(3, Math.max(2, Math.ceil(Math.sqrt(sorted.length))));
  const columnGap = 340;
  const rowGap = 280;
  const startX = 60;
  const startY = 50;
  sorted.forEach((entity, index) => {
    positions[entity.entityCode] = {
      x: startX + (index % columns) * columnGap,
      y: startY + Math.floor(index / columns) * rowGap
    };
  });
  return positions;
}

/** 校验问题 → 选中对象：优先 entityCode，其次从 path 的 entities[i] 推断。 */
export function selectionFromIssue(
  issue: { entityCode?: string | null; path: string },
  model: ModelSpec
): { kind: 'entity' | 'relation'; code: string } | null {
  if (issue.entityCode) {
    return model.entities.some(entity => entity.entityCode === issue.entityCode) ? { kind: 'entity', code: issue.entityCode } : null;
  }
  const entityMatch = /\/entities\/(\d+)/.exec(issue.path);
  if (entityMatch) {
    const entity = model.entities[Number(entityMatch[1])];
    return entity ? { kind: 'entity', code: entity.entityCode } : null;
  }
  const relationMatch = /\/relations\/(\d+)/.exec(issue.path);
  if (relationMatch) {
    const relation = model.relations[Number(relationMatch[1])];
    return relation ? { kind: 'relation', code: relation.relationCode } : null;
  }
  return null;
}
