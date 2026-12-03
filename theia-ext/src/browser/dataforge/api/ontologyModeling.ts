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

// ---------------------------------------------------------------------------
// 建模记录（table_md5 + bm_version + bm_status）：保存/上线
// ---------------------------------------------------------------------------

/** 画布节点位置只存展示信息，不写入 ModelSpec。 */
export interface ModelingLayout {
  positions: Record<string, { x: number; y: number }>;
}

export interface ModelOverlap {
  modelKey: string;
  modelName: string;
  bmVersion: number;
  bmStatus: number;
  tables: string[];
  tableCount: number;
}

export type ModelMergeConflictType = 'ENTITY' | 'RELATION' | 'TERM';
export type ModelMergeAction = 'KEEP_TARGET' | 'KEEP_SOURCE' | 'RENAME';

export interface ModelMergeConflict {
  type: ModelMergeConflictType;
  code: string;
  name?: string | null;
  target: unknown;
  source: unknown;
  suggestedCode: string;
}

export interface ModelMergePreview {
  targetModelKey: string;
  targetModelName: string;
  targetVersion: number;
  targetStatus: number;
  sourceModelKey: string;
  sourceModelName: string;
  sourceVersion: number;
  sourceStatus: number;
  sourceFromDraft: boolean;
  targetHasDraft: boolean;
  mergeable: boolean;
  conflicts: ModelMergeConflict[];
  targetTables: string[];
  sourceTables: string[];
  warnings: string[];
}

export interface ModelMergeResolution {
  type: ModelMergeConflictType;
  code: string;
  action: ModelMergeAction;
  newCode?: string;
}

export interface BusinessOntologyRecord {
  /** 稳定建模身份：首次建模生成，后续迭代/表集合变化都沿用。 */
  modelKey: string;
  /** 模型展示名：用户创建时填写，可随草稿修改，不参与身份。 */
  modelName: string;
  /** 当前表集合快照，只用于关联与漂移比对。 */
  tableMd5: string;
  bmVersion: number;
  /** 0=草稿（可覆盖），1=已上线（不可变）。 */
  bmStatus: 0 | 1 | number;
  title: string;
  databaseName?: string | null;
  tableNames: string[];
  tableCount: number;
  layoutJson?: ModelingLayout | Record<string, unknown> | null;
  ontologyJson?: ModelSpec | null;
  contentMd5: string;
  tableJson: DdlContext;
  /** 与最新上线版本的 content_md5 不同，说明涉及的表/字段已漂移。 */
  schemaChanged: boolean;
  /** 是否存在已上线版本；合并目标默认要求 true。 */
  hasOnline?: boolean;
  /** 最早上线版本时间，用于「创建最早且已有上线版本」默认目标。 */
  onlineSince?: string | null;
  /** 非空表示已合并到目标模型，源模型只读。 */
  mergedInto?: string | null;
  createdBy?: number | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedAt?: string | null;
}

export interface BusinessOntologySaveResult {
  record: BusinessOntologyRecord;
  /** false 表示内容无变化、后端未写库。 */
  changed: boolean;
}

export interface BusinessOntologyRecordPage {
  records: BusinessOntologyRecord[];
  total: number;
}

export interface BusinessOntologyDraftPayload {
  modelKey: string;
  modelName?: string;
  tableJson: DdlContext;
  ontologyJson: ModelSpec;
  layoutJson: ModelingLayout;
  expectedVersion?: number;
}

const RECORD_BASE = '/api/ontology/v2/business-ontology';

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
  },

  // -------------------------------------------------------------------------
  // 建模记录：table_md5 身份 + 版本 + 草稿/上线
  // -------------------------------------------------------------------------

  /** 打开或创建：table_md5 已存在时返回现有记录，不覆盖。 */
  async openRecord(payload: { modelName?: string; tableJson: DdlContext; ontologyJson: ModelSpec; layoutJson: ModelingLayout }): Promise<ApiResult<BusinessOntologySaveResult>> {
    return resultRequest<BusinessOntologySaveResult>(`${RECORD_BASE}/records/open`, jsonInit('POST', payload));
  },

  /** 表重合检测：只返回可合并的模型与重合表，不执行合并。 */
  async checkOverlaps(payload: { tableJson: unknown; excludeModelKey?: string }): Promise<ApiResult<ModelOverlap[]>> {
    return resultRequest<ModelOverlap[]>(`${RECORD_BASE}/records/overlaps`, jsonInit('POST', payload));
  },

  /** 合并预览：返回冲突清单与源版本来源，不写库。 */
  async previewMerge(payload: { targetModelKey: string; sourceModelKey: string }): Promise<ApiResult<ModelMergePreview>> {
    return resultRequest<ModelMergePreview>(`${RECORD_BASE}/records/merge/preview`, jsonInit('POST', payload));
  },

  /** 执行合并：生成目标模型合并草稿，源模型转只读。 */
  async mergeModels(payload: {
    targetModelKey: string;
    sourceModelKey: string;
    resolutions: ModelMergeResolution[];
  }): Promise<ApiResult<{ record: BusinessOntologyRecord; sourceModelKey: string; targetModelKey: string; mergedVersion: number; conflictCount: number }>> {
    return resultRequest(`${RECORD_BASE}/records/merge`, jsonInit('POST', payload));
  },

  /** 保存草稿：无变更时 changed=false。 */
  async saveDraft(payload: BusinessOntologyDraftPayload): Promise<ApiResult<BusinessOntologySaveResult>> {
    return resultRequest<BusinessOntologySaveResult>(`${RECORD_BASE}/records/drafts`, jsonInit('POST', payload));
  },

  async listRecords(params: { keyword?: string; offset?: number; limit?: number } = {}): Promise<ApiResult<BusinessOntologyRecordPage>> {
    return resultRequest<BusinessOntologyRecordPage>(`${RECORD_BASE}/records`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        ...(params.keyword ? { keyword: params.keyword } : {}),
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 50)
      }
    });
  },

  async getRecord(modelKey: string): Promise<ApiResult<BusinessOntologyRecord>> {
    return resultRequest<BusinessOntologyRecord>(`${RECORD_BASE}/records/${encodeURIComponent(modelKey)}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async validateRecord(modelKey: string): Promise<ApiResult<ModelValidation>> {
    return resultRequest<ModelValidation>(`${RECORD_BASE}/records/${encodeURIComponent(modelKey)}/validate`, jsonInit('POST'));
  },

  /** 上线：后端先校验表存在性与模型，再把 ontology_json 物化到 assets_info/assets_history。 */
  async publishRecord(modelKey: string, expectedVersion?: number): Promise<ApiResult<BusinessOntologyRecord>> {
    const query = expectedVersion === undefined ? '' : `?expectedVersion=${encodeURIComponent(String(expectedVersion))}`;
    return resultRequest<BusinessOntologyRecord>(`${RECORD_BASE}/records/${encodeURIComponent(modelKey)}/publish${query}`, jsonInit('POST'));
  }
};

export default ontologyModelingApi;
