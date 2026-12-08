/**
 * 需求记录、提案与追溯 API（2026-12-08 ontology-v2 契约）。
 *
 * filePath 是稳定身份且可能包含 `/`，因此只通过 query/body 传递，绝不放入路径变量。
 * 所有写操作的 expectedVersion 来自最新记录；409 时由调用方停止覆盖并刷新。
 */

import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';
import type {
  RequirementRecord,
  RequirementRecordSaveResult,
  RequirementRecordPage,
  RequirementValidation,
  RemovalImpact,
  RequirementLinks,
  RequirementTrace,
  RequirementProposal,
  ProposalApprovalResult,
  RequirementRecordPayload
} from '../../../common/requirement-submission/requirement-record-types';

const BASE = '/api/ontology/v2/requirements';
const RECORDS = `${BASE}/records`;
const PROPOSALS = `${BASE}/proposals`;

export type {
  RequirementItemCollection,
  RequirementRecord,
  RequirementRecordSaveResult,
  RequirementRecordPage,
  RequirementIssue,
  RemovalCandidate,
  RemovalImpact,
  RequirementValidation,
  RequirementLink,
  QualityEvidence,
  RequirementLinks,
  TraceNode,
  TraceEdge,
  UnresolvedAsset,
  RequirementTrace,
  RequirementProposal,
  ProposalApprovalResult,
  RequirementRecordPayload
} from '../../../common/requirement-submission/requirement-record-types';

const jsonInit = (method: string, body?: unknown): RequestOptions => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: { 'Content-Type': 'application/json' }
});

export const requirementRecordsApi = {
  async list(keyword?: string, offset = 0, limit = 50): Promise<ApiResult<RequirementRecordPage>> {
    return resultRequest<RequirementRecordPage>(RECORDS, {
      method: 'GET',
      cache: 'no-store',
      params: {
        offset: String(offset),
        limit: String(limit),
        ...(keyword?.trim() ? { keyword: keyword.trim() } : {})
      }
    });
  },

  async detail(filePath: string, suppressError = false): Promise<ApiResult<RequirementRecord>> {
    return resultRequest<RequirementRecord>(`${RECORDS}/detail`, {
      method: 'GET',
      cache: 'no-store',
      suppressError,
      params: { filePath }
    });
  },

  async open(payload: RequirementRecordPayload): Promise<ApiResult<RequirementRecordSaveResult>> {
    return resultRequest<RequirementRecordSaveResult>(`${RECORDS}/open`, jsonInit('POST', payload));
  },

  async saveDraft(payload: RequirementRecordPayload): Promise<ApiResult<RequirementRecordSaveResult>> {
    return resultRequest<RequirementRecordSaveResult>(`${RECORDS}/drafts`, jsonInit('POST', payload));
  },

  async validate(filePath: string): Promise<ApiResult<RequirementValidation>> {
    return resultRequest<RequirementValidation>(`${RECORDS}/validation`, jsonInit('POST', { filePath }));
  },

  async removalImpact(filePath: string): Promise<ApiResult<RemovalImpact>> {
    return resultRequest<RemovalImpact>(`${RECORDS}/removal-impact`, jsonInit('POST', { filePath }));
  },

  async publish(payload: {
    filePath: string;
    expectedVersion?: number;
    removalConfirmationToken?: string;
  }): Promise<ApiResult<RequirementRecord>> {
    return resultRequest<RequirementRecord>(`${RECORDS}/publish`, jsonInit('POST', payload));
  },

  async links(params: { filePath?: string; reqVersion?: number; assetId?: string }): Promise<ApiResult<RequirementLinks>> {
    return resultRequest<RequirementLinks>(`${RECORDS}/links`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        ...(params.filePath ? { filePath: params.filePath } : {}),
        ...(params.reqVersion !== undefined ? { reqVersion: String(params.reqVersion) } : {}),
        ...(params.assetId ? { assetId: params.assetId } : {})
      }
    });
  },

  async trace(filePath: string, reqVersion?: number): Promise<ApiResult<RequirementTrace>> {
    return resultRequest<RequirementTrace>(`${RECORDS}/trace`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        filePath,
        ...(reqVersion !== undefined ? { reqVersion: String(reqVersion) } : {})
      }
    });
  },

  async submitProposals(filePath: string, reqVersion?: number): Promise<ApiResult<RequirementProposal[]>> {
    return resultRequest<RequirementProposal[]>(`${PROPOSALS}/submit`, jsonInit('POST', {
      filePath,
      ...(reqVersion === undefined ? {} : { reqVersion })
    }));
  },

  async listProposals(filePath: string, reqVersion?: number): Promise<ApiResult<RequirementProposal[]>> {
    return resultRequest<RequirementProposal[]>(PROPOSALS, {
      method: 'GET',
      cache: 'no-store',
      params: {
        filePath,
        ...(reqVersion === undefined ? {} : { reqVersion: String(reqVersion) })
      }
    });
  },

  async pendingProposals(filePath?: string, limit = 100): Promise<ApiResult<RequirementProposal[]>> {
    return resultRequest<RequirementProposal[]>(`${PROPOSALS}/pending`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        limit: String(limit),
        ...(filePath ? { filePath } : {})
      }
    });
  },

  async approveProposals(ids: number[], note?: string): Promise<ApiResult<ProposalApprovalResult>> {
    return resultRequest<ProposalApprovalResult>(`${PROPOSALS}/approvals`, jsonInit('POST', {
      ids,
      ...(note?.trim() ? { note: note.trim() } : {})
    }));
  },

  async rejectProposal(id: number, note?: string): Promise<ApiResult<RequirementProposal>> {
    return resultRequest<RequirementProposal>(`${PROPOSALS}/${id}/reject`, jsonInit('POST', {
      ...(note?.trim() ? { note: note.trim() } : {})
    }));
  }
};

// ---------------------------------------------------------------------------
// Markdown → RequirementsRecord 条目
// ---------------------------------------------------------------------------

export { parseRequirementDocumentItems } from '../../../common/requirement-submission/requirement-document-records';
export type { ParsedRequirementDocumentItems } from '../../../common/requirement-submission/requirement-document-records';
export type {
  RequirementMappingIssue,
  MappedRequirementItems
} from '../../../common/requirement-submission/requirement-record-items';

/** 上线前的机械闸门：版本、正文、校验结果和删除确认必须对应同一份草稿。 */
export function requirementPublishBlock(input: {
  record: RequirementRecord | null;
  content: string;
  validation: RequirementValidation | null;
  validatedContent: string | null;
  impact: RemovalImpact | null;
  removalAcknowledged: boolean;
}): string | null {
  const { record, content, validation, validatedContent, impact, removalAcknowledged } = input;
  if (!record) {
    return '请先打开需求记录';
  }
  if (impact?.confirmationRequired && (!removalAcknowledged || !impact.confirmationToken)) {
    return '存在删除影响，请先执行“删除影响分析”，核对清单并勾选确认后再上线。';
  }
  if (!validation?.passed || validation.reqVersion !== record.reqVersion || validatedContent !== content) {
    return '请先对当前草稿执行校验，且校验通过后才能上线。';
  }
  return null;
}

const textValue = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

/** 已上线条目中的 proposed 项才能提交提案；不把 resolved/普通资产重复登记。 */
export function proposedItemCount(record: RequirementRecord | null | undefined): number {
  if (!record) {
    return 0;
  }
  return [record.indicators, record.cleaningRules, record.qualityRules, record.acceptanceItems, record.deliveryObjects]
    .reduce((sum, items) => sum + (Array.isArray(items)
      ? items.filter(item => {
          const status = textValue((item as Record<string, unknown>).status).toLowerCase();
          return ['proposed', 'pending', 'approval-pending'].includes(status);
        }).length
      : 0), 0);
}

export default requirementRecordsApi;
