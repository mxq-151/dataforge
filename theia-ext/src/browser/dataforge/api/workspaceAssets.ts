/**
 * 工作区本体资产 API：当前头列表/详情、草稿写入、审批与墓碑删除。
 * 这里包含草稿，不等同于 `/assets/published` 的不可变已发布快照。
 */
import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';

const BASE = '/api/asset-contract/assets';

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

export interface BatchDeletedAsset {
  assetId: string;
  entityType: string;
  assetVersion: number;
  contentHash: string | null;
  publishVersion: number;
  publishedAt?: string | null;
}

export interface BatchDeletedPage {
  publishVersion: number;
  batchId: string;
  records: BatchDeletedAsset[];
  total: number;
  offset: number;
  size: number;
  current?: number;
  pages?: number;
}

export interface AssetWriteOutcome {
  assetId: string;
  assetVersion: number;
  contentHash?: string | null;
}

export interface AssetContent {
  payload: Record<string, unknown>;
  relations?: Record<string, unknown>;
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

  /** 批次当前活跃资产；batchId 由项目名 + 设计文档文件名组成。 */
  async listBatch(params: {
    batchId: string;
    entityType?: string;
    offset?: number;
    limit?: number;
    includePayload?: boolean;
  }): Promise<ApiResult<WorkspaceAssetPage>> {
    return resultRequest<WorkspaceAssetPage>(`${BASE}/batch`, {
      method: 'GET',
      cache: 'no-store',
      params: {
        batchId: params.batchId,
        ...(params.entityType ? { entityType: params.entityType } : {}),
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 200),
        includePayload: String(params.includePayload ?? false)
      }
    });
  },

  /** 发布版中属于该批次、当前已无活跃头（删除墓碑或缺失）的资产。 */
  async listBatchDeleted(params: {
    batchId: string;
    publishVersion?: number;
    offset?: number;
    limit?: number;
  }): Promise<ApiResult<BatchDeletedPage>> {
    return resultRequest<BatchDeletedPage>(`${BASE}/batch/deleted`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true,
      params: {
        batchId: params.batchId,
        ...(params.publishVersion !== undefined ? { publishVersion: String(params.publishVersion) } : {}),
        offset: String(params.offset ?? 0),
        limit: String(params.limit ?? 200)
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

  async createDraft(
    assetId: string,
    entityType: string,
    content: AssetContent,
    batchId?: string
  ): Promise<ApiResult<AssetWriteOutcome>> {
    return resultRequest<AssetWriteOutcome>(`${BASE}/drafts`, jsonInit('POST', {
      assetId,
      entityType,
      content,
      ...(batchId ? { batchId } : {})
    }));
  },

  async updateDraft(
    assetId: string,
    assetVersion: number,
    content: AssetContent,
    expectedContentHash?: string | null,
    batchId?: string
  ): Promise<ApiResult<AssetWriteOutcome>> {
    return resultRequest<AssetWriteOutcome>(
      `${BASE}/drafts/${assetId.split('/').map(encodeURIComponent).join('/')}/${assetVersion}`,
      jsonInit('PUT', {
        content,
        ...(expectedContentHash ? { expectedContentHash } : {}),
        ...(batchId ? { batchId } : {})
      })
    );
  },

  /** 推荐请求体审批，避免 assetId 中 `/` 的路径转义问题。 */
  async approve(assetId: string, assetVersion: number, approvedBy?: number): Promise<ApiResult<AssetWriteOutcome>> {
    return resultRequest<AssetWriteOutcome>(`${BASE}/approvals`, jsonInit('POST', {
      assetId,
      assetVersion,
      ...(approvedBy === undefined ? {} : { approvedBy })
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
