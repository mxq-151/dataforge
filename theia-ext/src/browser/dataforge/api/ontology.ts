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

export interface ReleaseVocabulary {
  releaseVersion: string;
  description?: string;
  entityClasses: Array<{ name: string; label?: string; relations?: string[] }>;
  relations: Array<{ name: string; domain?: string; range?: string; multiValued?: boolean }>;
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

  async seedTpcds(payload?: { projectKey?: string; ddlPath?: string }): Promise<ApiResponseOf<SeedResultVO>> {
    return request<ApiResponseOf<SeedResultVO>>(`${API_BASE}/seed/tpcds`, {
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
  }
};

type ApiResponseOf<T> = {
  code: number;
  message: string;
  data: OntologyEnvelope<T> | null;
};

export default ontologyApi;
