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

export interface StorageBindingCorpusDryRunDiagnostic {
  code: string;
  severity: string;
  message: string;
  location?: {
    filePath?: string;
    statementIndex?: number;
    line?: number;
    column?: number;
  } | null;
  relatedCode?: string | null;
  suggestion?: string | null;
}

export interface StorageBindingCorpusDryRunResult {
  parserVersion: string;
  snapshotHash: string;
  status: string;
  diagnostics: StorageBindingCorpusDryRunDiagnostic[];
  stats: Record<string, number>;
  resolvedEngine?: string | null;
}

export const storageBindingCorpusApi = {
  async upload(input: StorageBindingCorpusUploadRequest): Promise<ApiResult<StorageBindingCorpusSnapshotMeta>> {
    const init: RequestOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    };
    return resultRequest<StorageBindingCorpusSnapshotMeta>(
      '/api/semspec/binding/corpus', init);
  },
  /** 语料 dry-run 预检：与回写共用后端语料解析器，不落快照、不写草稿。 */
  async dryRun(input: StorageBindingCorpusUploadRequest): Promise<ApiResult<StorageBindingCorpusDryRunResult>> {
    const init: RequestOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    };
    return resultRequest<StorageBindingCorpusDryRunResult>(
      '/api/semspec/binding/corpus/dry-run', init);
  }
};

export default storageBindingCorpusApi;
