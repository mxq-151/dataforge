/**
 * 语义词典（术语词典）管理 API：/api/semspec/lexicon/**
 *
 * 后端契约（LexiconController）：
 * - 按业务域管理，资产 ID 统一为 `lexicon:<businessDomain>`；`common` 为默认域，
 *   且仅 `common` 域词典参与问数检索（路径2），其余业务域用于语义管理沉淀；
 * - 管理面统一返回 `Result<T>`（`{ code, message, data, meta? }`）；
 * - `domains` / meta / head / versions / published 为只读；
 * - draft/validate（试校验，不落库）、draft（PUT 整份文档 + expectedContentHash CAS）、
 *   approve（草稿 0 → 1 进入待发布）、import-default（未初始化时从内置种子创建首份草稿）；
 * - 校验失败：业务码 400，`data` 为 violations 数组；CAS/版本冲突：业务码 409；
 * - 未初始化时 head 返回业务码 404；生效必须走既有全局发布 `/api/semspec/releases`。
 */

import { ApiError } from './index';
import { resultRequest } from './envelope';
import type { ApiResult } from './envelope';
import type { RequestOptions } from './index';

const BASE = '/api/semspec/lexicon';

/** 默认业务域：参与问数检索的唯一业务域。 */
export const DEFAULT_LEXICON_DOMAIN = 'common';

/** 非默认业务域才传 businessDomain 查询参数（后端缺省 common）。 */
const domainParam = (domain: string): Record<string, string> => {
  const trimmed = (domain ?? '').trim();
  return trimmed && trimmed !== DEFAULT_LEXICON_DOMAIN ? { businessDomain: trimmed } : {};
};

/** 同义词组：标准词/分组名 + 同义词、别名列表（数组顺序即匹配优先级）。 */
export interface LexiconSynonymGroup {
  name: string;
  terms: string[];
}

/** 字段名映射：业务概念/维度 → 标准字段名有序列表 + 辅助字段子集。 */
export interface LexiconFieldMapping {
  concept: string;
  canonicalFields: string[];
  auxiliaryFields: string[];
}

/** 词典内容：两张表 + 契约版本 + 业务域（对应资产 ID lexicon:<businessDomain>）。 */
export interface LexiconContent {
  businessDomain: string;
  lexiconVersion: string;
  synonyms: LexiconSynonymGroup[];
  fields: LexiconFieldMapping[];
}

/** 校验违规：path 指向请求内容中的位置（如 synonyms[0].terms[1]）。 */
export interface LexiconViolation {
  path: string;
  code: string;
  message: string;
  severity: 'error' | 'warning' | string;
}

export interface LexiconValidationResult {
  valid: boolean;
  violations: LexiconViolation[];
}

export interface LexiconDraftOutcome {
  assetId: string;
  assetVersion: number;
  contentHash: string | null;
  created: boolean;
}

export interface LexiconMeta {
  contractVersion: string;
  assetId: string;
  initialized: boolean;
  latestPublishVersion: number | null;
  latestPublishAssetVersion: number | null;
}

export interface LexiconLatestPublish {
  publishVersion: number | null;
  assetVersion: number | null;
}

/** 当前工作区头（草稿优先，无草稿返回已审批/已发布头）。 */
export interface LexiconHead {
  assetId: string;
  assetVersion: number;
  businessDomain: string;
  state: 'draft' | 'published' | string;
  assetState: number;
  contentHash: string | null;
  updateTime: string | null;
  updateBy: number | null;
  content: LexiconContent;
  latestPublish: LexiconLatestPublish | null;
}

export interface LexiconVersionSummary {
  assetVersion: number;
  state: 'draft' | 'published' | string;
  publishVersions: number[];
  contentHash: string | null;
  createTime: string | null;
  createBy: number | null;
}

export interface LexiconVersionDetail {
  assetVersion: number;
  state: string;
  businessDomain: string;
  contentHash: string | null;
  publishVersions: number[];
  content: LexiconContent;
  createTime: string | null;
  createBy: number | null;
}

export interface LexiconPublished {
  publishVersion: number;
  assetVersion: number;
  contentHash: string | null;
  businessDomain: string;
  content: LexiconContent;
}

const getInit = (suppressError = false): RequestOptions => ({
  method: 'GET',
  cache: 'no-store',
  ...(suppressError ? { suppressError: true } : {})
});

const jsonInit = (method: string, body?: unknown, suppressError = false, params?: Record<string, string>): RequestOptions => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  ...(params ? { params } : {}),
  ...(suppressError ? { suppressError: true } : {})
});

export const lexiconApi = {
  /** 已创建词典的业务域列表（按字典序，来自当前工作区头）。 */
  async domains(): Promise<ApiResult<string[]>> {
    return resultRequest<string[]>(`${BASE}/domains`, getInit(true));
  },

  /** 元信息：契约版本、资产 id、是否已初始化、最近发布版及是否引用词典。 */
  async meta(domain = DEFAULT_LEXICON_DOMAIN): Promise<ApiResult<LexiconMeta>> {
    return resultRequest<LexiconMeta>(`${BASE}/meta`, {
      ...getInit(true),
      params: domainParam(domain)
    });
  },

  /** 当前工作区头；未初始化时后端返回业务码 404，由页面转为空状态。 */
  async head(domain = DEFAULT_LEXICON_DOMAIN): Promise<ApiResult<LexiconHead>> {
    return resultRequest<LexiconHead>(`${BASE}/head`, {
      ...getInit(true),
      params: domainParam(domain)
    });
  },

  /** 试校验（不落库）。 */
  async validate(content: LexiconContent): Promise<ApiResult<LexiconValidationResult>> {
    return resultRequest<LexiconValidationResult>(`${BASE}/draft/validate`, jsonInit('POST', { content }));
  },

  /** 保存草稿：无头新建 v1；头为草稿原地更新（CAS）；头为已审批/已发布派生新草稿。 */
  async saveDraft(content: LexiconContent, expectedContentHash?: string | null): Promise<ApiResult<LexiconDraftOutcome>> {
    return resultRequest<LexiconDraftOutcome>(`${BASE}/draft`, jsonInit('PUT', {
      content,
      ...(expectedContentHash ? { expectedContentHash } : {})
    }));
  },

  /** 审批当前草稿：asset_state 0 → 1（进入待发布，尚未生效）。 */
  async approve(
    assetVersion: number,
    expectedContentHash?: string | null,
    domain = DEFAULT_LEXICON_DOMAIN
  ): Promise<ApiResult<LexiconDraftOutcome>> {
    return resultRequest<LexiconDraftOutcome>(`${BASE}/approve`, jsonInit('POST', {
      assetVersion,
      ...(expectedContentHash ? { expectedContentHash } : {})
    }, false, domainParam(domain)));
  },

  /** 版本历史分页（倒序）。 */
  async versions(
    offset = 0,
    limit = 20,
    domain = DEFAULT_LEXICON_DOMAIN
  ): Promise<ApiResult<LexiconVersionSummary[]>> {
    return resultRequest<LexiconVersionSummary[]>(`${BASE}/versions`, {
      ...getInit(),
      params: { offset: String(offset), limit: String(limit), ...domainParam(domain) }
    });
  },

  /** 指定资产版本的完整内容（版本对比与回滚重建草稿）。 */
  async versionDetail(
    assetVersion: number,
    domain = DEFAULT_LEXICON_DOMAIN
  ): Promise<ApiResult<LexiconVersionDetail>> {
    return resultRequest<LexiconVersionDetail>(`${BASE}/versions/${encodeURIComponent(String(assetVersion))}`, {
      ...getInit(),
      params: domainParam(domain)
    });
  },

  /** 指定发布版冻结的词典内容；publishVersion 缺省取最近成功发布。 */
  async published(
    publishVersion?: number | null,
    domain = DEFAULT_LEXICON_DOMAIN
  ): Promise<ApiResult<LexiconPublished>> {
    return resultRequest<LexiconPublished>(`${BASE}/published`, {
      ...getInit(),
      params: {
        ...(publishVersion !== undefined && publishVersion !== null ? { publishVersion: String(publishVersion) } : {}),
        ...domainParam(domain)
      }
    });
  },

  /** 首次初始化：从内置默认种子创建首份草稿；已初始化时后端返回 409。 */
  async importDefault(domain = DEFAULT_LEXICON_DOMAIN): Promise<ApiResult<LexiconDraftOutcome>> {
    return resultRequest<LexiconDraftOutcome>(`${BASE}/import-default`,
      jsonInit('POST', undefined, false, domainParam(domain)));
  }
};

/** 从 ApiError 中提取后端返回的结构化 violations（业务码 400 的 data 数组）。 */
export function extractLexiconViolations(error: unknown): LexiconViolation[] {
  if (!(error instanceof ApiError)) {
    return [];
  }
  const raw = error.data;
  let list: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const nested = (raw as { data?: unknown }).data;
    if (Array.isArray(nested)) {
      list = nested;
    }
  }
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter((item): item is LexiconViolation => {
    if (!item || typeof item !== 'object') {
      return false;
    }
    const candidate = item as Partial<LexiconViolation>;
    return typeof candidate.path === 'string' && typeof candidate.message === 'string';
  });
}

export default lexiconApi;
