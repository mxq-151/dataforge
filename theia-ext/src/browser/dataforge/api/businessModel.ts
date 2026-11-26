/**
 * 业务建模（L1）API：业务术语、术语别名（同义词）、业务过程、业务域，以及维护页辅助接口。
 *
 * 后端契约：dataforge-server `docs/ontology-business-term-contract.md` §8。
 * 2026-11-25 对 8082 新版本实测：响应的 JSON 字段与请求体均为 camelCase
 * （例：termCode / canonicalName / ambiguityFlag / reason），列表 query 参数同样为 camelCase。
 * 2026-11-26 增补业务域（v1.7 词表新增 BusinessDomain）：`id` 是资产登记键，等于 domainCode 本身
 * （本体实例图里的 entityId 才是 `bdomain:{domainCode}`）；domainCode 创建后不可修改，
 * 退役只能走 DELETE，不能通过保存接口写 retired。
 */

import { request } from './index';

const API_BASE = '/api/ontology/v1';

export interface BusinessModelMeta {
  defaultLocale: string;
  statuses: string[];
  aliasStatuses: string[];
  aliasSources: string[];
  participantRoles: string[];
  denotationTargetTypes: string[];
  processRelations: string[];
  processTargetTypes: string[];
  /** 业务域可选状态（与术语共用 draft/active/deprecated/retired，但后端单独下发）。 */
  domainStatuses?: string[];
  /** 资产生命周期态：draft / published / deleted。 */
  lifecycleStatuses?: string[];
  rules: string[];
}

/** 已确认目标（指标 / 维度），由 `/business-models/targets` 提供。 */
export interface BusinessModelTarget {
  entityId: string;
  entityType: string;
  displayName: string;
  databaseName?: string | null;
  tableName?: string | null;
  status: string;
}

export interface PageResult<T> {
  records: T[];
  total: number;
  size: number;
  current: number;
  pages?: number;
}

export interface TermAliasVO {
  id: number;
  termId: number;
  alias: string;
  locale: string;
  source: string;
  status: string;
  approvedBy?: number | null;
  approvedAt?: string | null;
  ambiguityFlag?: boolean | null;
  ambiguityReason?: string | null;
  retiredAt?: string | null;
}

export interface DenotationVO {
  id: number;
  termId: number;
  targetType: string;
  targetRef: string;
  domainCode: string;
}

export interface BusinessTermSummaryVO {
  id: number;
  termCode: string;
  canonicalName: string;
  locale: string;
  domainCode: string;
  status: string;
  owner: string;
  ambiguityFlag?: boolean | null;
}

export interface BusinessTermVO extends BusinessTermSummaryVO {
  definition?: string | null;
  ambiguityReason?: string | null;
  approvedBy?: number | null;
  approvedAt?: string | null;
  payloadDigest?: string | null;
  retiredAt?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  aliases: TermAliasVO[];
  denotations: DenotationVO[];
  canonicalPayload?: unknown;
  warnings: string[];
}

export interface BusinessProcessVO {
  id: number;
  processCode: string;
  name: string;
  locale: string;
  description?: string | null;
  domainCode: string;
  participantRoles: string[];
  status: string;
  owner: string;
  approvedBy?: number | null;
  approvedAt?: string | null;
  payloadDigest?: string | null;
  retiredAt?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  termAnchors: string[];
  participatesInDomains: string[];
  producesMetrics: string[];
  canonicalPayload?: unknown;
  warnings: string[];
}

export interface BusinessDomainSummaryVO {
  /** 资产登记键，等于 domainCode（详情/更新/退役接口的路径参数就是它）。 */
  id: string;
  domainCode: string;
  name: string;
  locale: string;
  status: string;
  owner: string;
  state?: string;
  versionNo?: number;
  contentHash?: string;
  modelVersion?: number;
}

export interface BusinessDomainVO extends BusinessDomainSummaryVO {
  description?: string | null;
  approvedBy?: number | null;
  approvedAt?: string | null;
  retiredAt?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  /** 归属本域的术语数（后端按 inBusinessDomain 关系统计）。 */
  termCount?: number;
  /** 参与本域的业务过程数（participatesInBusinessDomain）。 */
  processCount?: number;
  canonicalPayload?: unknown;
  payloadDigest?: string | null;
  warnings: string[];
}

export interface BusinessDomainSavePayload {
  /** 创建后不可修改；后端规则：字母开头，仅字母/数字/._-，最长 100。 */
  domainCode: string;
  name: string;
  locale?: string;
  description?: string;
  status?: string;
  owner: string;
}

export interface TermAliasSavePayload {
  alias: string;
  locale?: string;
  source?: string;
  status?: string;
  approvedBy?: number;
  ambiguityFlag?: boolean;
  ambiguityReason?: string;
}

export interface DenotationSavePayload {
  targetType: string;
  targetRef: string;
  domainCode?: string;
}

export interface BusinessTermSavePayload {
  termCode: string;
  canonicalName: string;
  locale?: string;
  definition?: string;
  domainCode: string;
  status?: string;
  owner: string;
  ambiguityFlag?: boolean;
  ambiguityReason?: string;
  /** 传 null/省略表示不改动子项；传空数组表示清空。 */
  aliases?: TermAliasSavePayload[] | null;
  denotations?: DenotationSavePayload[] | null;
}

export interface BusinessProcessSavePayload {
  processCode: string;
  name: string;
  locale?: string;
  description?: string;
  domainCode: string;
  participantRoles?: string[];
  status?: string;
  owner: string;
  termAnchors?: string[];
  participatesInDomains?: string[];
  producesMetrics?: string[];
}

export interface BusinessAmbiguityPayload {
  ambiguityFlag: boolean;
  reason?: string;
}

export interface BusinessApprovePayload {
  approvedBy?: number;
}

/** 列表查询参数为控制器 `@RequestParam` 声明名，需保持 camelCase。 */
export interface TermPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  domainCode?: string;
  status?: string;
  locale?: string;
  ambiguityFlag?: 'true' | 'false';
}

export interface ProcessPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  domainCode?: string;
  status?: string;
  locale?: string;
}

export interface DomainPageParams {
  current?: number;
  size?: number;
  keyword?: string;
  status?: string;
  locale?: string;
  includeDeleted?: boolean;
}

type ApiResponseOf<T> = {
  code: number;
  message: string;
  data: T;
};

const clean = <T extends object>(payload: T): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  Object.entries(payload).forEach(([key, value]) => {
    if (value !== undefined) {
      result[key] = value;
    }
  });
  return result;
};

export const businessModelApi = {
  /** 维护页枚举与规则提示（唯一权威来源，前端不硬编码枚举）。 */
  async meta(): Promise<ApiResponseOf<BusinessModelMeta>> {
    return request<ApiResponseOf<BusinessModelMeta>>(`${API_BASE}/business-models/meta`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  /** 已确认目标选择器：type = Metric | Dimension。 */
  async targets(type: 'Metric' | 'Dimension', keyword?: string, limit = 20): Promise<ApiResponseOf<BusinessModelTarget[]>> {
    return request<ApiResponseOf<BusinessModelTarget[]>>(`${API_BASE}/business-models/targets`, {
      method: 'GET',
      params: { type, limit: String(limit), ...(keyword ? { keyword } : {}) },
      cache: 'no-store'
    });
  },

  // ---------- 业务术语 ----------
  async pageTerms(params: TermPageParams): Promise<ApiResponseOf<PageResult<BusinessTermSummaryVO>>> {
    return request<ApiResponseOf<PageResult<BusinessTermSummaryVO>>>(`${API_BASE}/business-terms`, {
      method: 'GET',
      params: params as unknown as Record<string, string>,
      cache: 'no-store'
    });
  },

  async termDetail(id: number): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms/${id}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async createTerm(payload: BusinessTermSavePayload): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateTerm(id: number, payload: BusinessTermSavePayload): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms/${id}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  /** 退役只改状态，别名同步退役；不物理删除。 */
  async retireTerm(id: number): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms/${id}`, { method: 'DELETE' });
  },

  async markTermAmbiguity(id: number, payload: BusinessAmbiguityPayload): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms/${id}/ambiguity`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  async approveTerm(id: number, payload?: BusinessApprovePayload): Promise<ApiResponseOf<BusinessTermVO>> {
    return request<ApiResponseOf<BusinessTermVO>>(`${API_BASE}/business-terms/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  },

  // ---------- 术语别名（行内维护） ----------
  async addAlias(termId: number, payload: TermAliasSavePayload): Promise<ApiResponseOf<TermAliasVO>> {
    return request<ApiResponseOf<TermAliasVO>>(`${API_BASE}/business-terms/${termId}/aliases`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateAlias(termId: number, aliasId: number, payload: TermAliasSavePayload): Promise<ApiResponseOf<TermAliasVO>> {
    return request<ApiResponseOf<TermAliasVO>>(`${API_BASE}/business-terms/${termId}/aliases/${aliasId}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  async retireAlias(termId: number, aliasId: number): Promise<ApiResponseOf<TermAliasVO>> {
    return request<ApiResponseOf<TermAliasVO>>(`${API_BASE}/business-terms/${termId}/aliases/${aliasId}`, {
      method: 'DELETE'
    });
  },

  async markAliasAmbiguity(termId: number, aliasId: number, payload: BusinessAmbiguityPayload): Promise<ApiResponseOf<TermAliasVO>> {
    return request<ApiResponseOf<TermAliasVO>>(`${API_BASE}/business-terms/${termId}/aliases/${aliasId}/ambiguity`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  async approveAlias(termId: number, aliasId: number, payload?: BusinessApprovePayload): Promise<ApiResponseOf<TermAliasVO>> {
    return request<ApiResponseOf<TermAliasVO>>(`${API_BASE}/business-terms/${termId}/aliases/${aliasId}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  },

  // ---------- 业务过程 ----------
  async pageProcesses(params: ProcessPageParams): Promise<ApiResponseOf<PageResult<BusinessProcessVO>>> {
    return request<ApiResponseOf<PageResult<BusinessProcessVO>>>(`${API_BASE}/business-processes`, {
      method: 'GET',
      params: params as unknown as Record<string, string>,
      cache: 'no-store'
    });
  },

  async processDetail(id: number): Promise<ApiResponseOf<BusinessProcessVO>> {
    return request<ApiResponseOf<BusinessProcessVO>>(`${API_BASE}/business-processes/${id}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async createProcess(payload: BusinessProcessSavePayload): Promise<ApiResponseOf<BusinessProcessVO>> {
    return request<ApiResponseOf<BusinessProcessVO>>(`${API_BASE}/business-processes`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateProcess(id: number, payload: BusinessProcessSavePayload): Promise<ApiResponseOf<BusinessProcessVO>> {
    return request<ApiResponseOf<BusinessProcessVO>>(`${API_BASE}/business-processes/${id}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  async retireProcess(id: number): Promise<ApiResponseOf<BusinessProcessVO>> {
    return request<ApiResponseOf<BusinessProcessVO>>(`${API_BASE}/business-processes/${id}`, { method: 'DELETE' });
  },

  async approveProcess(id: number, payload?: BusinessApprovePayload): Promise<ApiResponseOf<BusinessProcessVO>> {
    return request<ApiResponseOf<BusinessProcessVO>>(`${API_BASE}/business-processes/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  },

  // ---------- 业务域 ----------
  async pageDomains(params: DomainPageParams): Promise<ApiResponseOf<PageResult<BusinessDomainSummaryVO>>> {
    return request<ApiResponseOf<PageResult<BusinessDomainSummaryVO>>>(`${API_BASE}/business-domains`, {
      method: 'GET',
      params: params as unknown as Record<string, string>,
      cache: 'no-store'
    });
  },

  async domainDetail(id: string): Promise<ApiResponseOf<BusinessDomainVO>> {
    return request<ApiResponseOf<BusinessDomainVO>>(`${API_BASE}/business-domains/${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store'
    });
  },

  async createDomain(payload: BusinessDomainSavePayload): Promise<ApiResponseOf<BusinessDomainVO>> {
    return request<ApiResponseOf<BusinessDomainVO>>(`${API_BASE}/business-domains`, {
      method: 'POST',
      body: JSON.stringify(clean(payload))
    });
  },

  async updateDomain(id: string, payload: BusinessDomainSavePayload): Promise<ApiResponseOf<BusinessDomainVO>> {
    return request<ApiResponseOf<BusinessDomainVO>>(`${API_BASE}/business-domains/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(clean(payload))
    });
  },

  /** 退役只改状态，不物理删除。 */
  async retireDomain(id: string): Promise<ApiResponseOf<BusinessDomainVO>> {
    return request<ApiResponseOf<BusinessDomainVO>>(`${API_BASE}/business-domains/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
  },

  async approveDomain(id: string, payload?: BusinessApprovePayload): Promise<ApiResponseOf<BusinessDomainVO>> {
    return request<ApiResponseOf<BusinessDomainVO>>(`${API_BASE}/business-domains/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify(clean(payload ?? {}))
    });
  }
};

export default businessModelApi;
