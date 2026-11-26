/**
 * 本体（ontology）API：实例读取与快照发布。
 *
 * 后端契约：POST /ontology/v1/instances/load（Result<OntologyResponse<InstanceLoadVO>>，camelCase）。
 * 2026-11-25 起本体为全局单图：无 projectKey/domainCode/scope 概念，
 * 表可见性由数据权限决定，本模块不做权限过滤。
 *
 * 2026-11-26 后端改版（v1.8 之后）：
 * - `status` 由「实体确认态 confirmed」改为「资产生命周期态」，只接受 published / deleted，
 *   传 confirmed 会返回 `E_INVALID_REQUEST: load 的 status 只支持 published/deleted`；
 * - 关系边起点字段由 `entityId` 改名为 `from`；
 * - meta 增加 stale / partial / degraded / warnings / baselineVersion 等降级信号，
 *   实例图可能被 `limit` 截断（`truncated=true`），调用方必须显式提示。
 */

import { request } from './index';

export interface OntologyError {
  code: string;
  message: string;
}

export interface OntologyMeta {
  instanceVersion?: number;
  baselineVersion?: number | null;
  releaseVersion?: string | null;
  shapesGraph?: string | null;
  enforced?: boolean | null;
  closureEvaluated?: boolean | null;
  /** 实例图落后于最新模型版本（读到的不是最新态）。 */
  stale?: boolean;
  /** 依赖的图存储/推理降级（结果仍返回，但可能不完整）。 */
  degraded?: boolean;
  /** 本次返回被分页/上限截断。 */
  partial?: boolean;
  warnings?: string[];
  elapsedMs?: number;
}

/** 本体接口四态外壳：ok | unavailable | not_implemented | failed。 */
export interface OntologyEnvelope<T> {
  outcome: 'ok' | 'unavailable' | 'not_implemented' | 'failed';
  retryable: boolean;
  data: T | null;
  error: OntologyError | null;
  meta: OntologyMeta | null;
}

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

export interface OntologyRelationEdge {
  /** 起点 entityId（旧后端字段名为 entityId，2026-11-26 起改为 from）。 */
  from: string;
  relation: string;
  to: string;
}

export interface InstanceLoadVO {
  instanceVersion: number;
  entities: OntologyEntity[];
  relations: OntologyRelationEdge[];
  truncated: boolean;
}

/**
 * 发布快照头。列表接口（GET /snapshots）只回头信息，entities 恒为空数组；
 * 单条查询（GET /snapshots/{id}）才会带回实体。
 */
export interface SnapshotVO {
  snapshotId: string;
  purpose: string | null;
  label: string | null;
  instanceVersion: number | null;
  entityCount: number | null;
  createdAt: string | null;
  createdBy?: number | null;
  entities?: OntologyEntity[];
}

export interface ReleaseVocabulary {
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

export interface ReleaseConstraints {
  releaseVersion: string;
  description?: string;
  shapes: Array<{
    targetClass: string;
    properties: Array<{ path: string; required?: boolean; enum?: string[]; minCount?: number }>;
  }>;
}

export interface ReleaseDetailVO {
  releaseVersion: string;
  checksumSha256: string;
  entityClassCount: number;
  relationCount: number;
  status: string;
  signature?: string;
  signatureAlg?: string;
  publishedAt: string;
  vocabulary: ReleaseVocabulary | null;
  constraints: ReleaseConstraints | null;
}

export interface InstanceLoadParams {
  /** 生命周期态：只允许 published / deleted（后端不再接受 confirmed）。 */
  status?: 'published' | 'deleted';
  /** 按实体类过滤（如 ['SourceEntity']），不传=全部。 */
  entityTypes?: string[];
  /** 按 entityId 精确取，命中即返回。 */
  entityIds?: string[];
  limit?: number;
  offset?: number;
}

const API_BASE = '/api/ontology/v1';

/**
 * 单次拉取的实体上限。本体是全局单图，面板需要完整树，所以取一个足够大的值；
 * 超过这个量说明该换服务端分页/检索，后端会以 truncated=true 告知，由面板提示。
 */
export const ONTOLOGY_LOAD_LIMIT = 2000;

export const ontologyApi = {
  async loadInstances(params: InstanceLoadParams = {}): Promise<ApiResponseOf<InstanceLoadVO>> {
    return request<ApiResponseOf<InstanceLoadVO>>(`${API_BASE}/instances/load`, {
      method: 'POST',
      body: JSON.stringify({
        status: 'published',
        limit: ONTOLOGY_LOAD_LIMIT,
        ...params
      })
    });
  },

  /** 最新已发布的本体约束包（OWL 词汇 + SHACL 形状，g:vocab/{v} 与 g:shapes/{v} 的目录原文）。 */
  async latestRelease(): Promise<ApiResponseOf<ReleaseDetailVO>> {
    return request<ApiResponseOf<ReleaseDetailVO>>(`${API_BASE}/releases/latest`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /**
   * 快照目录（按创建时间倒序，只回头信息）。
   * 旧后端没有该 GET 接口时抛 ApiError(404/405)，调用方按「不支持」降级。
   */
  async listSnapshots(params: { limit?: number } = {}): Promise<ApiResponseOf<SnapshotVO[]>> {
    return request<ApiResponseOf<SnapshotVO[]>>(`${API_BASE}/snapshots`, {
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
  async publishSnapshot(payload: { purpose?: string; label?: string } = {}): Promise<ApiResponseOf<SnapshotVO>> {
    return request<ApiResponseOf<SnapshotVO>>(`${API_BASE}/snapshots`, {
      method: 'POST',
      body: JSON.stringify({
        purpose: 'manual',
        label: `panel:${new Date().toISOString()}`,
        ...payload
      })
    });
  }
};

type ApiResponseOf<T> = {
  code: number;
  message: string;
  data: OntologyEnvelope<T> | null;
};

export default ontologyApi;
