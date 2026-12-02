/**
 * 本体（ontology）API：库表资源读取与发布状态。
 *
 * 后端契约（camelCase，2026-11-28 v1→v2）：
 * - 资产读面：`/api/ontology/v2/assets`（清单/详情），按发布版 `publishVersion` 读取；
 * - 发布状态：`/api/ontology/v2/publish/current`、`/api/ontology/v2/publish/**`（外层 Result，无内层信封）；
 * - 模式版本：`/api/ontology/v2/schema-releases/latest`（与 v1 同构）。
 * - 统一信封：`{ code, message, data, meta? }`，不再有内层 `outcome`。
 *
 * v1 的 dataset-snapshots 已下线：`DatasetSnapshotService` 被删除，读方以发布版为唯一版本口径。
 */

import { envelopeRequest, resultRequest } from './envelope';
import type { ApiResult } from './envelope';

export type { OntologyMeta, OntologyError } from './envelope';

export interface PageVO<T> {
  records: T[];
  total: number;
  current: number;
  size: number;
}

/** 资产摘要（GET /v2/assets 列表行）。state 为资产生命周期态：draft / published / deleted。 */
export interface AssetSummaryVO {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: 'draft' | 'published' | 'deleted' | string;
  contentHash: string | null;
  /** 0=未删除；1=墓碑（仅 scope=latest 会出现）。 */
  deleteTag: number | null;
  /** 该行所属发布版；工作行为 -1。 */
  publishVersion: number | null;
  /** 资源首次入库时间；老接口不返回时为 undefined。 */
  createdAt?: string | null;
  /** 清单行这个版本的写入时间（最近一次内容变更）。 */
  updatedAt?: string | null;
  /** 资源内容（仅 includePayload=true 时返回；结构为 { payload, relations }）。 */
  payload?: Record<string, unknown> | null;
}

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

export interface ListAssetsParams {
  /** 资源类型（SourceEntity / SourceField / Metric / BusinessTerm…）。 */
  entityType: string;
  /** published=发布版快照（默认）；latest=当前头（含草稿标注）。 */
  scope?: 'latest' | 'published';
  /** published 口径的发布版本；缺省由后端解析当前发布版。 */
  publishVersion?: number;
  includeDeleted?: boolean;
  /** 是否附带资源内容（列表页要按类型展示摘要时开，避免逐条拉详情）。 */
  includePayload?: boolean;
  current?: number;
  size?: number;
}

const API_BASE_V2 = '/api/ontology/v2';

export const ontologyApi = {
  /** 按资源类型分页读发布版清单（只读自己关心的类型，不再拉全量实例图）。 */
  async listAssets(params: ListAssetsParams): Promise<ApiResult<PageVO<AssetSummaryVO>>> {
    return envelopeRequest<PageVO<AssetSummaryVO>>(`${API_BASE_V2}/assets`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType: params.entityType,
        scope: params.scope ?? 'published',
        current: String(params.current ?? 1),
        size: String(params.size ?? 200),
        ...(params.publishVersion !== undefined ? { publishVersion: String(params.publishVersion) } : {}),
        ...(params.includeDeleted ? { includeDeleted: 'true' } : {}),
        ...(params.includePayload ? { includePayload: 'true' } : {})
      }
    });
  },

  /** 单资产详情：表详情内联 fields，字段/注释/关系一次取回。 */
  async getAssetDetail(assetId: string, publishVersion?: number): Promise<ApiResult<AssetDetailVO>> {
    return envelopeRequest<AssetDetailVO>(`${API_BASE_V2}/assets`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        assetId,
        ...(publishVersion !== undefined ? { publishVersion: String(publishVersion) } : {})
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
