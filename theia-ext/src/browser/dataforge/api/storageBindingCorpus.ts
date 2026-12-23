/**
 * 语料上传 API：把工作区的设计文档/ETL SQL/DDL 快照提交到后端，
 * 发布事件到来时后端从最近快照重建 StorageBindingRegistry（跨主机部署不依赖共享目录）。
 */
import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';

export interface StorageBindingCorpusFile {
  path: string;
  content: string;
}

export interface StorageBindingCorpusUploadRequest {
  files: StorageBindingCorpusFile[];
  designDocPath?: string;
  batchId?: string;
}

export interface StorageBindingCorpusSnapshotMeta {
  snapshotId: string;
  snapshotHash: string;
  designDocPath: string;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
}

export const storageBindingCorpusApi = {
  async upload(input: StorageBindingCorpusUploadRequest): Promise<ApiResult<StorageBindingCorpusSnapshotMeta>> {
    const init: RequestOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    };
    return resultRequest<StorageBindingCorpusSnapshotMeta>(
      '/api/asset-contract/storage-binding/corpus', init);
  }
};

export default storageBindingCorpusApi;
