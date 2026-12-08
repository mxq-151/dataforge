/**
 * 自动推送前的文档条目 ↔ 服务端记录协调。
 *
 * 右键流程不代替用户做删除确认：已有条目若在当前 Markdown 中缺失或身份无法对应，
 * 返回 blocker 并停止保存。对于审批已回绑的同内容条目，保留 resolved/assetId，
 * 避免重复推送同一文档时把它重新降级为 proposed。
 */
import type { MappedRequirementItems } from './requirement-record-items';
import type { ProposalRecord } from './requirement-proposals';
import type { RequirementRecord } from './requirement-record-types';

export type MainItemField = 'indicators' | 'cleaningRules' | 'qualityRules';

const FIELD_LABELS: Record<MainItemField, string> = {
  indicators: '指标',
  cleaningRules: '清洗规则',
  qualityRules: '质检规则'
};

const SERVER_BINDING_KEYS = [
  'assetId', 'proposedId', 'status', 'assetVersion', 'resolvedReqVersion',
  'reviewNote', 'reviewedBy', 'reviewedAt', 'createdAt', 'updatedAt'
];

function objectItems(value: unknown): ProposalRecord[] {
  return Array.isArray(value) ? value.filter((item): item is ProposalRecord => Boolean(item && typeof item === 'object' && !Array.isArray(item))) : [];
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim();
}

function ownId(item: ProposalRecord): string {
  return text(item.assetId) || text(item.proposedId);
}

function itemRef(item: ProposalRecord): string {
  return text(item.docRef) || text(item.code) || text(item.ruleCode) || ownId(item) || '未命名条目';
}

function compatibleByIdentity(existing: ProposalRecord, parsed: ProposalRecord): boolean {
  const left = ownId(existing);
  const right = ownId(parsed);
  return !left || !right || left === right;
}

function sameStableContent(left: ProposalRecord, right: ProposalRecord): boolean {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => !SERVER_BINDING_KEYS.includes(key))
          .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
          .map(([key, child]) => [key, normalize(child)])
      );
    }
    return value;
  };
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function isResolved(existing: ProposalRecord): boolean {
  const status = text(existing.status).toLowerCase();
  return ['resolved', 'existing', 'published', 'approved', 'active', '已发布', '已存在', '已解析'].includes(status)
    || Boolean(text(existing.assetId) && !text(existing.proposedId));
}

export interface ReconciledRequirementItems {
  indicators: ProposalRecord[] | null;
  cleaningRules: ProposalRecord[] | null;
  qualityRules: ProposalRecord[] | null;
  blockers: string[];
  warnings: string[];
}

export function reconcileRequirementMainItems(
  parsed: MappedRequirementItems,
  record: RequirementRecord
): ReconciledRequirementItems {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const output = {} as Record<MainItemField, ProposalRecord[] | null>;

  for (const field of Object.keys(FIELD_LABELS) as MainItemField[]) {
    const incoming = parsed[field];
    const existingValue = record[field];
    const existing = objectItems(existingValue);

    if (incoming.length === 0) {
      if (existing.length > 0) {
        blockers.push(
          `当前 Markdown 未解析到任何${FIELD_LABELS[field]}，但需求记录已有 ${existing.length} 项（${existing.map(itemRef).join('、')}）；`
          + '自动推送不会把该类条目改成空数组。若确实要清空，请在「需求与提案」中核对并显式保存。'
        );
      } else if (existingValue === null || existingValue === undefined) {
        // null = 尚未提取；不能因为本次没有解析到行就冒充“明确清空”。
        output[field] = null;
      } else {
        output[field] = [];
      }
      continue;
    }

    const merged = [...incoming];
    const usedParsed = new Set<number>();
    const unmatched: string[] = [];

    for (const previous of existing) {
      const previousId = ownId(previous);
      let matchIndex = -1;

      if (previousId) {
        matchIndex = incoming.findIndex((candidate, index) => !usedParsed.has(index) && ownId(candidate) === previousId);
      }
      if (matchIndex < 0) {
        const docRef = text(previous.docRef);
        if (docRef) {
          matchIndex = incoming.findIndex((candidate, index) =>
            !usedParsed.has(index)
            && text(candidate.docRef) === docRef
            && compatibleByIdentity(previous, candidate)
          );
        }
      }
      if (matchIndex < 0) {
        const code = text(previous.code) || text(previous.ruleCode);
        if (code) {
          matchIndex = incoming.findIndex((candidate, index) =>
            !usedParsed.has(index)
            && (text(candidate.code) === code || text(candidate.ruleCode) === code)
            && compatibleByIdentity(previous, candidate)
          );
        }
      }

      if (matchIndex < 0) {
        unmatched.push(itemRef(previous));
        continue;
      }

      usedParsed.add(matchIndex);
      const next = incoming[matchIndex];
      if (isResolved(previous) && sameStableContent(previous, next)) {
        // 审批回绑只改变绑定字段，不应因 Markdown 仍写“拟新增”而重新生成 PENDING 提案。
        const { proposedId: _proposedId, status: _status, ...content } = next;
        merged[matchIndex] = {
          ...content,
          assetId: text(previous.assetId),
          ...(previous.assetVersion !== null && previous.assetVersion !== undefined
            ? { assetVersion: previous.assetVersion }
            : {}),
          status: 'resolved'
        };
        warnings.push(`${FIELD_LABELS[field]} ${itemRef(next)} 已是 resolved 且内容未变，本次保持正式资产绑定，不重复登记提案`);
      } else if (isResolved(previous) && ownId(previous) && ownId(previous) === ownId(next)) {
        // 同一正式资产的内容更新：保留 assetId 供删除对比与旧版引用校验，
        // 同时以同值 proposedId/status=proposed 登记更新提案。若移除 assetId，
        // 后端会把“修改口径”误判为“删除旧资产 + 新建”。
        const stableAssetId = text(previous.assetId) || ownId(previous);
        merged[matchIndex] = {
          ...next,
          assetId: stableAssetId,
          proposedId: stableAssetId,
          status: 'proposed'
        };
      }
    }

    if (unmatched.length > 0) {
      blockers.push(
        `需求记录中的${FIELD_LABELS[field]} ${unmatched.join('、')} 未出现在当前 Markdown，或稳定 ID 无法对应；`
        + '自动推送不会删除或替换它们。请在「需求与提案」中核对后显式保存，或恢复文档条目。'
      );
    }
    output[field] = merged;
  }

  return { ...output, blockers, warnings: [...new Set(warnings)] };
}
