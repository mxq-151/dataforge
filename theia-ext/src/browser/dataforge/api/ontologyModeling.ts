/**
 * 业务本体建模（Modeling）API v2。
 *
 * 模型契约来自共享包 @dataforge/contracts/ontology；后端契约沿用
 * /api/ontology/v2/modeling/**，记录 ontologyJson 存储 BusinessModel v2。
 */

import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';
import type {
  BusinessModel,
  Blueprint,
  DdlContext,
  DdlContextColumn,
  DdlContextConstraint,
  DdlContextDomain,
  DdlContextEntityRef,
  DdlContextReferencedTable,
  DdlContextTable,
  OntologyIssue
} from '@dataforge/contracts/ontology';

export type {
  Aggregation,
  Additivity,
  Attribute,
  AttributeRole,
  AttributeSemanticType,
  BindingType,
  BusinessModel,
  Blueprint,
  BlueprintTableDisposition,
  BusinessModel as ModelSpec,
  DdlContext,
  DdlContextColumn,
  DdlContextConstraint,
  DdlContextDomain,
  DdlContextEntityRef,
  DdlContextReferencedTable,
  DdlContextTable,
  Cardinality,
  Domain,
  Entity,
  EntityKind,
  Evidence,
  OpenQuestion,
  Relation,
  RelationKind,
  TableMapping
} from '@dataforge/contracts/ontology';

const API_BASE = '/api/ontology/v2/modeling';

// ---------------------------------------------------------------------------
// 会话与修订
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning' | 'conflict' | string;
  path?: string;
  message: string;
  entityCode?: string | null;
  relationCode?: string | null;
}

export interface ModelValidation {
  ok: boolean;
  issues: ValidationIssue[];
}

/** 画布节点位置只存展示信息，不写入 BusinessModel。 */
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

export interface BusinessOntologyRecord {
  modelKey: string;
  modelName: string;
  tableMd5: string;
  bmVersion: number;
  /** 0=草稿（可覆盖），1=已上线（不可变），2=已归档。 */
  bmStatus: 0 | 1 | 2 | number;
  /** 模型正文 schemaVersion；旧 v1 记录只读、不支持编辑/校验/上线。 */
  schemaVersion?: string;
  modelStatus?: 'draft' | 'online' | 'archived' | string;
  title: string;
  databaseName?: string | null;
  tableNames: string[];
  tableCount: number;
  layoutJson?: ModelingLayout | Record<string, unknown> | null;
  ontologyJson?: BusinessModel | null;
  contentMd5: string;
  tableJson: DdlContext;
  schemaChanged: boolean;
  hasOnline?: boolean;
  onlineSince?: string | null;
  mergedInto?: string | null;
  createdBy?: number | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedAt?: string | null;
}

export interface BusinessOntologySaveResult {
  record: BusinessOntologyRecord;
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
  ontologyJson: BusinessModel;
  layoutJson: ModelingLayout;
  expectedVersion?: number;
}

const RECORD_BASE = '/api/ontology/v2/modeling/models';

const jsonInit = (method: string, body?: unknown): RequestOptions => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});

export const ontologyModelingApi = {
  async buildDdlContext(payload: { datasourceId: number; databaseName: string; tables: string[] }): Promise<ApiResult<DdlContext>> {
    return resultRequest<DdlContext>(`${API_BASE}/table-contexts`, jsonInit('POST', payload));
  },

  async getDdlContext(digest: string): Promise<ApiResult<DdlContext>> {
    return resultRequest<DdlContext>(`${API_BASE}/table-contexts/${encodeURIComponent(digest)}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async openRecord(payload: { modelName?: string; tableJson: DdlContext; ontologyJson: BusinessModel; layoutJson: ModelingLayout; createV2?: boolean }): Promise<ApiResult<BusinessOntologySaveResult>> {
    return resultRequest<BusinessOntologySaveResult>(`${RECORD_BASE}/open`, jsonInit('POST', payload));
  },

  async checkOverlaps(payload: { tableJson: unknown; excludeModelKey?: string }): Promise<ApiResult<ModelOverlap[]>> {
    return resultRequest<ModelOverlap[]>(`${RECORD_BASE}/overlaps`, jsonInit('POST', payload));
  },

  async saveDraft(payload: BusinessOntologyDraftPayload): Promise<ApiResult<BusinessOntologySaveResult>> {
    return resultRequest<BusinessOntologySaveResult>(`${RECORD_BASE}/drafts`, jsonInit('POST', payload));
  },

  async listRecords(params: { keyword?: string; offset?: number; limit?: number } = {}): Promise<ApiResult<BusinessOntologyRecordPage>> {
    return resultRequest<BusinessOntologyRecordPage>(`${RECORD_BASE}`, {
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
    return resultRequest<BusinessOntologyRecord>(`${RECORD_BASE}/${encodeURIComponent(modelKey)}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async validateRecord(modelKey: string): Promise<ApiResult<ModelValidation>> {
    return resultRequest<ModelValidation>(`${RECORD_BASE}/${encodeURIComponent(modelKey)}/validation`, jsonInit('POST'));
  },

  async publishRecord(modelKey: string, expectedVersion?: number): Promise<ApiResult<BusinessOntologyRecord>> {
    const query = expectedVersion === undefined ? '' : `?expectedVersion=${encodeURIComponent(String(expectedVersion))}`;
    return resultRequest<BusinessOntologyRecord>(`${RECORD_BASE}/${encodeURIComponent(modelKey)}/publish${query}`, jsonInit('POST'));
  },

  async archiveRecord(modelKey: string): Promise<ApiResult<BusinessOntologyRecord>> {
    return resultRequest<BusinessOntologyRecord>(`${RECORD_BASE}/${encodeURIComponent(modelKey)}/archive`, jsonInit('POST'));
  }
};

export type { OntologyIssue };
export default ontologyModelingApi;
