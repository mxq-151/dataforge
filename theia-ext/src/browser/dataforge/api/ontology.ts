/**
 * 本体（ontology）API：库表资源读取与发布状态。
 *
 * 后端契约（camelCase，2026-12-08 对接文档）：
 * - 已发布资源：`/api/ontology/v2/assets/published`（entityType 支持逗号分隔多类型 + offset/limit，
 *   includePayload 直接带回 `{ payload, relations }` 内容）；
 * - 全局发布：`/api/ontology/v2/releases/current|pending|precheck|versions`，执行发布为
 *   `POST /api/ontology/v2/releases`，投影重试为 `POST /releases/{version}/projection`；
 * - Ontology 词表/SHACL：`/api/ontology/v2/releases/schema/latest`。
 * - 工作区草稿/审批读面属于 `/assets`，与本模块的不可变发布读面严格区分。
 * - 统一信封：`{ code, message, data, meta? }`，业务失败由 request 抛出 ApiError。
 */

import { envelopeRequest, resultRequest } from './envelope';
import type { ApiResult } from './envelope';

export type { OntologyMeta, OntologyError } from './envelope';

/** 表详情内联的字段资产（后端 relations.hasField 展开，无需逐字段点查）。 */
export interface AssetFieldVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: string;
  contentHash: string | null;
  payload: Record<string, unknown>;
}

/** 单资产详情（GET /v2/assets?assetId=）。 */
export interface AssetDetailVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: string;
  contentHash: string | null;
  deleteTag: number | null;
  publishVersion: number | null;
  payload: Record<string, unknown>;
  relations: Record<string, string | string[]> | null;
  fields: AssetFieldVO[];
}

export interface SchemaReleaseVocabulary {
  releaseVersion: string;
  description?: string;
  /**
   * 实体类清单。v1.5 起含 `abstract: true` 的抽象父类（Rule / RuleContainer），
   * 只用于关系 domain/range 的类层次，**不计入实体数**（口径与后端 entityClassCount 一致）。
   */
  entityClasses: Array<{ name: string; label?: string; relations?: string[]; abstract?: boolean }>;
  /** v1.5 起 relations 允许 `domains[]`（如 hasRule 的双容器 domain），与单值 `domain` 二选一。 */
  relations: Array<{ name: string; domain?: string; domains?: string[]; range?: string; multiValued?: boolean }>;
  vocabularies: Record<string, unknown>;
}

export interface SchemaReleaseConstraints {
  releaseVersion: string;
  description?: string;
  shapes: Array<{
    targetClass: string;
    properties: Array<{ path: string; required?: boolean; enum?: string[]; minCount?: number }>;
  }>;
}

export interface SchemaReleaseVO {
  releaseVersion: string;
  checksumSha256: string;
  entityClassCount: number;
  relationCount: number;
  status: string;
  signature?: string;
  signatureAlg?: string;
  publishedAt: string;
  vocabulary: SchemaReleaseVocabulary | null;
  constraints: SchemaReleaseConstraints | null;
}

/** 当前/历史发布版摘要（/v2/publish/current、/v2/publish/**）。 */
export interface PublishVersionVO {
  status?: string;
  /** /publish/current 返回的兼容别名（与 publishVersion 同值）。 */
  stateRevision?: number;
  publishVersion: number;
  assetCount: number;
  contentHash: string | null;
  schemaRelease: string | null;
  projectionState: string | null;
  publishedAt: string | null;
  publishedBy: number | null;
  graphRetained?: boolean;
  assetDataRetained?: boolean;
}

/** 待发布增量（/v2/publish/pending）：当前工作区与最近一次成功发布版的差异。 */
export interface PublishPendingVO {
  /** 对比基线发布版；尚无发布记录时为 null。 */
  publishVersion: number | null;
  total: number;
  assets: PendingAssetVO[];
}

/** 单条待发布资产：changeType = added / modified / deleted。 */
export interface PendingAssetVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  changeType: 'added' | 'modified' | 'deleted' | string;
  state: string;
  contentHash: string | null;
  updatedAt?: string | null;
  payload?: Record<string, unknown> | null;
}

/** 发布结果：unchanged=true 表示内容未变化，后端复用上一发布版。 */
export interface PublishOutcomeVO {
  publishVersion: number;
  unchanged: boolean;
  assetCount: number;
  contentHash: string | null;
}

/**
 * 已发布资源条目（GET /v2/publish/assets 行）。
 *
 * 数据来自发布版引用行（assets_history）join 内容（assets_info）；
 * `payload` 是该发布版钉住版本的完整内容（`{ payload, relations }` 包一层，
 * 兼容播种器写入的裸属性包），`includePayload=false` 时为 null。
 * 发布版只含已发布资产，因此没有旧读面的 state/deleteTag 字段。
 */
export interface PublishedAssetVO {
  assetId: string;
  assetVersion: number;
  entityType: string;
  contentHash: string | null;
  payload: Record<string, unknown> | null;
  publishedAt: string | null;
}

/** 已发布资源清单（GET /v2/publish/assets）。entityType 回显请求的逗号分隔串。 */
export interface PublishedAssetsVO {
  publishVersion: number;
  entityType?: string;
  total: number;
  /** 兼容旧版返回；当前后端原始列表字段为 records，API 层统一映射到 assets。 */
  assets: PublishedAssetVO[];
  records?: PublishedAssetVO[];
}

export interface ListPublishedAssetsByIdsParams {
  /** 最多 50 个 assetId；传 assetIds 时 entityType 可省略（§7.2）。 */
  assetIds: string[];
  /** 发布版本；分析链路必须显式传递，缺省只用于首次探测。 */
  publishVersion?: number;
  /** 是否带回内容，默认 true。 */
  includePayload?: boolean;
}

export interface ListPublishedAssetsParams {
  /** 资源类型，支持逗号分隔多类型（如 CleaningRule,CleaningVersion）。 */
  entityType: string;
  /** 发布版本；缺省由后端解析当前对外可见版本。 */
  publishVersion?: number;
  /** 偏移量（按 asset_id 排序），默认 0。 */
  offset?: number;
  /** 单页条数，后端上限 100。 */
  limit?: number;
  /** 是否带回内容，默认 true；列表页减负可传 false。 */
  includePayload?: boolean;
}

/** 发布门禁违规；发布前检查与 409 data 数组共用此形状。 */
export interface PublishViolation {
  rule?: string;
  code?: string;
  assetId?: string;
  message: string;
  [key: string]: unknown;
}

export interface PublishPrecheckVO {
  passable: boolean;
  schemaRelease?: string | null;
  assetCount: number;
  violations: PublishViolation[];
}

export interface ProjectionResultVO {
  publishVersion: number;
  /** false 表示投影失败；数据库发布本身不回滚。 */
  projected: boolean;
  /** 实际完成态为 DONE；兼容文档中的 READY。 */
  projectionState: string;
  projectedTriples?: number | null;
  error?: string | null;
}

export interface BusinessSchemaVO {
  schemaVersion?: string;
  sourcePublishVersion?: number;
  builderVersion?: string;
  checksum?: string | null;
  status?: string;
  errorMessage?: string | null;
  generatedAt?: string | null;
  schema?: Record<string, unknown> | null;
}

export interface SearchHit {
  assetId: string;
  assetVersion?: number;
  entityType: string;
  name?: string | null;
  score?: number | null;
}

export interface SearchResultVO {
  publishVersion: number;
  query?: string;
  hits: SearchHit[];
  relaxed?: boolean;
  channels?: unknown;
  total?: number;
}

export interface SparqlResultVO {
  kind: 'select' | 'ask' | string;
  columns?: string[];
  rows?: Array<Record<string, string>>;
  booleanValue?: boolean | null;
  truncated?: boolean;
}

export interface ReasoningCapabilityVO {
  engine?: string;
  profile?: string;
  intents: string[];
  maxDepth?: number;
  maxLimit?: number;
  [key: string]: unknown;
}

export interface ReasoningResultVO {
  inferences: unknown[];
  truncated?: boolean;
  unsupported?: string[];
  unknownSeeds?: string[];
  scannedTriples?: number;
  [key: string]: unknown;
}

export interface VectorIndexStatusVO {
  modelId?: string | null;
  ready?: boolean;
  lastRun?: string | null;
  currentVersion?: {
    publishVersion?: number;
    expectedAssets?: number;
    searchableVectors?: number;
    missingVectors?: number;
    complete?: boolean;
  } | null;
  versions?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface LineageSyncResultVO {
  taskCount: number;
  edgeCount: number;
  unmappedDatasets: string[];
}

const API_BASE_V2 = '/api/ontology/v2';
const RELEASES_BASE = `${API_BASE_V2}/releases`;

export const ontologyApi = {
  /**
   * 已发布资源清单（唯一发布版读面）：按实体类型分页查询指定发布版中的资源。
   *
   * entityType 支持逗号分隔多类型（一次请求拉 CleaningRule,CleaningVersion）；
   * includePayload=true 时 payload 直接带回 `{ payload, relations }` 内容，
   * 列表页无需再逐条取详情。尚无发布版本时后端返回 404（E_PUBLISH_VERSION_NOT_FOUND）。
   */
  async listPublishedAssets(params: ListPublishedAssetsParams): Promise<ApiResult<PublishedAssetsVO>> {
    const res = await resultRequest<PublishedAssetsVO & { records?: PublishedAssetVO[]; list?: PublishedAssetVO[] }>(`${API_BASE_V2}/assets/published`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType: params.entityType,
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 100),
        ...(params.publishVersion !== undefined ? { publishVersion: String(params.publishVersion) } : {}),
        ...(params.includePayload !== undefined ? { includePayload: String(params.includePayload) } : {})
      }
    });
    const data = res.data ?? { publishVersion: 0, total: 0, assets: [] };
    const assets = data.records ?? data.assets ?? data.list ?? [];
    return { ...res, data: { ...data, assets, records: assets } };
  },

  /** 最新 Ontology 词表/SHACL 发布包（不是业务动态 Schema）。 */
  /**
   * 按 assetId 集合读取已发布内容（分析读面唯一入口）。
   *
   * 与「检索引擎 A 版、详情读当前头」的混合读取严格区分：本方法只读指定
   * publishVersion 的不可变发布版，不会混入工作区草稿/当前头（§7.2）。
   */
  async listPublishedAssetsByIds(params: ListPublishedAssetsByIdsParams): Promise<ApiResult<PublishedAssetsVO>> {
    const assetIds = params.assetIds.filter(Boolean).slice(0, 50);
    const res = await resultRequest<PublishedAssetsVO & { records?: PublishedAssetVO[]; list?: PublishedAssetVO[] }>(`${API_BASE_V2}/assets/published`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        assetIds: assetIds.join(','),
        limit: '100',
        ...(params.publishVersion !== undefined ? { publishVersion: String(params.publishVersion) } : {}),
        includePayload: String(params.includePayload ?? true)
      }
    });
    const data = res.data ?? { publishVersion: 0, total: 0, assets: [] };
    const assets = data.records ?? data.assets ?? data.list ?? [];
    return { ...res, data: { ...data, assets, records: assets } };
  },

  async getLatestSchemaRelease(): Promise<ApiResult<SchemaReleaseVO>> {
    return envelopeRequest<SchemaReleaseVO>(`${RELEASES_BASE}/schema/latest`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 当前全局发布版；尚未发布时后端可能返回 404。 */
  async getPublishCurrent(): Promise<ApiResult<PublishVersionVO>> {
    return resultRequest<PublishVersionVO>(`${RELEASES_BASE}/current`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true
    });
  },

  /** 待发布增量：只含已审批但尚未进入全局发布版的新增/修改。 */
  async getPublishPending(): Promise<ApiResult<PublishPendingVO>> {
    return resultRequest<PublishPendingVO>(`${RELEASES_BASE}/pending`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 发布前只读检查；passable=true 才建议执行全局发布。 */
  async getPublishPrecheck(): Promise<ApiResult<PublishPrecheckVO>> {
    return resultRequest<PublishPrecheckVO>(`${RELEASES_BASE}/precheck`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 发布历史（倒序，供面板展示最近发布）。 */
  async listPublishVersions(limit = 5): Promise<ApiResult<PublishVersionVO[]>> {
    return resultRequest<PublishVersionVO[]>(`${RELEASES_BASE}`, {
      method: 'GET',
      cache: 'no-store',
      params: { limit: String(limit) }
    });
  },

  async getPublishVersion(publishVersion: number): Promise<ApiResult<PublishVersionVO>> {
    return resultRequest<PublishVersionVO>(`${RELEASES_BASE}/${publishVersion}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /**
   * 全库发布：把当前工作区固化成不可变发布版。
   *
   * 门禁拒绝时后端返回 HTTP 200 + 业务码 409，`request` 会抛 ApiError(code=409)，
   * 违规列表在 `error.data`；调用方据此展示具体原因，不做成功兜底。
   */
  async publish(): Promise<ApiResult<PublishOutcomeVO & { warning?: string | null }>> {
    return resultRequest<PublishOutcomeVO & { warning?: string | null }>(`${RELEASES_BASE}`, {
      method: 'POST'
    });
  },

  /** 发布图未就绪或投影失败后，按指定成功发布版重试投影。 */
  async retryProjection(publishVersion: number): Promise<ApiResult<ProjectionResultVO>> {
    return resultRequest<ProjectionResultVO>(`${RELEASES_BASE}/${publishVersion}/projection`, {
      method: 'POST'
    });
  },

  // ---------- 发布态消费：业务 Schema / 搜索 / 图 / 推理 ----------

  async getLatestBusinessSchema(): Promise<ApiResult<BusinessSchemaVO>> {
    return resultRequest<BusinessSchemaVO>(`${RELEASES_BASE}/business-schemas/latest`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true
    });
  },

  async getBusinessSchema(publishVersion: number): Promise<ApiResult<BusinessSchemaVO>> {
    return resultRequest<BusinessSchemaVO>(`${RELEASES_BASE}/business-schemas/${publishVersion}`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true
    });
  },

  async listBusinessSchemas(offset = 0, limit = 20): Promise<ApiResult<BusinessSchemaVO[]>> {
    return resultRequest<BusinessSchemaVO[]>(`${RELEASES_BASE}/business-schemas`, {
      method: 'GET',
      cache: 'no-store',
      params: { offset: String(offset), limit: String(limit) }
    });
  },

  async searchResources(payload: {
    publishVersion?: number;
    query: string;
    entityType?: string;
    limit?: number;
    offset?: number;
    filters?: Record<string, string>;
  }): Promise<ApiResult<SearchResultVO>> {
    return resultRequest<SearchResultVO>(`${API_BASE_V2}/search/resources`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async querySparql(payload: {
    publishVersion?: number;
    query: string;
    limit?: number;
    timeoutMs?: number;
  }): Promise<ApiResult<SparqlResultVO>> {
    return resultRequest<SparqlResultVO>(`${API_BASE_V2}/graph/sparql`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async validateGraph(payload: {
    publishVersion?: number;
    entityIds?: string[];
    entityTypes?: string[];
    entities?: unknown[];
  }): Promise<ApiResult<Record<string, unknown>>> {
    return resultRequest<Record<string, unknown>>(`${API_BASE_V2}/graph/validation`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async getReasoningCapabilities(): Promise<ApiResult<ReasoningCapabilityVO>> {
    return resultRequest<ReasoningCapabilityVO>(`${API_BASE_V2}/reasoning/capabilities`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async infer(payload: {
    publishVersion?: number;
    intent: string;
    seeds: string[];
    relations?: string[];
    depth?: number;
    limit?: number;
    minConfidence?: number;
    [key: string]: unknown;
  }): Promise<ApiResult<ReasoningResultVO>> {
    return resultRequest<ReasoningResultVO>(`${API_BASE_V2}/reasoning/inferences`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async getVectorIndexStatus(): Promise<ApiResult<VectorIndexStatusVO>> {
    return resultRequest<VectorIndexStatusVO>(`${API_BASE_V2}/indexes/vectors/status`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async rebuildVectorIndex(publishVersion?: number): Promise<ApiResult<Record<string, unknown>>> {
    return resultRequest<Record<string, unknown>>(`${API_BASE_V2}/indexes/vectors/rebuild`, {
      method: 'POST',
      ...(publishVersion === undefined ? {} : { body: JSON.stringify({ publishVersion }) })
    });
  },

  async syncLineage(): Promise<ApiResult<LineageSyncResultVO>> {
    return resultRequest<LineageSyncResultVO>(`${API_BASE_V2}/lineage/sync`, {
      method: 'POST'
    });
  }
};

export default ontologyApi;
