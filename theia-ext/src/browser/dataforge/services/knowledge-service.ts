/**
 * 知识库领域服务：文档分页、增删改与浏览量。
 */

import { knowledgeApi } from '../api/knowledge';
import type { DocType, KnowledgeDocument, KnowledgeDocumentDTO } from '../api/knowledge';
import type { ApiResponse, PageResult } from '../api/types';

export const knowledgeService = {
  listDocuments(
    current = 1,
    size = 10,
    params?: { keyword?: string; docType?: DocType }
  ): Promise<ApiResponse<PageResult<KnowledgeDocument>>> {
    return knowledgeApi.getDocumentList(current, size, params);
  },

  createDocument(dto: KnowledgeDocumentDTO): Promise<ApiResponse<void>> {
    return knowledgeApi.createDocument(dto);
  },

  updateDocument(dto: KnowledgeDocumentDTO): Promise<ApiResponse<void>> {
    return knowledgeApi.updateDocument(dto);
  },

  removeDocument(id: number): Promise<ApiResponse<void>> {
    return knowledgeApi.deleteDocument(id);
  },

  incrementViewCount(id: number): Promise<ApiResponse<void>> {
    return knowledgeApi.incrementViewCount(id);
  }
};

export default knowledgeService;
