/**
 * 实体关系抽取的纯模型层：类型、JSON Schema、提示词与结果归一化。
 *
 * 不依赖浏览器/window，便于单测；实际调用 opencode 的部分在 ./entityExtraction.ts。
 */

/** agentkit 中实体关系抽取专用 primary agent。 */
export const ENTITY_EXTRACTION_AGENT = 'er-extractor';

/** 抽取结果里可锚定到本表字段的输入上下文。 */
export interface ExtractionField {
  /** 字段资产 id（提交时作为 attribute.sourceFieldId）。 */
  assetId: string;
  name: string;
  type?: string;
  comment?: string;
  primaryKey?: boolean;
  foreignKey?: { table: string; column?: string };
}

export interface ExtractedAttribute {
  attributeCode: string;
  name: string;
  /** 本表字段名原文，前端据此映射 sourceFieldId。 */
  sourceFieldName: string;
  role?: string;
  required: boolean;
}

/** 业务实体子类型词表（businessEntityKinds）；非法值后端 400。 */
export const ENTITY_KINDS = ['master', 'event', 'reference', 'relationship'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const isEntityKind = (value: unknown): value is EntityKind =>
  typeof value === 'string' && (ENTITY_KINDS as readonly string[]).includes(value);

/** 外键物理列对：fromColumns 与 fields 同序，toColumns 与 refFields 同序。 */
export interface PhysicalForeignKey {
  fields: string[];
  refFields: string[];
}

/** 外键目标表的业务域，供 agent 选择 domainCodes。 */
export interface RelatedTableDomains {
  name: string;
  domains: string[];
}

export interface ExtractedEntity {
  entityCode: string;
  name: string;
  description?: string;
  grain?: string;
  naturalKey: string[];
  /** 由外键推断、缺少字段上下文的对端实体。 */
  provisional: boolean;
  /** 业务实体子类型；缺省或非法时提交前校验会拦截。 */
  entityKind?: EntityKind;
  domainCodes: string[];
  attributes: ExtractedAttribute[];
}

export interface ExtractedRelationEvidence {
  constraintName?: string;
  fromColumns: string[];
  toColumns: string[];
}

export interface ExtractedRelation {
  relationCode: string;
  name: string;
  description?: string;
  fromEntity: string;
  toEntity: string;
  cardinality: string;
  fromRole?: string;
  toRole?: string;
  optional: boolean;
  confidence?: string;
  domainCodes: string[];
  evidence: ExtractedRelationEvidence[];
}

export interface EntityExtractionResult {
  entities: ExtractedEntity[];
  relations: ExtractedRelation[];
}

export interface EntityExtractionRunParams {
  tableAssetId: string;
  tableName: string;
  db?: string;
  fields: ExtractionField[];
  /** 抽取批次 id，同时用于工作区路径。 */
  runId: string;
  /** `~/{backend_host}/{user_name}/extract/{runId}/`，仅作为可选落盘目录告知 agent。 */
  workspace: string;
  /** 本次抽取表的业务域（来自本体 belongsToBusinessDomain / payload.businessDomains）。 */
  domains?: string[];
  /** 外键目标表的业务域，帮助 agent 给实体/关系补全域并避免编造。 */
  relatedTables?: RelatedTableDomains[];
  /** 本表物理外键，用于提示 agent 证据列必须逐列一致。 */
  foreignKeys?: PhysicalForeignKey[];
}

/** 供 opencode `format` 使用的输出契约；字段与 normalizeEntityExtraction 保持一致。 */
export const ENTITY_EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entities', 'relations'],
  properties: {
    entities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['entityCode', 'name', 'naturalKey', 'provisional', 'entityKind', 'attributes'],
        properties: {
          entityCode: { type: 'string', description: 'snake_case 英文实体编码' },
          name: { type: 'string', description: '中文业务名' },
          description: { type: 'string' },
          grain: { type: 'string' },
          naturalKey: { type: 'array', items: { type: 'string' } },
          provisional: { type: 'boolean' },
          entityKind: {
            type: 'string',
            enum: [...ENTITY_KINDS],
            description: 'master 主数据 / event 事件 / reference 参考 / relationship 关联'
          },
          domainCodes: {
            type: 'array',
            items: { type: 'string' },
            description: '仅可使用上下文中给出的业务域 code'
          },
          attributes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['attributeCode', 'name', 'sourceFieldName', 'required'],
              properties: {
                attributeCode: { type: 'string' },
                name: { type: 'string' },
                sourceFieldName: { type: 'string' },
                role: { type: 'string' },
                required: { type: 'boolean' }
              }
            }
          }
        }
      }
    },
    relations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['relationCode', 'name', 'fromEntity', 'toEntity', 'cardinality', 'optional', 'evidence'],
        properties: {
          relationCode: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          fromEntity: { type: 'string' },
          toEntity: { type: 'string' },
          cardinality: { type: 'string' },
          fromRole: { type: 'string' },
          toRole: { type: 'string' },
          optional: { type: 'boolean' },
          confidence: { type: 'string' },
          domainCodes: { type: 'array', items: { type: 'string' } },
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['fromColumns', 'toColumns'],
              properties: {
                constraintName: { type: 'string' },
                fromColumns: { type: 'array', items: { type: 'string' } },
                toColumns: { type: 'array', items: { type: 'string' } }
              }
            }
          }
        }
      }
    }
  }
} as const;

/** 构造表级抽取提示词：只给物理上下文与约束，不预设业务结论。 */
export const buildEntityExtractionPrompt = (params: EntityExtractionRunParams): string => {
  const qualified = params.db ? `${params.db}.${params.tableName}` : params.tableName;
  const lines = [
    `请对表 ${qualified}（assetId: ${params.tableAssetId}）执行实体关系抽取。`,
    `抽取工作区：${params.workspace}（仅在需要留痕时写 result.json，不写其他文件）。`,
    '要求：',
    '1. 只依据下面给出的字段、主键、外键与业务域，禁止臆造字段、业务域或业务含义；',
    '2. 产出业务实体：实体名、粒度、entityKind、自然键、业务域、属性到源字段的映射；',
    '3. 产出业务关系：两端实体、基数、置信度、业务域与物理证据（外键列对）；',
    '4. entityKind 只能取 master / event / reference / relationship，不得缺省；',
    '5. 证据列对必须与给定物理外键的 fields/refFields 逐列一致（顺序一致、大小写不敏感），否则提交会被后端拒绝；',
    '6. provisional=true 的外键对端实体不带字段属性，domainCodes 只填上下文给出的域；',
    '7. 严格按 JSON Schema 返回，不要输出解释或 Markdown。'
  ];
  if (params.domains && params.domains.length > 0) {
    lines.push(`本表业务域：${params.domains.join(', ')}`);
  } else {
    lines.push('本表业务域：未知（不要编造业务域）。');
  }
  if (params.relatedTables && params.relatedTables.length > 0) {
    lines.push('外键目标表业务域：');
    params.relatedTables.forEach(table => {
      lines.push(`- ${table.name} → ${table.domains.length > 0 ? table.domains.join(', ') : '未知'}`);
    });
  }
  if (params.foreignKeys && params.foreignKeys.length > 0) {
    lines.push('本表物理外键（证据 fromColumns/toColumns 必须逐列一致）：');
    params.foreignKeys.forEach(foreignKey => {
      lines.push(`- (${foreignKey.fields.join(', ')}) → (${foreignKey.refFields.join(', ')})`);
    });
  }
  if (params.fields.length > 0) {
    lines.push('表字段：');
    params.fields.forEach(field => {
      const type = field.type ? ` ${field.type}` : '';
      const pk = field.primaryKey ? ' [主键]' : '';
      const fk = field.foreignKey
        ? ` [外键 → ${field.foreignKey.table}${field.foreignKey.column ? `.${field.foreignKey.column}` : ''}]`
        : '';
      const comment = field.comment ? ` # ${field.comment}` : '';
      lines.push(`- ${field.name}${type}${pk}${fk}${comment}`);
    });
  } else {
    lines.push('表字段：未提供（不要猜测字段，entities 与 relations 返回空数组）。');
  }
  return lines.join('\n');
};

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const asText = (source: Record<string, unknown>, key: string): string =>
  typeof source[key] === 'string' ? (source[key] as string).trim() : '';

const textList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** 业务域 code：去空、去 `domain:` 前缀、去重、排序，与后端 normalizeDomainCodes 对齐。 */
export const normalizeDomainCodes = (value: unknown): string[] => {
  const out = new Set<string>();
  textList(value).forEach(item => {
    const code = item.trim().replace(/^domain:/, '');
    if (code) {
      out.add(code);
    }
  });
  return [...out].sort();
};

/** 证据列对与物理外键逐列一致（顺序一致、大小写不敏感）。 */
export const sameForeignKeyColumns = (columns: string[], expected: string[]): boolean =>
  columns.length === expected.length &&
  columns.every((column, index) => column.trim().toLowerCase() === expected[index].trim().toLowerCase());

/** 校验 agent 的结构化输出；类型不符的条目直接丢弃，避免脏数据进入预览。 */
export function normalizeEntityExtraction(raw: unknown): EntityExtractionResult {
  const root = asObject(raw);
  const entities: ExtractedEntity[] = [];
  const seenEntities = new Set<string>();
  for (const item of asArray(root.entities)) {
    const node = asObject(item);
    const entityCode = asText(node, 'entityCode');
    if (!entityCode || seenEntities.has(entityCode)) {
      continue;
    }
    seenEntities.add(entityCode);
    const description = asText(node, 'description');
    const grain = asText(node, 'grain');
    const entityKind = asText(node, 'entityKind').toLowerCase();
    entities.push({
      entityCode,
      name: asText(node, 'name') || entityCode,
      naturalKey: textList(node.naturalKey),
      provisional: node.provisional === true,
      domainCodes: normalizeDomainCodes(node.domainCodes),
      attributes: asArray(node.attributes)
        .map((attribute): ExtractedAttribute | null => {
          const attr = asObject(attribute);
          const sourceFieldName = asText(attr, 'sourceFieldName');
          if (!sourceFieldName) {
            return null;
          }
          const role = asText(attr, 'role');
          return {
            attributeCode: asText(attr, 'attributeCode') || sourceFieldName,
            name: asText(attr, 'name') || sourceFieldName,
            sourceFieldName,
            required: attr.required === true,
            ...(role ? { role } : {})
          };
        })
        .filter((attribute): attribute is ExtractedAttribute => attribute !== null),
      ...(description ? { description } : {}),
      ...(grain ? { grain } : {}),
      ...(isEntityKind(entityKind) ? { entityKind } : {})
    });
  }

  const relations: ExtractedRelation[] = [];
  const seenRelations = new Set<string>();
  for (const item of asArray(root.relations)) {
    const node = asObject(item);
    const fromEntity = asText(node, 'fromEntity');
    const toEntity = asText(node, 'toEntity');
    if (!fromEntity || !toEntity) {
      continue;
    }
    const relationCode = asText(node, 'relationCode') || `rel_${fromEntity}_${toEntity}`;
    if (seenRelations.has(relationCode)) {
      continue;
    }
    seenRelations.add(relationCode);
    const description = asText(node, 'description');
    const fromRole = asText(node, 'fromRole');
    const toRole = asText(node, 'toRole');
    const confidence = asText(node, 'confidence');
    relations.push({
      relationCode,
      name: asText(node, 'name') || relationCode,
      fromEntity,
      toEntity,
      cardinality: asText(node, 'cardinality') || 'N:1',
      optional: node.optional !== false,
      domainCodes: normalizeDomainCodes(node.domainCodes),
      evidence: asArray(node.evidence)
        .map((evidence): ExtractedRelationEvidence | null => {
          const entry = asObject(evidence);
          const fromColumns = textList(entry.fromColumns);
          const toColumns = textList(entry.toColumns);
          if (fromColumns.length === 0 || toColumns.length === 0) {
            return null;
          }
          const constraintName = asText(entry, 'constraintName');
          return {
            fromColumns,
            toColumns,
            ...(constraintName ? { constraintName } : {})
          };
        })
        .filter((evidence): evidence is ExtractedRelationEvidence => evidence !== null),
      ...(description ? { description } : {}),
      ...(fromRole ? { fromRole } : {}),
      ...(toRole ? { toRole } : {}),
      ...(confidence ? { confidence } : {})
    });
  }

  return { entities, relations };
}

/** 提交前校验的实体视图（承载表已由前端按外键目标解析）。 */
export interface ExtractionSubmitEntity {
  entityCode: string;
  entityKind?: EntityKind;
  provisional: boolean;
  tableAssetId?: string | null;
  attributes: Array<{ sourceFieldName: string }>;
}

/** 提交前校验的关系视图（证据表已解析为资产 id）。 */
export interface ExtractionSubmitRelation {
  relationCode: string;
  fromEntity: string;
  toEntity: string;
  evidence: Array<{ tableAssetId: string; fromColumns: string[]; toColumns: string[] }>;
}

export interface ExtractionValidationParams {
  tableAssetId: string;
  entities: ExtractionSubmitEntity[];
  relations: ExtractionSubmitRelation[];
  /** 本次抽取表的物理外键，用于证据列对精确匹配。 */
  foreignKeys: PhysicalForeignKey[];
}

/**
 * 提交前契约校验，提前拦截后端必然 400 的情况：
 * - entityKind 必须是 businessEntityKinds 词表值；
 * - 占位实体不能挂在本次抽取表上，且不能携带本表字段属性；
 * - 实体/关系 code 不重复；
 * - 证据列对必须与本次抽取表的物理外键逐列一致（其它证据表只校验非空）。
 */
export function validateExtractionForSubmit(params: ExtractionValidationParams): string[] {
  const issues: string[] = [];
  const entityCodes = new Set<string>();
  params.entities.forEach(entity => {
    const code = entity.entityCode.trim();
    if (!code) {
      issues.push('存在缺少 entityCode 的实体');
      return;
    }
    if (entityCodes.has(code)) {
      issues.push(`实体编码重复：${code}`);
    }
    entityCodes.add(code);
    if (!entity.entityKind) {
      issues.push(`实体 ${code} 缺少合法的 entityKind（可选 ${ENTITY_KINDS.join(' / ')}）`);
    }
    if (entity.provisional) {
      if (entity.tableAssetId && entity.tableAssetId === params.tableAssetId) {
        issues.push(`占位实体 ${code} 不能以本次抽取表作为承载表`);
      }
      if (entity.attributes.length > 0) {
        issues.push(`占位实体 ${code} 不能携带字段属性`);
      }
    }
  });

  const relationCodes = new Set<string>();
  params.relations.forEach(relation => {
    const code = relation.relationCode.trim();
    if (!code) {
      issues.push('存在缺少 relationCode 的关系');
      return;
    }
    if (relationCodes.has(code)) {
      issues.push(`关系编码重复：${code}`);
    }
    relationCodes.add(code);
    if (relation.evidence.length === 0) {
      issues.push(`关系 ${code} 缺少物理外键证据`);
      return;
    }
    relation.evidence.forEach(evidence => {
      if (evidence.fromColumns.length === 0 || evidence.toColumns.length === 0) {
        issues.push(`关系 ${code} 的证据列对不能为空`);
        return;
      }
      if (evidence.tableAssetId !== params.tableAssetId) {
        return;
      }
      const matched = params.foreignKeys.some(
        foreignKey =>
          sameForeignKeyColumns(evidence.fromColumns, foreignKey.fields) &&
          sameForeignKeyColumns(evidence.toColumns, foreignKey.refFields)
      );
      if (!matched) {
        issues.push(
          `关系 ${code} 的证据列对与物理外键不一致：(${evidence.fromColumns.join(',')}) → (${evidence.toColumns.join(',')})`
        );
      }
    });
  });

  return issues;
}
