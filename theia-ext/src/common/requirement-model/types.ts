/**
 * 版本化需求事实模型。
 *
 * `fields` 使用需求字段字典的规范 key（code 除外），值统一为可投影到
 * Markdown 的字符串；复杂 params/extra 保留结构化 JSON。code 是稳定主键，
 * assetId/proposedId 是身份绑定，不得随表格行序变化。
 */
export const REQUIREMENT_MODEL_SCHEMA_VERSION = 'requirement-model/v1';

export type RequirementCollection =
  | 'indicators'
  | 'cleaningRules'
  | 'qualityRules'
  | 'acceptanceItems'
  | 'deliveryObjects';

export type RequirementChangeStatus = 'added' | 'changed' | 'removed' | 'unchanged';

export interface RequirementModelItem {
  code: string;
  name?: string;
  assetId?: string;
  proposedId?: string;
  docRef?: string;
  /** 规范字段 key → 字符串值；params 等 JSON 单元格也保存在这里。 */
  fields: Record<string, string>;
  extra?: Record<string, unknown>;
  changeStatus?: RequirementChangeStatus;
  /** 由 Node store 根据 code/name/fields/extra 计算。 */
  contentHash?: string;
}

export interface RequirementOpenQuestion {
  code: string;
  question: string;
  category?: string;
  blocking?: boolean;
  status?: string;
  affects?: string[];
}

export interface RequirementModel {
  schemaVersion: typeof REQUIREMENT_MODEL_SCHEMA_VERSION;
  /** 投影后的完整 Markdown sha256（不带 sha256: 前缀）。 */
  documentHash: string;
  indicators: RequirementModelItem[];
  cleaningRules: RequirementModelItem[];
  qualityRules: RequirementModelItem[];
  acceptanceItems: RequirementModelItem[];
  deliveryObjects: RequirementModelItem[];
  openQuestions: RequirementOpenQuestion[];
  extra?: Record<string, unknown>;
}

export type RequirementModelIssueCode =
  | 'E_REQUIREMENT_MODEL_SHAPE'
  | 'E_REQUIREMENT_MODEL_VERSION'
  | 'E_REQUIREMENT_MODEL_CODE'
  | 'E_REQUIREMENT_MODEL_DUPLICATE'
  | 'E_REQUIREMENT_MODEL_ID_IMMUTABLE'
  | 'E_REQUIREMENT_MODEL_DOC_HASH'
  | 'E_REQUIREMENT_MODEL_PROJECTION_MISMATCH';

export interface RequirementModelIssue {
  code: RequirementModelIssueCode;
  collection?: RequirementCollection;
  itemRef?: string;
  field?: string;
  message: string;
}

export interface RequirementModelVerification {
  ok: boolean;
  issues: RequirementModelIssue[];
  actualDocumentHash?: string;
  expectedDocumentHash?: string;
}

export interface RequirementModelPathInfo {
  docPath: string;
  modelPath: string;
  domain: string;
}
