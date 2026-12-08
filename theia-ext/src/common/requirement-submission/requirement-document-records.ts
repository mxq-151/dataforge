/**
 * Theia 与 DSH 共用的需求文档 → 新需求记录条目入口。
 * 返回五类记录字段中的前三类；验收/交付对象未可靠提取时为 null。
 */
import { buildRequirementSubmission } from './requirement-proposals';
import { normalizeRequirementRecordItems } from './requirement-record-items';
import type { MappedRequirementItems } from './requirement-record-items';

export interface ParsedRequirementDocumentItems extends MappedRequirementItems {
  warnings: string[];
  counts: { metrics: number; cleaningRules: number; qualityRules: number };
}

export function parseRequirementDocumentItems(document: string): ParsedRequirementDocumentItems {
  const prepared = buildRequirementSubmission({ title: '需求记录', document });
  if (!prepared.ok) {
    return {
      indicators: [],
      cleaningRules: [],
      qualityRules: [],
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
    warnings: prepared.warnings,
    counts: prepared.parsed?.counts ?? { metrics: 0, cleaningRules: 0, qualityRules: 0 }
  };
}
