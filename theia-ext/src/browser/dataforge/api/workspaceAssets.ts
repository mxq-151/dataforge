/**
 * 工作区语义规约资产 API：当前头列表/详情、草稿写入、审批与墓碑删除。
 * 这里包含草稿，不等同于 `/assets/published` 的不可变已发布快照。
 */
import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';

const BASE = '/api/semspec/assets';

export interface WorkspaceAssetSummary {
  assetId: string;
  entityType: string;
  assetVersion: number;
  state: 'draft' | 'published' | string;
  /** /head 直接返回 AssetCurrentEntity 时使用数值状态：0=草稿，1=已审批。 */
  assetState?: number;
  contentHash: string | null;
  deleteTag: number;
  publishVersion: number;
  updatedAt?: string | null;
  payload?: Record<string, unknown> | null;
  relations?: Record<string, unknown> | null;
}

export interface WorkspaceAssetPage {
  records: WorkspaceAssetSummary[];
  total: number;
  offset: number;
  size: number;
  current?: number;
  pages?: number;
}

export interface WorkspaceAssetDetail extends WorkspaceAssetSummary {
  payload: Record<string, unknown>;
  relations: Record<string, unknown> | null;
}

export interface AssetWriteOutcome {
  assetId: string;
  assetVersion: number;
  contentHash?: string | null;
}

/** 单次批量审批上限，与后端 AssetsController.MAX_BATCH_APPROVALS 保持一致。 */
export const MAX_BATCH_APPROVALS = 200;

export interface BatchApproveItem {
  assetId: string;
  assetVersion: number;
  approvedBy?: number;
  expectedContentHash?: string;
}

export interface BatchApproveFailure {
  assetId: string;
  assetVersion: number;
  code: number;
  message: string;
}

export interface BatchApproveOutcome {
  approved: AssetWriteOutcome[];
  failed: BatchApproveFailure[];
}

const jsonInit = (method: string, body?: unknown): RequestOptions => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});

export const workspaceAssetsApi = {
  async list(params: {
    entityType: string;
    includeDeleted?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<ApiResult<WorkspaceAssetPage>> {
    return resultRequest<WorkspaceAssetPage>(BASE, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType: params.entityType,
        includeDeleted: String(params.includeDeleted ?? false),
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 50)
      }
    });
  },

  /** 未审批资产清单：只返回草稿（asset_state=0）且未删除的当前头。 */
  async unpublished(params: {
    entityType: string;
    offset?: number;
    limit?: number;
    includePayload?: boolean;
  }): Promise<ApiResult<WorkspaceAssetPage>> {
    return resultRequest<WorkspaceAssetPage>(`${BASE}/unpublished`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        entityType: params.entityType,
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 50),
        includePayload: String(params.includePayload ?? false)
      }
    });
  },

  async detail(assetId: string): Promise<ApiResult<WorkspaceAssetDetail>> {
    return resultRequest<WorkspaceAssetDetail>(`${BASE}/detail`, {
      method: 'GET',
      cache: 'no-store',
      params: { assetId }
    });
  },

  async head(assetId: string): Promise<ApiResult<WorkspaceAssetSummary>> {
    return resultRequest<WorkspaceAssetSummary>(`${BASE}/head`, {
      method: 'GET',
      cache: 'no-store',
      params: { assetId }
    });
  },

  /** 推荐请求体审批，避免 assetId 中 `/` 的路径转义问题。 */
  async approve(assetId: string, assetVersion: number, approvedBy?: number): Promise<ApiResult<AssetWriteOutcome>> {
    return resultRequest<AssetWriteOutcome>(`${BASE}/approvals`, jsonInit('POST', {
      assetId,
      assetVersion,
      ...(approvedBy === undefined ? {} : { approvedBy })
    }));
  },

  /** 批量审批草稿：单次最多 {@link MAX_BATCH_APPROVALS} 条，逐条独立审批并返回成功/失败明细。 */
  async approveBatch(
    items: BatchApproveItem[],
    approvedBy?: number
  ): Promise<ApiResult<BatchApproveOutcome>> {
    return resultRequest<BatchApproveOutcome>(`${BASE}/approvals`, jsonInit('POST', {
      ...(approvedBy === undefined ? {} : { approvedBy }),
      items
    }));
  },

  async remove(assetId: string, expectedAssetVersion?: number): Promise<ApiResult<unknown>> {
    return resultRequest<unknown>(`${BASE}/${assetId.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'DELETE',
      params: expectedAssetVersion === undefined ? undefined : { expectedAssetVersion: String(expectedAssetVersion) }
    });
  }
};

export default workspaceAssetsApi;
