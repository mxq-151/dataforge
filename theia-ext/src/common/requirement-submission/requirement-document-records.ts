/**
 * Theia 与 DSH 共用的需求文档 → 新需求记录条目入口。
 * 返回五类记录字段中的前三类；验收/交付对象未可靠提取时为 null。
 */
import { buildRequirementSubmission } from './requirement-proposals';
import { normalizeRequirementRecordItems } from './requirement-record-items';
import type { MappedRequirementItems, RequirementMappingIssue } from './requirement-record-items';
import type { ProposalRecord } from './requirement-proposals';

export interface ParsedRequirementDocumentItems extends MappedRequirementItems {
  acceptanceItems: ProposalRecord[] | null;
  deliveryObjects: ProposalRecord[] | null;
  warnings: string[];
  counts: { metrics: number; cleaningRules: number; qualityRules: number };
}

export interface RequirementRecordPreflight {
  ok: boolean;
  parsed: ParsedRequirementDocumentItems;
  /** 与 docs-submit/Theia 提交完全一致的本地阻断项。 */
  issues: RequirementMappingIssue[];
  warnings: string[];
  message?: string;
}

/**
 * 定稿、提交和 UI 共用的本地需求记录预检。
 * 只做确定性解析与规范化，不发起任何网络写入；parsed.issues 全部为阻断项。
 */
export function preflightRequirementDocumentItems(document: string): RequirementRecordPreflight {
  const parsed = parseRequirementDocumentItems(document);
  const parseErrors = parsed.issues.filter(issue => issue.code === 'unparseable');
  if (parseErrors.length > 0) {
    return {
      ok: false,
      parsed,
      issues: parseErrors,
      warnings: parsed.warnings,
      message: parseErrors.slice(0, 6).map(issue => issue.message).join('；'),
    };
  }

  const totalParsed = parsed.indicators.length + parsed.cleaningRules.length + parsed.qualityRules.length;
  if (totalParsed === 0) {
    const issue: RequirementMappingIssue = {
      code: 'unparseable',
      itemType: 'indicators',
      itemRef: '',
      message: '未从当前 Markdown 解析到任何指标/清洗/质检条目；已停止自动保存和上线，避免把空数组误当作明确清空。若确实要清空，请在需求中心核对后手动保存。',
    };
    return {
      ok: false,
      parsed,
      issues: [issue],
      warnings: parsed.warnings,
      message: issue.message,
    };
  }

  if (parsed.issues.length > 0) {
    return {
      ok: false,
      parsed,
      issues: parsed.issues,
      warnings: parsed.warnings,
      message: `${parsed.issues.slice(0, 6).map(issue => issue.message).join('；')} 尚未保存或上线；请修正文档后重新提交。`,
    };
  }

  return { ok: true, parsed, issues: [], warnings: parsed.warnings };
}

export function parseRequirementDocumentItems(document: string): ParsedRequirementDocumentItems {
  const prepared = buildRequirementSubmission({ title: '需求记录', document });
  if (!prepared.ok) {
    return {
      indicators: [],
      cleaningRules: [],
      qualityRules: [],
      acceptanceItems: null,
      deliveryObjects: null,
      issues: prepared.errors.map(message => ({
        code: 'unparseable' as const,
        itemType: 'indicators' as const,
        itemRef: '',
        message
      })),
      warnings: prepared.warnings,
      counts: { metrics: 0, cleaningRules: 0, qualityRules: 0 }
    };
  }
  const mapped = normalizeRequirementRecordItems(prepared.parsed?.proposals ?? {
    indicators: [], cleaningRules: [], qualityRules: [], acceptanceItems: null, deliveryObjects: null
  });
  return {
    ...mapped,
    acceptanceItems: prepared.parsed?.proposals.acceptanceItems ?? null,
    deliveryObjects: prepared.parsed?.proposals.deliveryObjects ?? null,
    warnings: prepared.warnings,
    counts: prepared.parsed?.counts ?? { metrics: 0, cleaningRules: 0, qualityRules: 0 }
  };
}
