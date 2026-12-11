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
  { value: 'role', label: '角色概念', hint: '主体在特定业务过程中承担的角色' },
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
  { value: 'time_split', label: '时间拆分', short: '拆分', color: '#f08c2e', hint: '由多个业务时间节点拆出过程/阶段' },
  { value: 'value_enum', label: '取值分类', short: '枚举', color: '#f0659b', hint: '枚举列提升为概念个体' },
  { value: 'geo_rollup', label: '地理归属', short: '地理', color: '#8bc34a', hint: '区域/地址层级与归属上卷' },
  { value: 'business_inference', label: '业务推演', short: '推演', color: '#9aa5b1', hint: '业务语义推演' }
];

export const ENTITY_KIND_OPTIONS: Array<{ value: EntityKind; label: string; hint: string }> = [
  { value: 'master', label: '主数据', hint: '被业务过程反复引用的独立事物' },
  { value: 'event', label: '事件', hint: '业务过程、活动及其明细记录' },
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

const decimalString = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return undefined;
};

const normalizeRange = (raw: unknown, observed = false): Record<string, unknown> | undefined => {
  const node = asObject(raw);
  const min = decimalString(node.min);
  const max = decimalString(node.max);
  const sampleSize = typeof node.sampleSize === 'number' && Number.isInteger(node.sampleSize) && node.sampleSize >= 0
    ? node.sampleSize
    : undefined;
  if (!min && !max && (!observed || sampleSize === undefined)) {
    return undefined;
  }
  return {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(typeof node.includeMin === 'boolean' ? { includeMin: node.includeMin } : {}),
    ...(typeof node.includeMax === 'boolean' ? { includeMax: node.includeMax } : {}),
    ...(observed && sampleSize !== undefined ? { sampleSize } : {})
  };
};

/** 保留值域三类事实；空对象不写回，避免触发后端“至少一种范围”校验。 */
export const normalizeValueDomain = (raw: unknown): ModelSpecAttribute['valueDomain'] => {
  const node = asObject(raw);
  const allowedValues = asArray(node.allowedValues)
    .map(item => {
      const value = asObject(item);
      const code = text(value, 'code');
      if (!code) {
        return null;
      }
      return {
        code,
        ...(text(value, 'label') ? { label: text(value, 'label') } : {}),
        ...(text(value, 'description') ? { description: text(value, 'description') } : {})
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  const allowedRange = normalizeRange(node.allowedRange);
  const observedRange = normalizeRange(node.observedRange, true);
  const unit = text(node, 'unit');
  const source = text(node, 'source');
  const confirmed = node.confirmed === true && source === 'manual_confirmed';
  if (allowedValues.length === 0 && !allowedRange && !observedRange && !unit && !source) {
    return undefined;
  }
  return {
    ...(allowedValues.length > 0 ? { allowedValues } : {}),
    ...(allowedRange ? { allowedRange } : {}),
    ...(observedRange ? { observedRange } : {}),
    ...(unit ? { unit } : {}),
    ...(source ? { source } : {}),
    ...(confirmed ? { confirmed: true } : {})
  };
};

const normalizeAttribute = (raw: unknown): ModelSpecAttribute | null => {
  const node = asObject(raw);
  const attributeCode = text(node, 'attributeCode');
  if (!attributeCode) {
    return null;
  }
  const role = text(node, 'role');
  const sourceFieldId = text(node, 'sourceFieldId');
  const valueDomain = normalizeValueDomain(node.valueDomain);
  return {
    attributeCode,
    name: text(node, 'name') || attributeCode,
    ...(sourceFieldId ? { sourceFieldId } : {}),
    ...(ATTRIBUTE_ROLE_SET.has(role) ? { role: role as AttributeRole } : {}),
    required: node.required === true,
    ...(valueDomain ? { valueDomain } : {})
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

/** 推导标记只用于说明口径，不能写进外键证据。 */
const DERIVATION_MARKER = /^(IDENTITY|AGG|TIME_SPLIT|VALUE_ENUM|ENUM|GEO|GEO_ROLLUP|ROLE|BUSINESS_INFERENCE)\s*:/i;

const isNonPhysicalConcept = (entity: ModelSpecEntity): boolean => {
  if (entity.entityNature !== undefined) {
    return entity.entityNature !== 'physical';
  }
  return (
    entity.derivationKind !== undefined ||
    entity.abstract === true ||
    (entity.subClassOf?.length ?? 0) > 0 ||
    (entity.enumIndividuals?.length ?? 0) > 0
  );
};

const derivationSourceCovers = (source: ModelSpecDerivationSource, fieldId: string): boolean => {
  if ((source.fieldIds ?? []).indexOf(fieldId) !== -1) {
    return true;
  }
  if (!source.tableAssetId || !fieldId.startsWith(`${source.tableAssetId}/`)) {
    return false;
  }
  const column = fieldId.slice(fieldId.lastIndexOf('/') + 1);
  const columns = source.columns ?? [];
  return columns.length === 0 || columns.indexOf(column) !== -1;
};

/**
 * 契约收敛兜底：合并 / 加载后自动消解派生概念与基础实体的表达矛盾。
 * 与 agentkit merge 的 convergeModelSpec 保持同一口径。
 */
export function convergeModelSpec(model: ModelSpec): ModelSpec {
  const physicalTables = new Set<string>();
  model.entities.forEach(entity => {
    if (!isNonPhysicalConcept(entity)) {
      entity.representedBy.forEach(tableId => physicalTables.add(tableId));
    }
  });
  const entities = model.entities.map(entity => {
    if (!isNonPhysicalConcept(entity)) {
      return entity;
    }
    const sources = entity.derivationSources ?? [];
    const independentExpression =
      sources.length > 0 ||
      Boolean(entity.derivationNote) ||
      entity.abstract === true ||
      (entity.subClassOf?.length ?? 0) > 0 ||
      (entity.enumIndividuals?.length ?? 0) > 0;
    let next = entity;
    const representedBy = entity.representedBy.filter(tableId => !physicalTables.has(tableId));
    if (independentExpression && representedBy.length !== entity.representedBy.length) {
      next = { ...next, representedBy };
    }
    if (next.attributes.length > 0) {
      const attributes =
        sources.length > 0
          ? next.attributes.filter(
              attribute =>
                !attribute.sourceFieldId ||
                sources.some(source => derivationSourceCovers(source, attribute.sourceFieldId!))
            )
          : independentExpression
            ? []
            : next.attributes;
      if (attributes.length !== next.attributes.length) {
        next = {
          ...next,
          attributes,
          naturalKey: next.naturalKey.filter(key => attributes.some(attribute => attribute.attributeCode === key))
        };
      }
    }
    return next;
  });
  const relations = model.relations.map(relation => {
    if (relation.evidence.length === 0) {
      return relation;
    }
    const evidence = relation.evidence
      .map(item => {
        const constraintName =
          item.constraintName && !DERIVATION_MARKER.test(item.constraintName.trim()) ? item.constraintName : undefined;
        return {
          ...item,
          ...(constraintName ? { constraintName } : { constraintName: undefined }),
          fromColumns: item.fromColumns.filter(column => !DERIVATION_MARKER.test(column.trim())),
          toColumns: item.toColumns.filter(column => !DERIVATION_MARKER.test(column.trim()))
        };
      })
      .filter(item => item.fromColumns.length > 0 || item.toColumns.length > 0 || item.constraintName);
    return { ...relation, evidence };
  });
  return { ...model, entities, relations };
}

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

  // 旧版本自动生成的反向 declared_fk 关系可能没有 evidence。
  // 正向关系已经持有同一约束的真实列对；复用它，避免重新保存/上线时被 V4 阻断。
  const relationByCode = new Map(relations.map(relation => [relation.relationCode, relation]));
  for (const relation of relations) {
    if (relation.derivation !== 'declared_fk' || relation.evidence.length > 0 || !relation.inverseOf) {
      continue;
    }
    const inverse = relationByCode.get(relation.inverseOf);
    if (inverse?.evidence.length) {
      relation.evidence = inverse.evidence.map(item => ({
        ...item,
        fromColumns: [...item.fromColumns],
        toColumns: [...item.toColumns]
      }));
    }
  }

  return convergeModelSpec({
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
  });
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
export const NO_DOMAIN_KEY = '__none__';

export function domainColor(index: number): string {
  return DOMAIN_COLORS[(index >= 0 ? index : 0) % DOMAIN_COLORS.length];
}

/** 实体的主业务域：取第一个业务域，没有则归入「未归属」。 */
export const primaryDomainOf = (entity: ModelSpecEntity): string => entity.domainCodes[0] ?? NO_DOMAIN_KEY;

export interface RelationPair {
  /** 展示用的主关系（反向对中先出现的一条，通常是业务上的自然方向）。 */
  relation: ModelSpecRelation;
  /** 与之互为反向的关系，展示时合并，详情里仍可查看。 */
  inverse?: ModelSpecRelation;
}

/**
 * 合并互为反向的关系。
 *
 * ModelSpec 里每条业务关系会同时存 A→B 与 B→A 两条，并用 inverseOf 互相指向；
 * 画布与关系表默认按「先出现的一条」展示，避免同一关系出现两遍。
 */
export function uniqueRelationPairs(model: ModelSpec): RelationPair[] {
  const byCode = new Map(model.relations.map(relation => [relation.relationCode, relation] as const));
  const consumed = new Set<string>();
  const pairs: RelationPair[] = [];
  model.relations.forEach(relation => {
    if (consumed.has(relation.relationCode)) {
      return;
    }
    consumed.add(relation.relationCode);
    const inverse = relation.inverseOf ? byCode.get(relation.inverseOf) : undefined;
    const mutual = inverse && inverse.relationCode !== relation.relationCode && inverse.inverseOf === relation.relationCode;
    if (mutual) {
      if (consumed.has(inverse.relationCode)) {
        // 反向关系已作为另一组的主关系展示过，跳过重复项
        return;
      }
      consumed.add(inverse.relationCode);
      pairs.push({ relation, inverse });
      return;
    }
    pairs.push({ relation });
  });
  return pairs;
}

export function uniqueRelationCount(model: ModelSpec): number {
  return uniqueRelationPairs(model).length;
}

export interface RadialLayoutOptions {
  nodeWidth: number;
  nodeHeight: number;
  /** 第一圈半径：直接邻居与中心节点的距离。 */
  firstRadius: number;
  /** 相邻两圈之间的径向间距，需大于节点高度。 */
  ringGap: number;
  padding?: number;
  /** 同一圈相邻节点的最小水平间隔。 */
  edgeGap?: number;
  /** 最多画几圈，更深的节点并入最外圈，避免图无限放大。 */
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

/**
 * 中心发散 + 相邻收敛布局：度数最高的实体居中，其余按 BFS 连接层级成圈作为骨架。
 *
 * 骨架保留业务域的角序（同域节点在圈上连续成扇区），再用力导向做收敛：
 * 所有连线都是无方向弹簧，节点会靠近与之相连的节点，连接越强理想间距越小；
 * 节点间斥力与最终的矩形去重保证互不重叠。中心节点固定在原点，保持向外发散。
 */
export function radialLayout(model: ModelSpec, options: RadialLayoutOptions): RadialLayoutResult {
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
  /** 无向连接强度：同一对节点之间的连线越多，相互吸引力越强。 */
  const edgeWeights = new Map<string, { from: string; to: string; weight: number }>();
  const addEdge = (from: string, to: string): void => {
    if (!entityByCode.has(from) || !entityByCode.has(to) || from === to) {
      return;
    }
    if (!adjacency.has(from)) {
      adjacency.set(from, new Set());
    }
    if (!adjacency.has(to)) {
      adjacency.set(to, new Set());
    }
    adjacency.get(from)?.add(to);
    adjacency.get(to)?.add(from);
    degrees.set(from, (degrees.get(from) ?? 0) + 1);
    degrees.set(to, (degrees.get(to) ?? 0) + 1);
    const key = from < to ? `${from}\u0000${to}` : `${to}\u0000${from}`;
    const existing = edgeWeights.get(key);
    if (existing) {
      existing.weight += 1;
    } else {
      edgeWeights.set(key, { from, to, weight: 1 });
    }
  };

  // 以画布/报告实际展示的连线计算度数：反向关系已合并，子类关系也算一条连接。
  uniqueRelationPairs(model).forEach(({ relation }) => addEdge(relation.fromEntity, relation.toEntity));
  entities.forEach(entity => {
    (entity.subClassOf ?? []).forEach(parent => addEdge(entity.entityCode, parent));
  });

  const domainSizes = new Map<string, number>();
  entities.forEach(entity => {
    const key = primaryDomainOf(entity);
    domainSizes.set(key, (domainSizes.get(key) ?? 0) + 1);
  });
  const nameOf = (entity: ModelSpecEntity): string => entity.name || entity.entityCode;
  const center = [...entities].sort((left, right) => {
    const degreeDiff = (degrees.get(right.entityCode) ?? 0) - (degrees.get(left.entityCode) ?? 0);
    if (degreeDiff !== 0) {
      return degreeDiff;
    }
    const sizeDiff =
      (domainSizes.get(primaryDomainOf(right)) ?? 0) - (domainSizes.get(primaryDomainOf(left)) ?? 0);
    return sizeDiff !== 0 ? sizeDiff : nameOf(left).localeCompare(nameOf(right));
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
  const reachedMax = Math.max(0, ...depths.values());
  entities.forEach(entity => {
    if (!depths.has(entity.entityCode)) {
      depths.set(entity.entityCode, reachedMax + 1);
    }
  });

  // 业务域角序：沿用声明顺序，未知域与「未归属」排最后；扇区宽度按实体数分配。
  const declaredOrder = model.domains.map(domain => domain.domainCode);
  const domainOrder = [...domainSizes.keys()].sort((left, right) => {
    const leftIndex = declaredOrder.indexOf(left);
    const rightIndex = declaredOrder.indexOf(right);
    const rank = (code: string, index: number): number => (code === NO_DOMAIN_KEY ? 9999 : index < 0 ? 999 : index);
    const diff = rank(left, leftIndex) - rank(right, rightIndex);
    return diff !== 0 ? diff : left.localeCompare(right);
  });
  const domainAngles = new Map<string, number>();
  let angleCursor = -Math.PI / 2;
  domainOrder.forEach(key => {
    const size = domainSizes.get(key) ?? 0;
    if (size === 0) {
      return;
    }
    const span = (size / entities.length) * Math.PI * 2;
    domainAngles.set(key, angleCursor + span / 2);
    angleCursor += span;
  });

  const kindRank: Record<string, number> = { master: 0, event: 1, relationship: 2, reference: 3 };
  const natureRank: Record<string, number> = { physical: 0, derived: 1, role: 2, enumerated: 3, abstract: 4 };
  const rankOf = (entity: ModelSpecEntity): number =>
    (natureRank[entityNatureOf(entity)] ?? 4) * 10 + (kindRank[entity.entityKind ?? 'event'] ?? 3);
  const ringOf = (code: string): number => Math.min(depths.get(code) ?? maxRings, maxRings);

  const compareRingEntities = (left: ModelSpecEntity, right: ModelSpecEntity): number => {
    const angleDiff =
      (domainAngles.get(primaryDomainOf(left)) ?? 0) - (domainAngles.get(primaryDomainOf(right)) ?? 0);
    if (angleDiff !== 0) {
      return angleDiff;
    }
    const rankDiff = rankOf(left) - rankOf(right);
    return rankDiff !== 0 ? rankDiff : nameOf(left).localeCompare(nameOf(right));
  };

  // 圈层种子：所有节点按 BFS 深度成圈，保留以中心节点为原点的发散骨架。
  const ringCenters = new Map<string, { x: number; y: number }>([[centerCode, { x: 0, y: 0 }]]);
  let previousRadius = 0;
  const placeRing = (ringEntities: ModelSpecEntity[], ring: number): void => {
    if (ringEntities.length === 0) {
      return;
    }
    const count = ringEntities.length;
    const capacityRadius = (count * (nodeWidth + edgeGap)) / (Math.PI * 2);
    const radius = Math.max(
      firstRadius + (ring - 1) * ringGap,
      capacityRadius,
      previousRadius + (ring > 1 ? ringGap : 0)
    );
    const slots = ringEntities.map((_, index) => -Math.PI / 2 + ((index + 0.5) / count) * Math.PI * 2);
    // 圈内保持域顺序；整体旋转一个角度，让各域尽量落在自己的扇区中心。
    let sinSum = 0;
    let cosSum = 0;
    ringEntities.forEach((entity, index) => {
      const delta = (domainAngles.get(primaryDomainOf(entity)) ?? 0) - slots[index];
      sinSum += Math.sin(delta);
      cosSum += Math.cos(delta);
    });
    const offset = sinSum === 0 && cosSum === 0 ? 0 : Math.atan2(sinSum, cosSum);
    ringEntities.forEach((entity, index) => {
      const angle = slots[index] + offset;
      ringCenters.set(entity.entityCode, {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius
      });
    });
    previousRadius = radius;
  };

  for (let ring = 1; ring <= maxRings; ring += 1) {
    placeRing(
      entities.filter(entity => ringOf(entity.entityCode) === ring).sort(compareRingEntities),
      ring
    );
  }

  // 力导向微调：所有连线都是无方向弹簧，节点靠近与之相连的节点；
  // 同一对节点之间连线越多（连接强度越高）理想间距越小，不区分度数高低与主次方向。
  const codes = entities.map(entity => entity.entityCode);
  const springs = [...edgeWeights.values()];
  const restLength = Math.max(nodeWidth, nodeHeight) * 1.5 + edgeGap * 1.5;
  const repulsionRange = restLength * 1.15;
  const forceIterations = 400;
  const maxStep = restLength * 0.5;
  const displacement = new Map<string, { x: number; y: number }>();

  for (let iteration = 0; iteration < forceIterations; iteration += 1) {
    codes.forEach(code => displacement.set(code, { x: 0, y: 0 }));

    // 斥力：任意两个节点过近时相互推开，保证最终不重叠。
    for (let index = 0; index < codes.length; index += 1) {
      const first = ringCenters.get(codes[index]);
      if (!first) {
        continue;
      }
      for (let next = index + 1; next < codes.length; next += 1) {
        const second = ringCenters.get(codes[next]);
        if (!second) {
          continue;
        }
        let dx = first.x - second.x;
        let dy = first.y - second.y;
        let distance = Math.hypot(dx, dy);
        if (distance < 0.001) {
          // 完全重合时给一个确定性的微小方向，避免布局随机。
          dx = ((index * 37 + next * 17) % 100) / 100 - 0.5;
          dy = ((index * 53 + next * 29) % 100) / 100 - 0.5;
          distance = Math.hypot(dx, dy) || 1;
        }
        if (distance >= repulsionRange) {
          continue;
        }
        const force = ((repulsionRange - distance) / repulsionRange) * restLength * 0.12;
        const ux = dx / distance;
        const uy = dy / distance;
        const firstMove = displacement.get(codes[index]);
        const secondMove = displacement.get(codes[next]);
        if (firstMove) {
          firstMove.x += ux * force;
          firstMove.y += uy * force;
        }
        if (secondMove) {
          secondMove.x -= ux * force;
          secondMove.y -= uy * force;
        }
      }
    }

    // 引力：连线两端互相靠近，连接强度越高拉得越紧，双向对称、无主次方向。
    springs.forEach(({ from, to, weight }) => {
      const first = ringCenters.get(from);
      const second = ringCenters.get(to);
      if (!first || !second) {
        return;
      }
      const dx = second.x - first.x;
      const dy = second.y - first.y;
      const distance = Math.hypot(dx, dy) || 0.001;
      const desired = restLength / Math.sqrt(Math.max(weight, 1));
      const force = 0.9 * Math.min(weight, 4) * (distance - desired);
      const ux = dx / distance;
      const uy = dy / distance;
      const firstMove = displacement.get(from);
      const secondMove = displacement.get(to);
      if (firstMove) {
        firstMove.x += ux * force;
        firstMove.y += uy * force;
      }
      if (secondMove) {
        secondMove.x -= ux * force;
        secondMove.y -= uy * force;
      }
    });

    // 弱向心：让整体围绕中心节点展开，断开的节点也不会飘得太远。
    codes.forEach(code => {
      if (code === centerCode) {
        return;
      }
      const point = ringCenters.get(code);
      const move = displacement.get(code);
      if (!point || !move) {
        return;
      }
      move.x -= point.x * 0.0008;
      move.y -= point.y * 0.0008;
    });

    // 逐步收敛步长，先快速展开再精细稳定，减少局部堆积。
    const stepLimit = maxStep * (0.35 + (0.65 * (forceIterations - iteration)) / forceIterations);
    codes.forEach(code => {
      if (code === centerCode) {
        return;
      }
      const point = ringCenters.get(code);
      const move = displacement.get(code);
      if (!point || !move) {
        return;
      }
      const length = Math.hypot(move.x, move.y);
      const scale = length > stepLimit ? stepLimit / length : 1;
      point.x += move.x * scale;
      point.y += move.y * scale;
    });
  }

  // 消除残余重叠：按最小分离轴把相交的节点对推开，中心节点保持固定。
  const separateX = nodeWidth + edgeGap;
  const separateY = nodeHeight + edgeGap;
  for (let pass = 0; pass < 200; pass += 1) {
    let moved = false;
    for (let index = 0; index < codes.length; index += 1) {
      const first = ringCenters.get(codes[index]);
      if (!first) {
        continue;
      }
      for (let next = index + 1; next < codes.length; next += 1) {
        const second = ringCenters.get(codes[next]);
        if (!second) {
          continue;
        }
        const overlapX = separateX - Math.abs(first.x - second.x);
        const overlapY = separateY - Math.abs(first.y - second.y);
        if (overlapX <= 0 || overlapY <= 0) {
          continue;
        }
        const firstFixed = codes[index] === centerCode;
        const secondFixed = codes[next] === centerCode;
        if (firstFixed && secondFixed) {
          continue;
        }
        if (overlapX <= overlapY) {
          const sign = first.x === second.x ? (index % 2 === 0 ? 1 : -1) : Math.sign(first.x - second.x);
          const shift = overlapX / 2 + 0.5;
          if (firstFixed) {
            second.x -= sign * shift * 2;
          } else if (secondFixed) {
            first.x += sign * shift * 2;
          } else {
            first.x += sign * shift;
            second.x -= sign * shift;
          }
        } else {
          const sign = first.y === second.y ? (index % 2 === 0 ? 1 : -1) : Math.sign(first.y - second.y);
          const shift = overlapY / 2 + 0.5;
          if (firstFixed) {
            second.y -= sign * shift * 2;
          } else if (secondFixed) {
            first.y += sign * shift * 2;
          } else {
            first.y += sign * shift;
            second.y -= sign * shift;
          }
        }
        moved = true;
      }
    }
    if (!moved) {
      break;
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  entities.forEach(entity => {
    const point = ringCenters.get(entity.entityCode) ?? { x: 0, y: 0 };
    minX = Math.min(minX, point.x - nodeWidth / 2);
    minY = Math.min(minY, point.y - nodeHeight / 2);
    maxX = Math.max(maxX, point.x + nodeWidth / 2);
    maxY = Math.max(maxY, point.y + nodeHeight / 2);
  });
  const shiftX = padding - minX;
  const shiftY = padding - minY;
  entities.forEach(entity => {
    const point = ringCenters.get(entity.entityCode) ?? { x: 0, y: 0 };
    positions[entity.entityCode] = {
      x: point.x - nodeWidth / 2 + shiftX,
      y: point.y - nodeHeight / 2 + shiftY
    };
  });

  return {
    positions,
    centerCode,
    degrees: Object.fromEntries(degrees),
    depths: Object.fromEntries(depths),
    width: maxX - minX + padding * 2,
    height: maxY - minY + padding * 2
  };
}

/**
 * 画布节点按内容可能被撑高，布局按最大高度预留，
 * 保证真实节点之间仍有间隔，不会因为高度差互相压住。
 */
const CANVAS_LAYOUT_NODE_HEIGHT = 220;

/** 画布默认布局参数：节点更大，圈间距相应放大。 */
export const CANVAS_RADIAL_OPTIONS: RadialLayoutOptions = {
  nodeWidth: ENTITY_NODE_WIDTH,
  nodeHeight: CANVAS_LAYOUT_NODE_HEIGHT,
  firstRadius: 430,
  ringGap: 290,
  padding: 60,
  edgeGap: 34,
  maxRings: 3
};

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
