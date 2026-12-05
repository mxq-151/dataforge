/**
 * 本体（ontology）API：库表资源读取与发布状态。
 *
 * 后端契约（camelCase，2026-11-28 v1→v2）：
 * - 已发布资源读面：`/api/ontology/v2/publish/assets`（按 entityType 逗号分隔多类型 + offset/limit
 *   分页，includePayload 直接带回 `{ payload, relations }` 内容；2026-12 起旧 `/v2/assets`
 *   清单/详情读面已下线）；
 * - 发布状态：`/api/ontology/v2/publish/current`、`/api/ontology/v2/publish/**`（外层 Result，无内层信封）；
 * - 模式版本：`/api/ontology/v2/schema-releases/latest`（与 v1 同构）。
 * - 统一信封：`{ code, message, data, meta? }`，不再有内层 `outcome`。
 *
 * v1 的 dataset-snapshots 已下线：`DatasetSnapshotService` 被删除，读方以发布版为唯一版本口径。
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
  entityType: string;
  total: number;
  assets: PublishedAssetVO[];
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

const API_BASE_V2 = '/api/ontology/v2';

export const ontologyApi = {
  /**
   * 已发布资源清单（唯一发布版读面）：按实体类型分页查询指定发布版中的资源。
   *
   * entityType 支持逗号分隔多类型（一次请求拉 CleaningRule,CleaningVersion）；
   * includePayload=true 时 payload 直接带回 `{ payload, relations }` 内容，
   * 列表页无需再逐条取详情。尚无发布版本时后端返回 404（E_PUBLISH_VERSION_NOT_FOUND）。
   */
  async listPublishedAssets(params: ListPublishedAssetsParams): Promise<ApiResult<PublishedAssetsVO>> {
    return resultRequest<PublishedAssetsVO>(`${API_BASE_V2}/publish/assets`, {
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
  },

  /** 最新已发布的模式版本（OWL 词汇 + SHACL 形状）。 */
  async getLatestSchemaRelease(): Promise<ApiResult<SchemaReleaseVO>> {
    return envelopeRequest<SchemaReleaseVO>(`${API_BASE_V2}/schema-releases/latest`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 当前发布版（无内层信封）。 */
  async getPublishCurrent(): Promise<ApiResult<PublishVersionVO>> {
    return resultRequest<PublishVersionVO>(`${API_BASE_V2}/publish/current`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 待发布增量：对比最近一次成功发布版的真实变更（新增/修改/删除）。 */
  async getPublishPending(): Promise<ApiResult<PublishPendingVO>> {
    return resultRequest<PublishPendingVO>(`${API_BASE_V2}/publish/pending`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 发布历史（倒序，供面板展示最近发布）。 */
  async listPublishVersions(limit = 5): Promise<ApiResult<PublishVersionVO[]>> {
    return resultRequest<PublishVersionVO[]>(`${API_BASE_V2}/publish/versions`, {
      method: 'GET',
      cache: 'no-store',
      params: { limit: String(limit) }
    });
  },

  /**
   * 全库发布：把当前工作区固化成不可变发布版。
   *
   * 门禁拒绝时后端返回 HTTP 200 + 业务码 409，`request` 会抛 ApiError(code=409)，
   * 违规列表在 `error.data`；调用方据此展示具体原因，不做成功兜底。
   */
  async publish(): Promise<ApiResult<PublishOutcomeVO>> {
    return resultRequest<PublishOutcomeVO>(`${API_BASE_V2}/publish`, {
      method: 'POST',
      body: JSON.stringify({})
    });
  }
};

export default ontologyApi;
