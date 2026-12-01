/**
 * 业务建模（L1）API：业务术语、术语别名（同义词）、业务实体、业务关系、业务域，以及维护页辅助接口。
 *
 * 后端契约（2026-11-28）：
 * - 业务对象读面（列表/详情）走 `/ontology/v2/assets`（scope=latest）：清单行只含 assetId/state，
 *   详情内容根为 `{ payload, relations }`；本模块负责展开详情并映射成业务 VO。
 * - 写面（建草稿/编辑/审批/退役、术语别名、歧义）走 `/ontology/v2/business/**`：
 *   路径参数是业务 code（termCode / domainCode），返回外层
 *   `Result<AssetWriteOutcome>`，没有内层信封，也不再回业务 VO。
 * - `meta` / `targets` 走 `/ontology/v2/business/**`，与 v1 同构。
 * 字段命名前后端均为 camelCase。domainCode 创建后不可修改，退役只能走 DELETE。
 */

import { envelopeRequest, resultRequest } from './envelope';
import type { ApiResult } from './envelope';

const API_BASE_V2 = '/api/ontology/v2/business';

export interface BusinessModelMeta {
  defaultLocale: string;
  statuses: string[];
  aliasStatuses: string[];
  aliasSources: string[];
  participantRoles: string[];
  denotationTargetTypes: string[];
  processRelations: string[];
  processTargetTypes: string[];
  /** 业务域可选状态（与术语共用 draft/active/deprecated/retired，但后端单独下发）。 */
  domainStatuses?: string[];
  /** 资产生命周期态：draft / published / deleted。 */
  lifecycleStatuses?: string[];
  rules: string[];
}

/** 已确认目标（指标 / 维度），由 `/business-models/targets` 提供。 */
export interface BusinessModelTarget {
  entityId: string;
  entityType: string;
  displayName: string;
  databaseName?: string | null;
  tableName?: string | null;
  status: string;
}

export interface PageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages?: number;
}

/** v2 写结果：资产 id、当前版本与内容指纹（不再返回业务 VO）。 */
export interface AssetWriteOutcomeVO {
  assetId: string;
  assetVersion: number;
  contentHash: string | null;
}

export interface TermAliasVO {
  /** v2 别名主键（aliasId 字符串，sha1(locale|normalizedAlias)）。 */
  id: string;
  termId: string;
  alias: string;
  locale: string;
  source: string;
  status: string;
  approvedBy?: number | null;
  approvedAt?: string | null;
  ambiguityFlag?: boolean | null;
  ambiguityReason?: string | null;
  retiredAt?: string | null;
}

export interface DenotationVO {
  id: string;
  termId: string;
  targetType: string;
  targetRef: string;
  domainCode?: string;
}

export interface BusinessTermSummaryVO {
  /** v2 资产 id（`term:{termCode}`）。 */
  id: string;
  termCode: string;
  canonicalName: string;
  locale: string;
  domainCode: string;
  status: string;
  owner: string;
  ambiguityFlag?: boolean | null;
}

export interface BusinessTermVO extends BusinessTermSummaryVO {
  definition?: string | null;
  ambiguityReason?: string | null;
  approvedBy?: number | null;
  approvedAt?: string | null;
  payloadDigest?: string | null;
  retiredAt?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  aliases: TermAliasVO[];
  denotations: DenotationVO[];
  canonicalPayload?: unknown;
  warnings: string[];
}

/** 业务实体属性：通过 sourceFieldId 锚定到 SourceField 资产。 */
export interface BusinessEntityAttributeVO {
  attributeCode: string;
  name: string;
  sourceFieldId: string;
  role?: string | null;
  required: boolean;
}

/** 业务实体（v1.18 业务建模中间层），承载表与属性均以资产关系/payload 锚定。 */
export interface BusinessEntityVO {
  /** v2 资产 id（`bentity:{entityCode}`）。 */
  id: string;
  entityCode: string;
  name: string;
  locale: string;
  description?: string | null;
  domainCode: string;
  owner: string;
  naturalKey: string[];
  grain?: string | null;
  /** 业务实体子类型（payload.entityKind）：master/event/reference/relationship。 */
  entityKind?: string | null;
  attributes: BusinessEntityAttributeVO[];
  /** 承载表资产 id（relations.representedBy）。 */
  representedBy: string[];
  status: string;
  deprecated: boolean;
  createTime?: string | null;
  updateTime?: string | null;
  warnings: string[];
}

/** 业务关系的物理证据：承载外键的表资产、约束名与列对。 */
export interface BusinessRelationEvidenceVO {
  tableAssetId: string;
  constraintName?: string | null;
  fromColumns: string[];
  toColumns: string[];
}

/** 业务关系（v1.18）：两端均为业务实体，物理证据来自外键约束。 */
export interface BusinessRelationVO {
  /** v2 资产 id（`brelation:{relationCode}`）。 */
  id: string;
  relationCode: string;
  name: string;
  locale: string;
  description?: string | null;
  cardinality: string;
  /** 起点实体编码（关系里存 `bentity:` 资产 id，这里已剥离前缀）。 */
  fromEntity: string;
  /** 终点实体编码。 */
  toEntity: string;
  fromRole?: string | null;
  toRole?: string | null;
  optional: boolean;
  confidence?: string | null;
  evidence: BusinessRelationEvidenceVO[];
  status: string;
  deprecated: boolean;
  createTime?: string | null;
  updateTime?: string | null;
  warnings: string[];
}

export interface BusinessDomainSummaryVO {
  /** 资产登记键，等于 domainCode（详情/更新/退役接口的路径参数就是它）。 */
  id: string;
  domainCode: string;
  name: string;
  locale: string;
  status: string;
  owner: string;
  state?: string;
  versionNo?: number;
  contentHash?: string;
  modelVersion?: number;
}

export interface BusinessDomainVO extends BusinessDomainSummaryVO {
  description?: string | null;
  approvedBy?: number | null;
  approvedAt?: string | null;
  retiredAt?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  /** 归属本域的术语数（后端按 inBusinessDomain 关系统计）。 */
  termCount?: number;
  canonicalPayload?: unknown;
  payloadDigest?: string | null;
  warnings: string[];
}

export interface BusinessDomainSavePayload {
  /** 创建后不可修改；后端规则：字母开头，仅字母/数字/._-，最长 100。 */
  domainCode: string;
  name: string;
  locale?: string;
  description?: string;
  status?: string;
  owner: string;
}

export interface TermAliasSavePayload {
  /** 可选：省略时后端按 sha1(locale|normalizedAlias) 生成。 */
  aliasId?: string;
  alias: string;
  locale?: string;
  source?: string;
  status?: string;
  approvedBy?: number;
  ambiguityFlag?: boolean;
  ambiguityReason?: string;
}

export interface DenotationSavePayload {
  targetType: string;
  targetRef: string;
  domainCode?: string;
}

export interface BusinessTermSavePayload {
  termCode: string;
  canonicalName: string;
  locale?: string;
  definition?: string;
  domainCode: string;
  status?: string;
  owner: string;
  ambiguityFlag?: boolean;
  ambiguityReason?: string;
  /** 传 null/省略表示不改动子项；传空数组表示清空。 */
  aliases?: TermAliasSavePayload[] | null;
  denotations?: DenotationSavePayload[] | null;
}

export interface BusinessAmbiguityPayload {
  ambiguityFlag: boolean;
  reason?: string;
}

export interface BusinessApprovePayload {
  approvedBy?: number;
}

/** 列表查询参数为控制器 `@RequestParam` 声明名，需保持 camelCase。 */
export interface TermPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  domainCode?: string;
  status?: string;
  locale?: string;
  ambiguityFlag?: 'true' | 'false';
}

export interface EntityPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  domainCode?: string;
}

export interface RelationPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  /** 只看该实体参与的关系（起点或终点）。 */
  entityCode?: string;
}

export interface DomainPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  status?: string;
  locale?: string;
  includeDeleted?: boolean;
}

/**
 * 实体关系抽取确认提交（前端 agent 抽取 → 用户确认 → 后端落草稿）。
 *
 * 契约：`POST /api/ontology/v2/business/entity-extractions`，body 为一次抽取批次的
 * 完整草稿；后端按 `tableAssetId` 校验字段锚点后写入 BusinessEntity / BusinessRelation 草稿。
 */
export interface EntityExtractionAttributePayload {
  attributeCode: string;
  name: string;
  /** 本表字段资产 id（由前端按字段名映射，后端校验归属）。 */
  sourceFieldId: string;
  role?: string;
  required: boolean;
}

export interface EntityExtractionEntityPayload {
  entityCode: string;
  name: string;
  description?: string;
  grain?: string;
  naturalKey: string[];
  /** 由外键推断、缺少字段上下文的对端实体。 */
  provisional: boolean;
  /** 承载表资产 id；占位实体不能等于本次批次表，可为空。 */
  tableAssetId: string | null;
  /** businessEntityKinds 词表值：master/event/reference/relationship。 */
  entityKind?: string;
  /** 业务域 code；服务端会继承承载表业务域并与提交值合并。 */
  domainCodes?: string[];
  attributes: EntityExtractionAttributePayload[];
}

export interface EntityExtractionRelationPayload {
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
  provisional: boolean;
  /** 业务域 code；服务端会继承两端实体承载表与证据表业务域并与提交值合并。 */
  domainCodes?: string[];
  evidence: BusinessRelationEvidenceVO[];
}

export interface EntityExtractionSubmitPayload {
  /** 抽取批次 id（与 agent 工作区 `.../extract/{runId}/` 一致）。 */
  runId: string;
  /** 本次抽取的表。 */
  tableAssetId: string;
  entities: EntityExtractionEntityPayload[];
  relations: EntityExtractionRelationPayload[];
}

const clean = <T extends object>(payload: T): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  Object.entries(payload).forEach(([key, value]) => {
    if (value !== undefined) {
      result[key] = value;
    }
  });
  return result;
};

// ---------------------------------------------------------------------------
// v2 读面：业务对象统一从 /ontology/v2/assets 读取（scope=latest，含草稿）。
// 清单行不含 payload，需按 assetId 展开详情；映射成业务 VO 供页面直接使用。
// ---------------------------------------------------------------------------

interface AssetSummaryVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: string;
  contentHash: string | null;
  deleteTag: number;
  publishVersion: number | null;
}

interface AssetDetailVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: string;
  contentHash: string | null;
  deleteTag: number;
  publishVersion: number | null;
  /** 内容根 `{ payload, relations }`。 */
  payload: unknown;
  relations: unknown;
}

type JsonObject = Record<string, unknown>;

const API_ASSETS_V2 = '/api/ontology/v2/assets';
const ASSET_PAGE_SIZE = 500;
const DETAIL_CONCURRENCY = 6;

/** 详情缓存：同一 assetId 在多次列表/详情/下拉加载间复用；写操作后整体失效。 */
const detailCache = new Map<string, AssetDetailVO>();

/** 清空业务读缓存（写操作后调用；也供测试隔离）。 */
export function clearBusinessReadCache(): void {
  detailCache.clear();
}

const asObject = (value: unknown): JsonObject =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const textOf = (source: JsonObject, key: string): string =>
  typeof source[key] === 'string' ? (source[key] as string) : '';

const textOrNull = (source: JsonObject, key: string): string | null => {
  const value = source[key];
  return typeof value === 'string' && value !== '' ? value : null;
};

const numOrNull = (source: JsonObject, key: string): number | null => {
  const value = source[key];
  return typeof value === 'number' ? value : null;
};

const relationValues = (relations: JsonObject, key: string): string[] => {
  const value = relations[key];
  if (typeof value === 'string') {
    return [value];
  }
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
};

const stripDomainRef = (value: string): string =>
  value.startsWith('bdomain:') ? value.slice('bdomain:'.length) : value;

const stripEntityRef = (value: string): string =>
  value.startsWith('bentity:') ? value.slice('bentity:'.length) : value;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const codeOfAsset = (assetId: string, prefix: string): string =>
  assetId.startsWith(prefix) ? assetId.slice(prefix.length) : assetId;

const statusOf = (payload: JsonObject, state: string): string => {
  const status = textOf(payload, 'status');
  if (status) {
    return status;
  }
  if (state === 'published') {
    return 'active';
  }
  return state === 'deleted' ? 'retired' : 'draft';
};

/** 解出内容根里的业务 payload 与 relations（兼容内层直接是 payload 的旧形态）。 */
const contentOf = (detail: AssetDetailVO): { payload: JsonObject; relations: JsonObject } => {
  const root = asObject(detail.payload);
  const inner = asObject(root.payload);
  const payload = Object.keys(inner).length > 0 ? inner : root;
  const relations = Object.keys(asObject(root.relations)).length > 0
    ? asObject(root.relations)
    : asObject(detail.relations);
  return { payload, relations };
};

const toAliasVO = (termCode: string, raw: unknown): TermAliasVO => {
  const node = asObject(raw);
  const alias = textOf(node, 'alias');
  const locale = textOf(node, 'locale');
  return {
    id: textOf(node, 'aliasId') || `${locale}|${alias}`,
    termId: termCode,
    alias,
    locale,
    source: textOf(node, 'source') || 'manual',
    status: textOf(node, 'status') || 'proposed',
    approvedBy: numOrNull(node, 'approvedBy'),
    approvedAt: textOrNull(node, 'approvedAt'),
    ambiguityFlag: Boolean(node.ambiguityFlag),
    ambiguityReason: textOrNull(node, 'ambiguityReason'),
    retiredAt: textOrNull(node, 'retiredAt')
  };
};

const toDenotationVO = (termCode: string, raw: unknown): DenotationVO => {
  const node = asObject(raw);
  const targetType = textOf(node, 'targetType');
  const targetRef = textOf(node, 'targetRef');
  return { id: `${targetType}:${targetRef}`, termId: termCode, targetType, targetRef };
};

const toTermVO = (detail: AssetDetailVO): BusinessTermVO => {
  const { payload, relations } = contentOf(detail);
  const termCode = textOf(payload, 'termCode') || codeOfAsset(detail.assetId, 'term:');
  const domainRelation = relationValues(relations, 'inBusinessDomain')[0];
  return {
    id: detail.assetId,
    termCode,
    canonicalName: textOf(payload, 'canonicalName'),
    locale: textOf(payload, 'locale'),
    domainCode: stripDomainRef(domainRelation || textOf(payload, 'domainCode')),
    status: statusOf(payload, detail.state),
    owner: textOf(payload, 'owner'),
    ambiguityFlag: Boolean(payload.ambiguityFlag),
    definition: textOrNull(payload, 'definition'),
    ambiguityReason: textOrNull(payload, 'ambiguityReason'),
    approvedBy: numOrNull(payload, 'approvedBy'),
    approvedAt: textOrNull(payload, 'approvedAt'),
    payloadDigest: detail.contentHash,
    retiredAt: textOrNull(payload, 'retiredAt'),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    aliases: asArray(payload.aliases).map(item => toAliasVO(termCode, item)),
    denotations: asArray(payload.denotations).map(item => toDenotationVO(termCode, item)),
    canonicalPayload: payload,
    warnings: []
  };
};

const toEntityAttributeVO = (raw: unknown): BusinessEntityAttributeVO => {
  const node = asObject(raw);
  return {
    attributeCode: textOf(node, 'attributeCode'),
    name: textOf(node, 'name'),
    sourceFieldId: textOf(node, 'sourceFieldId'),
    role: textOrNull(node, 'role'),
    required: Boolean(node.required)
  };
};

const toEntityVO = (detail: AssetDetailVO): BusinessEntityVO => {
  const { payload, relations } = contentOf(detail);
  const entityCode = textOf(payload, 'entityCode') || codeOfAsset(detail.assetId, 'bentity:');
  const domainRelation = relationValues(relations, 'inBusinessDomain')[0];
  return {
    id: detail.assetId,
    entityCode,
    name: textOf(payload, 'name'),
    locale: textOf(payload, 'locale'),
    description: textOrNull(payload, 'description'),
    domainCode: stripDomainRef(domainRelation || textOf(payload, 'domainCode')),
    owner: textOf(payload, 'owner'),
    naturalKey: stringList(payload.naturalKey),
    grain: textOrNull(payload, 'grain'),
    entityKind: textOrNull(payload, 'entityKind'),
    attributes: asArray(payload.attributes).map(toEntityAttributeVO),
    representedBy: relationValues(relations, 'representedBy'),
    status: detail.state,
    deprecated: Boolean(payload.deprecated),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    warnings: []
  };
};

const toRelationEvidenceVO = (raw: unknown): BusinessRelationEvidenceVO => {
  const node = asObject(raw);
  return {
    tableAssetId: textOf(node, 'tableAssetId'),
    constraintName: textOrNull(node, 'constraintName'),
    fromColumns: stringList(node.fromColumns),
    toColumns: stringList(node.toColumns)
  };
};

const toRelationVO = (detail: AssetDetailVO): BusinessRelationVO => {
  const { payload, relations } = contentOf(detail);
  const fromRelation = relationValues(relations, 'fromEntity')[0];
  const toRelation = relationValues(relations, 'toEntity')[0];
  return {
    id: detail.assetId,
    relationCode: textOf(payload, 'relationCode') || codeOfAsset(detail.assetId, 'brelation:'),
    name: textOf(payload, 'name'),
    locale: textOf(payload, 'locale'),
    description: textOrNull(payload, 'description'),
    cardinality: textOf(payload, 'cardinality'),
    fromEntity: stripEntityRef(fromRelation || textOf(payload, 'fromEntity')),
    toEntity: stripEntityRef(toRelation || textOf(payload, 'toEntity')),
    fromRole: textOrNull(payload, 'fromRole'),
    toRole: textOrNull(payload, 'toRole'),
    optional: Boolean(payload.optional),
    confidence: textOrNull(payload, 'confidence'),
    evidence: asArray(payload.evidence).map(toRelationEvidenceVO),
    status: detail.state,
    deprecated: Boolean(payload.deprecated),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    warnings: []
  };
};

const toDomainVO = (detail: AssetDetailVO): BusinessDomainVO => {
  const { payload } = contentOf(detail);
  const domainCode = textOf(payload, 'domainCode') || codeOfAsset(detail.assetId, 'bdomain:');
  return {
    id: domainCode,
    domainCode,
    name: textOf(payload, 'name'),
    locale: textOf(payload, 'locale'),
    status: statusOf(payload, detail.state),
    owner: textOf(payload, 'owner'),
    description: textOrNull(payload, 'description'),
    approvedBy: numOrNull(payload, 'approvedBy'),
    approvedAt: textOrNull(payload, 'approvedAt'),
    retiredAt: textOrNull(payload, 'retiredAt'),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    canonicalPayload: payload,
    payloadDigest: detail.contentHash,
    warnings: []
  };
};

/** scope=latest 清单：拉全部分页（后端单页上限 500），不含删除墓碑。 */
async function listLatestAssets(entityType: string): Promise<AssetSummaryVO[]> {
  const records: AssetSummaryVO[] = [];
  let current = 1;
  let pages = 1;
  do {
    const res = await envelopeRequest<PageResult<AssetSummaryVO>>(API_ASSETS_V2, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType,
        scope: 'latest',
        current: String(current),
        size: String(ASSET_PAGE_SIZE)
      }
    });
    records.push(...(res.data.records || []));
    pages = res.data.pages ?? Math.ceil((res.data.total || 0) / ASSET_PAGE_SIZE);
    current += 1;
  } while (current <= Math.max(pages, 1));
  return records;
}

async function getBusinessAssetDetail(assetId: string): Promise<AssetDetailVO> {
  const cached = detailCache.get(assetId);
  if (cached) {
    return cached;
  }
  const res = await envelopeRequest<AssetDetailVO>(API_ASSETS_V2, {
    method: 'GET',
    cache: 'no-store',
    params: { assetId, scope: 'latest' }
  });
  detailCache.set(assetId, res.data);
  return res.data;
}

/** 清单 + 并发展开详情（限流），保持清单顺序。 */
async function loadAssetDetails(entityType: string): Promise<AssetDetailVO[]> {
  const summaries = await listLatestAssets(entityType);
  const details: AssetDetailVO[] = new Array(summaries.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < summaries.length) {
      const index = cursor;
      cursor += 1;
      details[index] = await getBusinessAssetDetail(summaries[index].assetId);
    }
  };
  const workers = Array.from({ length: Math.min(DETAIL_CONCURRENCY, summaries.length) }, () => worker());
  await Promise.all(workers);
  return details;
}

const paginate = <T>(items: T[], current = 1, size = 20): PageResult<T> => {
  const page = Math.max(current, 1);
  const pageSize = Math.max(size, 1);
  const from = (page - 1) * pageSize;
  return {
    records: items.slice(from, from + pageSize),
    total: items.length,
    size: pageSize,
    current: page,
    pages: Math.ceil(items.length / pageSize)
  };
};

const matchesKeyword = (values: Array<string | null | undefined>, keyword?: string): boolean => {
  const needle = keyword?.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  return values.some(value => (value || '').toLowerCase().includes(needle));
};

const okResult = <T>(data: T): ApiResult<T> => ({ code: 200, message: 'ok', data });

export const businessModelApi = {
  /** 维护页枚举与规则提示（唯一权威来源，前端不硬编码枚举）。 */
  async meta(): Promise<ApiResult<BusinessModelMeta>> {
    return envelopeRequest<BusinessModelMeta>(`${API_BASE_V2}/meta`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 已确认目标选择器：type = Metric | Dimension。 */
  async targets(type: 'Metric' | 'Dimension', keyword?: string, limit = 20): Promise<ApiResult<BusinessModelTarget[]>> {
    return envelopeRequest<BusinessModelTarget[]>(`${API_BASE_V2}/targets`, {
      method: 'GET',
      params: { type, limit: String(limit), ...(keyword ? { keyword } : {}) },
      cache: 'no-store'
    });
  },

  // ---------- 业务术语 ----------
  async pageTerms(params: TermPageParams): Promise<ApiResult<PageResult<BusinessTermSummaryVO>>> {
    const terms = (await loadAssetDetails('BusinessTerm')).map(toTermVO);
    const filtered = terms.filter(
      term =>
        matchesKeyword(
          [term.termCode, term.canonicalName, term.definition, ...term.aliases.map(alias => alias.alias)],
          params.keyword
        ) &&
        (!params.domainCode || term.domainCode === params.domainCode) &&
        (!params.status || term.status === params.status) &&
        (!params.locale || term.locale === params.locale) &&
        (params.ambiguityFlag === undefined || String(term.ambiguityFlag) === params.ambiguityFlag)
    );
    filtered.sort((left, right) => left.termCode.localeCompare(right.termCode));
    return okResult(paginate(filtered, params.current, params.size));
  },

  async termDetail(code: string): Promise<ApiResult<BusinessTermVO>> {
    return okResult(toTermVO(await getBusinessAssetDetail(`term:${code}`)));
  },

  async createTerm(payload: BusinessTermSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateTerm(code: string, payload: BusinessTermSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  /** 退役写墓碑；不物理删除。 */
  async retireTerm(code: string): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}`, {
      method: 'DELETE'
    });
  },

  async markTermAmbiguity(code: string, payload: BusinessAmbiguityPayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}/ambiguity`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  async approveTerm(code: string, payload?: BusinessApprovePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  },

  // ---------- 术语别名（行内维护，v2 以 termCode + aliasId 定位） ----------
  async addAlias(termCode: string, payload: TermAliasSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateAlias(
    termCode: string,
    aliasId: string,
    payload: TermAliasSavePayload
  ): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(
      `${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases/${encodeURIComponent(aliasId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(clean(payload))
      }
    );
  },

  async retireAlias(termCode: string, aliasId: string): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(
      `${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases/${encodeURIComponent(aliasId)}`,
      { method: 'DELETE' }
    );
  },

  async markAliasAmbiguity(
    termCode: string,
    aliasId: string,
    payload: BusinessAmbiguityPayload
  ): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(
      `${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases/${encodeURIComponent(aliasId)}/ambiguity`,
      {
        method: 'PUT',
        body: JSON.stringify(clean(payload))
      }
    );
  },

  async approveAlias(
    termCode: string,
    aliasId: string,
    payload?: BusinessApprovePayload
  ): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(
      `${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases/${encodeURIComponent(aliasId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify(clean(payload ?? {}))
      }
    );
  },

  // ---------- 业务实体 / 业务关系（v1.18 抽取结果，只读） ----------
  async pageEntities(params: EntityPageParams): Promise<ApiResult<PageResult<BusinessEntityVO>>> {
    const entities = (await loadAssetDetails('BusinessEntity')).map(toEntityVO);
    const filtered = entities.filter(
      entity =>
        matchesKeyword([entity.entityCode, entity.name, entity.description], params.keyword) &&
        (!params.domainCode || entity.domainCode === params.domainCode)
    );
    filtered.sort((left, right) => left.entityCode.localeCompare(right.entityCode));
    return okResult(paginate(filtered, params.current, params.size));
  },

  async pageRelations(params: RelationPageParams): Promise<ApiResult<PageResult<BusinessRelationVO>>> {
    const relations = (await loadAssetDetails('BusinessRelation')).map(toRelationVO);
    const filtered = relations.filter(
      relation =>
        matchesKeyword([relation.relationCode, relation.name, relation.description], params.keyword) &&
        (!params.entityCode ||
          relation.fromEntity === params.entityCode ||
          relation.toEntity === params.entityCode)
    );
    filtered.sort((left, right) => left.relationCode.localeCompare(right.relationCode));
    return okResult(paginate(filtered, params.current, params.size));
  },

  /** 提交一次「agent 抽取 + 用户确认」的实体关系草稿。 */
  async submitEntityExtraction(
    payload: EntityExtractionSubmitPayload
  ): Promise<ApiResult<unknown>> {
    detailCache.clear();
    return resultRequest<unknown>(`${API_BASE_V2}/entity-extractions`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  // ---------- 业务域 ----------
  async pageDomains(params: DomainPageParams): Promise<ApiResult<PageResult<BusinessDomainSummaryVO>>> {
    const domains = (await loadAssetDetails('BusinessDomain')).map(toDomainVO);
    const filtered = domains.filter(
      domain =>
        matchesKeyword([domain.domainCode, domain.name, domain.description], params.keyword) &&
        (!params.status || domain.status === params.status) &&
        (!params.locale || domain.locale === params.locale)
    );
    filtered.sort((left, right) => left.domainCode.localeCompare(right.domainCode));
    return okResult(paginate(filtered, params.current, params.size));
  },

  async domainDetail(code: string): Promise<ApiResult<BusinessDomainVO>> {
    return okResult(toDomainVO(await getBusinessAssetDetail(`bdomain:${code}`)));
  },

  async createDomain(payload: BusinessDomainSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/domains`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateDomain(code: string, payload: BusinessDomainSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/domains/${encodeURIComponent(code)}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  /** 退役写墓碑；不物理删除。 */
  async retireDomain(code: string): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/domains/${encodeURIComponent(code)}`, {
      method: 'DELETE'
    });
  },

  async approveDomain(code: string, payload?: BusinessApprovePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/domains/${encodeURIComponent(code)}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  }
};

export default businessModelApi;
