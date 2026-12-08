/**
 * G4 需求 API：把需求文档交给 dataforge-server，创建需求并触发后端异步生成。
 *
 * 后端契约（需求接口 §G4，对应设计文档已随后端仓库移除）：
 * - 统一响应 `Result<T>`，本模块的 `envelopeRequest` 已拆出 data；
 * - POST /ontology/v2/requirements  { title, document, attachments?, acceptanceCriteria? }
 *   → data=RequirementVO；status=generating 即受理成功，生成失败回 failed 并记 errorMessage；
 * - GET  /ontology/v2/requirements/{id} → data=RequirementVO（轮询 status / artifactApprovals）。
 * 需求是流程域工作项（不入资产状态机），创建后不可编辑——文档修正需新建需求。
 *
 * 字段口径以服务端 RequirementVO 为准：时间字段是 createTime / updateTime
 * （设计稿里的 createdAt 未落地），产物引用是 artifactApprovals（proposal approval 的 id 列表）。
 */

import { envelopeRequest } from './envelope';
import type { ApiResult } from './envelope';
import { prepareRequirementCreatePayload, type RequirementProposals } from '../requirement/requirement-proposals';

const API_BASE = '/api/ontology/v2';

/** 流程状态（非资产状态）：创建即 generating；失败 failed；另有 closed。 */
export type RequirementStatus = 'generating' | 'generated' | 'applied' | 'failed' | 'closed';

export interface RequirementVO {
  id: number;
  title: string;
  document?: string | null;
  attachments?: string[] | null;
  status: RequirementStatus | string;
  acceptanceCriteria?: unknown;
  /** 直推通道回执；approvalIds 存在只代表待审批，不代表已发布。 */
  directOutcome?: {
    written?: string[];
    rejected?: string[];
    approvalIds?: number[];
    warnings?: unknown[];
    findings?: Array<{ channel?: string; code?: string; message?: string; severity?: string } | string>;
  } | null;
  /** 生成出的 proposal approval id 列表（指标 / 清洗 / 质检三类，待签核） */
  artifactApprovals?: number[] | null;
  /** 生成过程备注（例如 LLM 关闭时跳过提案的原因） */
  generateNote?: string | null;
  /** status=failed 时的失败原因 */
  errorMessage?: string | null;
  createdBy?: number | null;
  createTime?: string | null;
  updateTime?: string | null;
}

export interface RequirementCreatePayload {
  title: string;
  document: string;
  attachments?: string[];
  /** 验收标准（结构化 JSON，随需求存，不进本体） */
  acceptanceCriteria?: unknown;
  /** 文档解析出的 metric / cleaning / governance 三通道提案。 */
  proposals?: RequirementProposals;
  source?: string;
  projectName?: string;
  docName?: string;
  docVersion?: string;
  docHash?: string;
  specHash?: string;
  /** 仅用于本地构造与结果提示，不会序列化到请求体。 */
  onWarnings?: (warnings: string[]) => void;
}

export class RequirementDocumentInvalidError extends Error {
  readonly code = 'E_REQUIREMENT_DOC_INVALID';
  readonly errors: string[];

  constructor(errors: string[]) {
    super(errors.join('；'));
    this.name = 'RequirementDocumentInvalidError';
    this.errors = errors;
  }
}

export const requirementApi = {
  /** 创建需求：受理后触发异步生成；有固定章节的需求文档同时携带确定性 proposals。 */
  async create(payload: RequirementCreatePayload): Promise<ApiResult<RequirementVO>> {
    const { onWarnings, ...wirePayload } = payload;
    const prepared = prepareRequirementCreatePayload(wirePayload);
    if (!prepared.ok) {
      throw new RequirementDocumentInvalidError(prepared.errors);
    }
    onWarnings?.(prepared.warnings);
    return envelopeRequest<RequirementVO>(`${API_BASE}/requirements`, {
      method: 'POST',
      body: JSON.stringify(prepared.payload)
    });
  },

  /** 需求详情：提交后轮询 status 与 artifactApprovals。 */
  async detail(id: number): Promise<ApiResult<RequirementVO>> {
    return envelopeRequest<RequirementVO>(`${API_BASE}/requirements/${id}`, {
      method: 'GET',
      cache: 'no-store',
      suppressError: true
    });
  }
};

export default requirementApi;
