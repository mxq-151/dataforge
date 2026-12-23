/**
 * 业务建模（L1）API：业务术语、术语别名（同义词）、业务域，以及维护页辅助接口。
 *
 * 后端契约（2026-11-28）：
 * - 业务对象读面（术语/域维护页列表）走 `/asset-contract/assets` 工作区当前头：
 *   `offset/limit/includeDeleted` 分页，清单行只含版本指针；`/assets/detail?assetId=`
 *   返回完整 `{ payload, relations }`。本模块负责展开详情并映射成业务 VO。
 * - 业务实体/业务关系的只读展示走 `/asset-contract/releases/assets` 发布版读面
 *   （见知识库「业务本体」页签），VO 转换 toEntityVO/toRelationVO 保留在本模块复用。
 * - 写面（建草稿/编辑/审批/退役、术语别名、歧义）走 `/asset-contract/business/**`：
 *   审批动作是 `/approval`；路径参数是业务 code（termCode / domainCode），返回外层
 *   `Result<AssetWriteOutcome>`，没有内层信封，也不再回业务 VO。
 * 字段命名前后端均为 camelCase。domainCode 创建后不可修改，退役只能走 DELETE。
 * 当前 Controller 未开放 meta/targets，页面使用本地最小生命周期枚举，保存由服务端校验。
 */

import { envelopeRequest, resultRequest } from './envelope';
import type { ApiResult } from './envelope';

const API_BASE_V2 = '/api/asset-contract/business';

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
  /** 业务弃用标记，不是资源生命周期 status。 */
  deprecated?: boolean;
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
  /** 兼容单域调用；新页面优先使用 domainCodes。 */
  domainCode?: string;
  domainCodes?: string[];
  owner: string;
  ambiguityFlag?: boolean;
  ambiguityReason?: string;
  deprecated?: boolean;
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

export interface DomainPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  status?: string;
  locale?: string;
  includeDeleted?: boolean;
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
// v2 工作区读面：业务对象统一从 /asset-contract/assets 当前头读取（含草稿）。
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

const API_ASSETS_V2 = '/api/asset-contract/assets';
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
const contentOf = (asset: { payload?: unknown; relations?: unknown }): {
  payload: JsonObject;
  relations: JsonObject;
} => {
  const root = asObject(asset.payload);
  const inner = asObject(root.payload);
  const payload = Object.keys(inner).length > 0 ? inner : root;
  const relations = Object.keys(asObject(root.relations)).length > 0
    ? asObject(root.relations)
    : asObject(asset.relations);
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

/**
 * VO 转换的内容源：既兼容 /assets 详情（scope=latest 工作区行），也兼容
 * /publish/assets 发布版行（payload 即 `{ payload, relations }` 包裹，contentOf 解包）。
 * state 缺省按 published（发布版行没有生命周态字段）。
 */
export interface BusinessAssetSource {
  assetId: string;
  payload?: unknown;
  relations?: unknown;
  state?: string;
  contentHash?: string | null;
}

const toTermVO = (asset: BusinessAssetSource): BusinessTermVO => {
  const { payload, relations } = contentOf(asset);
  // v1.27 起 BusinessTerm 已由 Concept 取代。Concept 的稳定身份是
  // concept:{namespace}.{code}，列表/详情统一使用完整 namespace.code，
  // 不能只取 code，否则不同 namespace 的同名概念会在编辑/审批时串数据。
  const termCode = textOf(payload, 'termCode')
    || (textOf(payload, 'namespace') && textOf(payload, 'code')
      ? `${textOf(payload, 'namespace')}.${textOf(payload, 'code')}`
      : codeOfAsset(asset.assetId, 'concept:'));
  const domainRelation = relationValues(relations, 'inBusinessDomain')[0];
  return {
    id: asset.assetId,
    termCode,
    canonicalName: textOf(payload, 'canonicalName'),
    locale: textOf(payload, 'locale'),
    domainCode: stripDomainRef(domainRelation || textOf(payload, 'domainCode')),
    status: statusOf(payload, asset.state ?? 'published'),
    owner: textOf(payload, 'owner'),
    ambiguityFlag: Boolean(payload.ambiguityFlag),
    definition: textOrNull(payload, 'definition'),
    ambiguityReason: textOrNull(payload, 'ambiguityReason'),
    approvedBy: numOrNull(payload, 'approvedBy'),
    approvedAt: textOrNull(payload, 'approvedAt'),
    payloadDigest: asset.contentHash ?? null,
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

/** 发布版业务实体行 → VO（知识库「业务本体」页签复用；state 缺省 published）。 */
export const toEntityVO = (asset: BusinessAssetSource): BusinessEntityVO => {
  const { payload, relations } = contentOf(asset);
  const entityCode = textOf(payload, 'entityCode') || codeOfAsset(asset.assetId, 'bentity:');
  const domainRelation = relationValues(relations, 'inBusinessDomain')[0];
  return {
    id: asset.assetId,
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
    status: asset.state ?? 'published',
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

/** 发布版业务关系行 → VO（知识库「业务本体」页签复用；state 缺省 published）。 */
export const toRelationVO = (asset: BusinessAssetSource): BusinessRelationVO => {
  const { payload, relations } = contentOf(asset);
  const fromRelation = relationValues(relations, 'fromEntity')[0];
  const toRelation = relationValues(relations, 'toEntity')[0];
  return {
    id: asset.assetId,
    relationCode: textOf(payload, 'relationCode') || codeOfAsset(asset.assetId, 'brelation:'),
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
    status: asset.state ?? 'published',
    deprecated: Boolean(payload.deprecated),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    warnings: []
  };
};

const toDomainVO = (asset: BusinessAssetSource): BusinessDomainVO => {
  const { payload } = contentOf(asset);
  const domainCode = textOf(payload, 'domainCode') || codeOfAsset(asset.assetId, 'bdomain:');
  return {
    id: domainCode,
    domainCode,
    name: textOf(payload, 'name'),
    locale: textOf(payload, 'locale'),
    status: statusOf(payload, asset.state ?? 'published'),
    owner: textOf(payload, 'owner'),
    description: textOrNull(payload, 'description'),
    approvedBy: numOrNull(payload, 'approvedBy'),
    approvedAt: textOrNull(payload, 'approvedAt'),
    retiredAt: textOrNull(payload, 'retiredAt'),
    createTime: textOrNull(payload, 'createdAt'),
    updateTime: textOrNull(payload, 'updatedAt'),
    canonicalPayload: payload,
    payloadDigest: asset.contentHash ?? null,
    warnings: []
  };
};

/** 工作区当前头清单：offset 分页，默认排除删除墓碑。 */
async function listLatestAssets(entityType: string): Promise<AssetSummaryVO[]> {
  const records: AssetSummaryVO[] = [];
  let offset = 0;
  let total = Number.POSITIVE_INFINITY;
  while (offset < total) {
    const res = await envelopeRequest<PageResult<AssetSummaryVO>>(API_ASSETS_V2, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType,
        includeDeleted: 'false',
        offset: String(offset),
        limit: String(ASSET_PAGE_SIZE)
      }
    });
    const page = res.data;
    const batch = page.records || [];
    records.push(...batch);
    total = page.total ?? records.length;
    if (batch.length === 0) {
      break;
    }
    offset += batch.length;
  }
  return records;
}

async function getBusinessAssetDetail(assetId: string): Promise<AssetDetailVO> {
  const cached = detailCache.get(assetId);
  if (cached) {
    return cached;
  }
  const res = await envelopeRequest<AssetDetailVO>(`${API_ASSETS_V2}/detail`, {
    method: 'GET',
    cache: 'no-store',
    params: { assetId }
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

/** 新契约优先 domainCodes，同时回填主责 domainCode 兼容旧写入逻辑。 */
const withTermDomains = (payload: BusinessTermSavePayload): Record<string, unknown> => {
  const domainCodes = [...new Set([...(payload.domainCodes ?? []), ...(payload.domainCode ? [payload.domainCode] : [])])].filter(Boolean);
  const primary = payload.domainCode ?? domainCodes[0];
  return clean({
    ...payload,
    ...(primary ? { domainCode: primary } : {}),
    ...(domainCodes.length > 0 ? { domainCodes } : {})
  });
};

export const businessModelApi = {
  // ---------- 业务术语 ----------
  async pageTerms(params: TermPageParams): Promise<ApiResult<PageResult<BusinessTermSummaryVO>>> {
    const terms = (await loadAssetDetails('Concept')).map(toTermVO);
    const filtered = terms.filter(
      term =>
        matchesKeyword(
          [term.termCode, term.canonicalName, term.definition, ...term.aliases.map(alias => alias.alias)],
          params.keyword
        ) &&
        (!params.domainCode || term.domainCode === params.domainCode) &&
        (!params.status || term.status === params.status
          || (params.status === 'active' && term.status === 'published')) &&
        (!params.locale || term.locale === params.locale) &&
        (params.ambiguityFlag === undefined || String(term.ambiguityFlag) === params.ambiguityFlag)
    );
    filtered.sort((left, right) => left.termCode.localeCompare(right.termCode));
    return okResult(paginate(filtered, params.current, params.size));
  },

  async termDetail(code: string): Promise<ApiResult<BusinessTermVO>> {
    const conceptId = code.startsWith('concept:') ? code : `concept:${code}`;
    return okResult(toTermVO(await getBusinessAssetDetail(conceptId)));
  },

  async createTerm(payload: BusinessTermSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms`, {
      method: 'POST',
      body: JSON.stringify(withTermDomains(payload))
    });
  },

  async updateTerm(code: string, payload: BusinessTermSavePayload): Promise<ApiResult<AssetWriteOutcomeVO>> {
    detailCache.clear();
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}`, {
      method: 'PUT',
      body: JSON.stringify(withTermDomains(payload))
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
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/terms/${encodeURIComponent(code)}/approval`, {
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
      `${API_BASE_V2}/terms/${encodeURIComponent(termCode)}/aliases/${encodeURIComponent(aliasId)}/approval`,
      {
        method: 'POST',
        body: JSON.stringify(clean(payload ?? {}))
      }
    );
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

  /** 域编辑弹窗回填：读工作区头（scope=latest），与维护页草稿语义一致。 */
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
    return resultRequest<AssetWriteOutcomeVO>(`${API_BASE_V2}/domains/${encodeURIComponent(code)}/approval`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  }
};

export default businessModelApi;
