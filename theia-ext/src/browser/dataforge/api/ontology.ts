/**
 * 本体（ontology）API：库表资源读取与快照发布。
 *
 * 后端契约（camelCase）：
 * - 所有接口统一返回 `Result<OntologyEnvelope<T>>`；本模块的 `envelopeRequest`
 *   负责拆掉内层信封，向上层直接返回 `data`；
 * - GET /ontology/v1/assets?entityType=SourceEntity&scope=published：按资源类型分页读发布版清单；
 * - GET /ontology/v1/assets?assetId=xxx：读单资产详情（payload + relations，表详情内联 fields）。
 *
 * 2026-11-28 起不再提供 /instances/load 全量实例读面：本体是全局单图，
 * 页面按需读取自己关心的资源类型，不再一次性拉全部实体。
 */

import { envelopeRequest } from './envelope';
import type { ApiResult } from './envelope';

export type { OntologyEnvelope, OntologyMeta, OntologyError } from './envelope';

export interface OntologyEntity {
  entityId: string;
  entityType: 'SourceEntity' | 'SourceField' | string;
  name: string;
  shortName: string | null;
  /** 资产生命周期态：draft / published / deleted。 */
  status: 'draft' | 'published' | 'deleted' | string;
  revision: number;
  instanceVersion: number;
  updatedAt: string;
  payload: Record<string, unknown>;
  /** relationName → 目标 entityId 或 entityId 数组。 */
  relations: Record<string, string | string[]> | null;
}

export interface PageVO<T> {
  records: T[];
  total: number;
  current: number;
  size: number;
}

/** 资产摘要（GET /assets 列表行）。state 为资产生命周期态：draft / published / deleted。 */
export interface AssetSummaryVO {
  assetId: string;
  entityType: string;
  versionNo: number;
  state: 'draft' | 'published' | 'deleted' | string;
  contentHash: string | null;
  deletedAt: string | null;
  reason: string | null;
  lastPublishedVersion: number | null;
}

/** 表详情内联的字段资产（后端 relations.hasField 展开，无需逐字段点查）。 */
export interface AssetFieldVO {
  assetId: string;
  entityType: string;
  versionNo: number;
  state: string;
  contentHash: string | null;
  payload: Record<string, unknown>;
}

/** 单资产详情（GET /assets?assetId=）。deprecated 来自 payload.replacedBy。 */
export interface AssetDetailVO {
  assetId: string;
  entityType: string;
  versionNo: number;
  state: string;
  contentHash: string | null;
  modelVersion: number | null;
  deprecated: boolean;
  replacedBy: unknown;
  deprecationNote: string | null;
  payload: Record<string, unknown>;
  relations: Record<string, string | string[]> | null;
  fields: AssetFieldVO[];
}

/**
 * 发布快照头。列表接口（GET /dataset-snapshots）只回头信息，entities 恒为空数组；
 * 单条查询（GET /dataset-snapshots/{id}）才会带回实体。
 */
export interface DatasetSnapshotVO {
  snapshotId: string;
  purpose: string | null;
  label: string | null;
  instanceVersion: number | null;
  entityCount: number | null;
  createdAt: string | null;
  createdBy?: number | null;
  entities?: OntologyEntity[];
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

export interface ListAssetsParams {
  /** 资源类型（SourceEntity / SourceField / Metric / BusinessTerm…）。 */
  entityType: string;
  /** latest=每资产 editHead；published=模型清单口径（默认 latest，页面用 published）。 */
  scope?: 'latest' | 'published';
  /** published 口径可钉历史状态修订；缺省最新。 */
  modelVersion?: number;
  includeDeleted?: boolean;
  current?: number;
  size?: number;
}

const API_BASE = '/api/ontology/v1';

export const ontologyApi = {
  /** 按资源类型分页读清单（只读自己关心的类型，不再拉全量实例图）。 */
  async listAssets(params: ListAssetsParams): Promise<ApiResult<PageVO<AssetSummaryVO>>> {
    return envelopeRequest<PageVO<AssetSummaryVO>>(`${API_BASE}/assets`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType: params.entityType,
        scope: params.scope ?? 'published',
        current: String(params.current ?? 1),
        size: String(params.size ?? 200),
        ...(params.modelVersion !== undefined ? { modelVersion: String(params.modelVersion) } : {}),
        ...(params.includeDeleted ? { includeDeleted: 'true' } : {})
      }
    });
  },

  /** 单资产详情：表详情内联 fields，字段/注释/关系一次取回。 */
  async getAssetDetail(assetId: string, modelVersion?: number): Promise<ApiResult<AssetDetailVO>> {
    return envelopeRequest<AssetDetailVO>(`${API_BASE}/assets`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        assetId,
        ...(modelVersion !== undefined ? { modelVersion: String(modelVersion) } : {})
      }
    });
  },

  /** 最新已发布的模式版本（OWL 词汇 + SHACL 形状，g:vocab/{v} 与 g:shapes/{v} 的目录原文）。 */
  async getLatestSchemaRelease(): Promise<ApiResult<SchemaReleaseVO>> {
    return envelopeRequest<SchemaReleaseVO>(`${API_BASE}/schema-releases/latest`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /**
   * 快照目录（按创建时间倒序，只回头信息）。
   * 旧后端没有该 GET 接口时抛 ApiError(404/405)，调用方按「不支持」降级。
   */
  async listDatasetSnapshots(params: { limit?: number } = {}): Promise<ApiResult<DatasetSnapshotVO[]>> {
    return envelopeRequest<DatasetSnapshotVO[]>(`${API_BASE}/dataset-snapshots`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true,
      params: { limit: String(params.limit ?? 5) }
    });
  },

  /**
   * 发布快照：把当前态的 confirmed 实例固化成不可变快照（purpose=manual）。
   *
   * 这是「读方可用」的分界线——生成管线会自己建快照，直连播种（seed）不会，
   * 所以播种后要显式发布一次，req-dataset 才能按 snapshotId 读。
   */
  async createDatasetSnapshot(payload: { purpose?: string; label?: string } = {}): Promise<ApiResult<DatasetSnapshotVO>> {
    return envelopeRequest<DatasetSnapshotVO>(`${API_BASE}/dataset-snapshots`, {
      method: 'POST',
      body: JSON.stringify({
        purpose: 'manual',
        label: `panel:${new Date().toISOString()}`,
        ...payload
      })
    });
  }
};

export default ontologyApi;
