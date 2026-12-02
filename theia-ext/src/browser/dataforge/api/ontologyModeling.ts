/**
 * 业务本体建模（Modeling Session）API。
 *
 * 后端契约见 dataforge-server `ModelingController`：
 * - `/api/ontology/v2/modeling/**` 只返回外层 `Result<T>`，因此统一走 `resultRequest`；
 * - 建模输入只接受平台已创建、元数据已同步的表（先 POST ddl-contexts，再建会话）；
 * - Agent 只产出 ModelSpec 草稿，应用/审批/发布仍由后端门禁控制。
 */

import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';

const API_BASE = '/api/ontology/v2/modeling';

// ---------------------------------------------------------------------------
// DDL 上下文
// ---------------------------------------------------------------------------

export interface DdlContextColumn {
  name: string;
  type: string;
  comment?: string | null;
  nullable: boolean;
  primaryKey: boolean;
  fieldAssetId: string;
}

export interface DdlContextConstraint {
  type: string;
  name: string;
  columns: string[];
  refTable?: string | null;
  refColumns?: string[];
  confidence?: string | null;
}

export interface DdlContextEntityRef {
  entityCode: string;
  name: string;
  entityKind?: string | null;
  domainCodes?: string[];
}

export interface DdlContextTable {
  tableAssetId: string;
  sourceAssetVersion?: number | null;
  databaseName: string;
  tableName: string;
  tableComment?: string | null;
  tableKind?: string | null;
  businessDomains?: string[];
  columns: DdlContextColumn[];
  constraints: DdlContextConstraint[];
  existingEntities: DdlContextEntityRef[];
  normalizedDdl?: string | null;
}

export interface DdlContextReferencedTable {
  tableAssetId: string;
  tableName: string;
  existingEntities: DdlContextEntityRef[];
}

export interface DdlContextDomain {
  domainCode: string;
  name: string;
}

export interface DdlContext {
  digest: string;
  datasourceId: number;
  databaseName: string;
  tables: DdlContextTable[];
  referencedTables: DdlContextReferencedTable[];
  existingDomains: DdlContextDomain[];
}

// ---------------------------------------------------------------------------
// ModelSpec（Agent 与人工编辑共用契约）
// ---------------------------------------------------------------------------

export type EntityKind = 'master' | 'event' | 'reference' | 'relationship';
export type Cardinality = 'one_to_one' | 'one_to_many' | 'many_to_one' | 'many_to_many';
export type AttributeRole = 'natural_key' | 'descriptor' | 'measure';

/** 概念推导方式，与 agentkit model-spec 保持一致。 */
export type DerivationKind =
  | 'declared_fk'
  | 'identity_merge'
  | 'aggregation'
  | 'time_split'
  | 'value_enum'
  | 'geo_rollup'
  | 'business_inference';

/** 概念本质：物理实体 / 派生概念 / 枚举概念 / 角色 / 抽象父类。 */
export type EntityNature = 'physical' | 'derived' | 'enumerated' | 'role' | 'abstract';

export interface ModelSpecDomain {
  domainCode: string;
  name: string;
  description?: string;
  owner?: string;
}

export interface ModelSpecAttribute {
  attributeCode: string;
  name: string;
  sourceFieldId?: string;
  role?: AttributeRole | null;
  required?: boolean;
}

/** 派生概念的来源证据。 */
export interface ModelSpecDerivationSource {
  tableAssetId?: string;
  fieldIds?: string[];
  columns?: string[];
  note?: string;
}

/** 枚举概念中的一个个体。 */
export interface ModelSpecEnumIndividual {
  code: string;
  label: string;
  description?: string;
  terminal?: boolean;
}

export interface ModelSpecEntity {
  entityCode: string;
  name: string;
  entityKind?: EntityKind;
  description?: string;
  grain?: string;
  domainCodes: string[];
  representedBy: string[];
  naturalKey: string[];
  attributes: ModelSpecAttribute[];
  entityNature?: EntityNature;
  derivationKind?: DerivationKind;
  derivationNote?: string;
  derivationSources?: ModelSpecDerivationSource[];
  abstract?: boolean;
  subClassOf?: string[];
  enumIndividuals?: ModelSpecEnumIndividual[];
}

export interface ModelSpecEvidence {
  tableAssetId: string;
  constraintName?: string;
  fromColumns: string[];
  toColumns: string[];
}

export interface ModelSpecRelation {
  relationCode: string;
  name: string;
  fromEntity: string;
  toEntity: string;
  cardinality: Cardinality;
  fromRole?: string;
  toRole?: string;
  optional?: boolean;
  confidence?: string;
  domainCodes?: string[];
  evidence: ModelSpecEvidence[];
  derivation?: DerivationKind;
  derivationNote?: string;
  inverseOf?: string;
}

export interface ModelSpecTerm {
  termCode: string;
  canonicalName: string;
  locale?: string;
  owner?: string;
}

export interface ModelOpenQuestion {
  question: string;
  category: string;
  blocking?: boolean;
  targetRef?: string;
  status?: 'open' | 'answered' | 'deferred';
}

export interface ModelSpec {
  specVersion: string;
  domains: ModelSpecDomain[];
  entities: ModelSpecEntity[];
  relations: ModelSpecRelation[];
  terms: ModelSpecTerm[];
  openQuestions: ModelOpenQuestion[];
  provenance?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 会话与修订
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning' | 'conflict' | string;
  path: string;
  message: string;
  entityCode?: string | null;
}

export interface ModelValidation {
  ok: boolean;
  issues: ValidationIssue[];
}

export interface ModelingRevision {
  revisionNo: number;
  kind: 'AGENT' | 'HUMAN' | 'APPLY' | string;
  modelSpec?: ModelSpec | null;
  validation?: ModelValidation | null;
  agentMeta?: Record<string, unknown> | null;
  createdBy?: number | null;
  createdAt?: string | null;
}

export interface ModelingSession {
  id: number;
  title: string;
  status: string;
  datasourceId?: number | null;
  databaseName?: string | null;
  ddlDigest: string;
  currentRevisionNo?: number | null;
  assetMap?: Record<string, unknown> | null;
  publishVersion?: number | null;
  createdBy?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  revision?: ModelingRevision | null;
}

export interface ModelingSessionPage {
  records: ModelingSession[];
  total: number;
}

export interface ModelingApplyResult {
  status: string;
  created: number;
  updated: number;
  skipped: number;
  assets: Array<{ type: string; code: string; assetId: string; assetVersion?: number | null }>;
  conflicts: Array<{ code: string; existingCode: string; action: string; message: string }>;
  assetMap?: unknown;
}

export interface ModelingDriftResult {
  tables: Array<{
    tableAssetId: string;
    tableName: string;
    status: 'UNCHANGED' | 'CHANGED' | 'DELETED' | string;
    entityCodes: string[];
    relationCodes: string[];
  }>;
}

export interface ModelingPublishResult {
  publishVersion: number;
  unchanged: boolean;
  schemaVersion: string;
  warning?: string | null;
}

const jsonInit = (method: string, body?: unknown): RequestOptions => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});

export const ontologyModelingApi = {
  async buildDdlContext(payload: { datasourceId: number; databaseName: string; tables: string[] }): Promise<ApiResult<DdlContext>> {
    return resultRequest<DdlContext>(`${API_BASE}/ddl-contexts`, jsonInit('POST', payload));
  },

  async getDdlContext(digest: string): Promise<ApiResult<DdlContext>> {
    return resultRequest<DdlContext>(`${API_BASE}/ddl-contexts/${encodeURIComponent(digest)}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async createSession(payload: { ddlDigest: string; title: string }): Promise<ApiResult<ModelingSession>> {
    return resultRequest<ModelingSession>(`${API_BASE}/sessions`, jsonInit('POST', payload));
  },

  async listSessions(params: { keyword?: string; offset?: number; limit?: number } = {}): Promise<ApiResult<ModelingSessionPage>> {
    return resultRequest<ModelingSessionPage>(`${API_BASE}/sessions`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        ...(params.keyword ? { keyword: params.keyword } : {}),
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 50)
      }
    });
  },

  async getSession(id: number): Promise<ApiResult<ModelingSession>> {
    return resultRequest<ModelingSession>(`${API_BASE}/sessions/${id}`, { method: 'GET', cache: 'no-store' });
  },

  async saveRevision(
    id: number,
    payload: { modelSpec: ModelSpec; expectedRevisionNo: number; kind?: 'AGENT' | 'HUMAN'; agentMeta?: Record<string, unknown> }
  ): Promise<ApiResult<{ revisionNo: number; kind: string; status: string }>> {
    return resultRequest(`${API_BASE}/sessions/${id}/revisions`, jsonInit('POST', payload));
  },

  async listRevisions(id: number): Promise<ApiResult<ModelingRevision[]>> {
    return resultRequest<ModelingRevision[]>(`${API_BASE}/sessions/${id}/revisions`, { method: 'GET', cache: 'no-store' });
  },

  async validate(id: number): Promise<ApiResult<ModelValidation>> {
    return resultRequest<ModelValidation>(`${API_BASE}/sessions/${id}/validate`, jsonInit('POST'));
  },

  async apply(id: number, payload: { autoApprove?: boolean; overwritePublished?: boolean } = {}): Promise<ApiResult<ModelingApplyResult>> {
    return resultRequest<ModelingApplyResult>(`${API_BASE}/sessions/${id}/apply`, jsonInit('POST', payload));
  },

  async approve(id: number): Promise<ApiResult<Array<{ assetId: string; assetVersion: number; contentHash?: string | null }>>> {
    return resultRequest(`${API_BASE}/sessions/${id}/approve`, jsonInit('POST'));
  },

  async publish(id: number): Promise<ApiResult<ModelingPublishResult>> {
    return resultRequest<ModelingPublishResult>(`${API_BASE}/sessions/${id}/publish`, jsonInit('POST'));
  },

  async cancel(id: number): Promise<ApiResult<ModelingSession>> {
    return resultRequest<ModelingSession>(`${API_BASE}/sessions/${id}/cancel`, jsonInit('POST'));
  },

  async drift(id: number): Promise<ApiResult<ModelingDriftResult>> {
    return resultRequest<ModelingDriftResult>(`${API_BASE}/sessions/${id}/drift`, { method: 'GET', cache: 'no-store' });
  }
};

export default ontologyModelingApi;
