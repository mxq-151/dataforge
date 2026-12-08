/**
 * 需求记录 / 提案的线上 DTO。
 * 浏览器 API 与 DSH 共用，禁止把旧 /requirements 需求单字段混入这些类型。
 */

export type RequirementItemCollection = unknown[] | null;

export interface RequirementRecord {
  filePath: string;
  reqVersion: number;
  reqStatus: 0 | 1 | number;
  reqContent: string;
  indicators: RequirementItemCollection;
  cleaningRules: RequirementItemCollection;
  qualityRules: RequirementItemCollection;
  acceptanceItems?: RequirementItemCollection;
  deliveryObjects?: RequirementItemCollection;
  contentMd5?: string | null;
  hasOnline?: boolean;
  onlineSince?: string | null;
  createdBy?: number | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedAt?: string | null;
  publishNotice?: string | null;
}

export interface RequirementRecordSaveResult {
  record: RequirementRecord;
  changed: boolean;
}

export interface RequirementRecordPage {
  records: RequirementRecord[];
  total: number;
}

export interface RequirementIssue {
  severity: 'error' | 'warning' | string;
  field?: string | null;
  message: string;
  itemRef?: string | null;
  assetId?: string | null;
  itemIndex?: number | null;
  jsonPointer?: string | null;
}

export interface RemovalCandidate {
  assetId: string;
  entityType: string;
  assetVersion?: number | null;
  requirementField?: string | null;
  displayName?: string | null;
  deletable?: boolean;
  skipReason?: string | null;
  referencingAssets?: string[];
  warnings?: string[];
}

export interface RemovalImpact {
  removedCount: number;
  assets: RemovalCandidate[];
  confirmationRequired: boolean;
  confirmationToken?: string | null;
  notice?: string | null;
}

export interface RequirementValidation {
  filePath: string;
  reqVersion: number;
  reqStatus: number;
  passed: boolean;
  issues: RequirementIssue[];
  removalImpact?: RemovalImpact | null;
}

export interface RequirementLink {
  filePath: string;
  reqVersion: number;
  itemType: string;
  itemIndex: number;
  itemRef?: string | null;
  relationType?: string | null;
  assetId: string;
  entityType: string;
  jsonPointer?: string | null;
  linkStatus?: string | null;
}

export interface QualityEvidence {
  qualityAssetId: string;
  resultId?: number | null;
  ruleId?: number | null;
  resultStatus?: string | null;
  batchNo?: string | null;
  resultCreatedAt?: string | null;
  targetAssetId?: string | null;
  targetType?: string | null;
}

export interface RequirementLinks {
  reqVersion: number;
  persisted: boolean;
  links: RequirementLink[];
  qualityEvidence?: QualityEvidence[];
}

export interface TraceNode {
  assetId: string;
  entityType: string;
  assetVersion?: number | null;
  requirementField?: string | null;
  displayName?: string | null;
  payload?: Record<string, unknown> | null;
}

export interface TraceEdge {
  source: string;
  target: string;
  relation: string;
  direction: 'OUT' | 'IN' | string;
  requirementField?: string | null;
  evidence?: string | null;
}

export interface UnresolvedAsset {
  assetId: string;
  requirementField?: string | null;
  itemIndex?: number | null;
  sourceAssetId?: string | null;
  relation?: string | null;
  reason?: string | null;
}

export interface RequirementTrace {
  filePath: string;
  reqVersion: number;
  reqStatus: number;
  relationSource?: string | null;
  complete: boolean;
  truncated: boolean;
  warnings: string[];
  nodes: TraceNode[];
  edges: TraceEdge[];
  unresolved: UnresolvedAsset[];
}

export interface RequirementProposal {
  id: number;
  filePath: string;
  reqVersion: number;
  itemType: string;
  itemIndex: number;
  itemRef?: string | null;
  proposedId?: string | null;
  entityType?: string | null;
  specJson?: string | null;
  resolvedSpecJson?: string | null;
  proposalStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | string;
  assetVersion?: number | null;
  resolvedReqVersion?: number | null;
  reviewNote?: string | null;
  reviewedBy?: number | null;
  reviewedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ProposalApprovalResult {
  proposals: RequirementProposal[];
  resolvedReqVersions: Record<string, number>;
}

export interface RequirementRecordPayload {
  filePath: string;
  reqContent: string;
  indicators?: unknown[] | null;
  cleaningRules?: unknown[] | null;
  qualityRules?: unknown[] | null;
  acceptanceItems?: unknown[] | null;
  deliveryObjects?: unknown[] | null;
  expectedVersion?: number;
}
