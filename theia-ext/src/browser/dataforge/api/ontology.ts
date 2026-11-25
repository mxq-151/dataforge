/**
 * 本体（ontology）API：实例读取与 TPC-DS 直连播种。
 *
 * 后端契约：POST /ontology/v1/instances/load（Result<OntologyResponse<InstanceLoadVO>>，camelCase）。
 */

import { request } from './index';

export interface OntologyError {
  code: string;
  message: string;
}

export interface OntologyMeta {
  instanceVersion?: number;
  closureEvaluated?: boolean;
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
  entityType: 'SourceEntity' | 'SourceField' | 'SubjectDomain' | string;
  scope: string;
  domainCode: string | null;
  name: string;
  shortName: string | null;
  status: string;
  revision: number;
  instanceVersion: number;
  updatedAt: string;
  payload: Record<string, unknown>;
  /** relationName → 目标 entityId 或 entityId 数组。 */
  relations: Record<string, string | string[]> | null;
}

export interface OntologyRelationEdge {
  entityId: string;
  relation: string;
  to: string;
}

export interface InstanceLoadVO {
  instanceVersion: number;
  entities: OntologyEntity[];
  relations: OntologyRelationEdge[];
  truncated: boolean;
}

export interface SeedResultVO {
  projectKey: string;
  ddlPath: string;
  tablesParsed: number;
  columnsParsed: number;
  domainCount: number;
  applied: number;
  idempotent: number;
  skipped: number;
  rejected: number;
  instanceVersion: number;
  messages: string[];
}

/**
 * 发布快照头。列表接口（GET /snapshots）只回头信息，entities 恒为空数组；
 * 单条查询（GET /snapshots/{id}）才会带回实体。
 */
export interface SnapshotVO {
  snapshotId: string;
  projectKey: string;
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
  projectKey: string;
  includeShared?: boolean;
  status?: string;
  limit?: number;
  offset?: number;
}

const API_BASE = '/api/ontology/v1';

export const ontologyApi = {
  async loadInstances(params: InstanceLoadParams): Promise<ApiResponseOf<InstanceLoadVO>> {
    return request<ApiResponseOf<InstanceLoadVO>>(`${API_BASE}/instances/load`, {
      method: 'POST',
      body: JSON.stringify({
        includeShared: false,
        status: 'confirmed',
        ...params
      })
    });
  },

  /**
   * 直连播种 TPC-DS 本体。后端返回外层 Result（无内层信封）：data 就是 SeedResultVO，
   * 不能按 outcome 判断成败——历史上按信封判断导致「导入失败： HTTP 200」的假阴性。
   */
  async seedTpcds(payload?: { projectKey?: string; ddlPath?: string }): Promise<PlainResult<SeedResultVO>> {
    return request<PlainResult<SeedResultVO>>(`${API_BASE}/seed/tpcds`, {
      method: 'POST',
      body: JSON.stringify(payload || {})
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
  async listSnapshots(params: { projectKey: string; limit?: number }): Promise<ApiResponseOf<SnapshotVO[]>> {
    return request<ApiResponseOf<SnapshotVO[]>>(`${API_BASE}/snapshots`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true,
      params: { projectKey: params.projectKey, limit: String(params.limit ?? 5) }
    });
  },

  /**
   * 发布快照：把当前态的 confirmed 实例固化成不可变快照（purpose=manual）。
   *
   * 这是「读方可用」的分界线——生成管线会自己建快照，直连播种（seed）不会，
   * 所以播种后要显式发布一次，req-dataset 才能按 snapshotId 读。
   */
  async publishSnapshot(payload: { projectKey: string; purpose?: string; label?: string }): Promise<ApiResponseOf<SnapshotVO>> {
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

/** 外层 Result 信封（无内层 OntologyResponse，如 POST /seed/tpcds）。 */
export interface PlainResult<T> {
  code: number;
  message: string;
  data: T | null;
}

export default ontologyApi;
