/**
 * 显式旧稿导入器：仅允许 docs-requirement-model rebuild 与迁移测试调用。
 *
 * 本函数不是运行时回退：不会被 finalize、code-load、submit 或 Theia 提交
 * 隐式调用。缺失的稳定 ID 原样保留，由模型预检报告，禁止程序猜测或补造。
 */
import { parseRequirementDocument } from '../requirement-document';
import { REQUIREMENT_MODEL_SCHEMA_VERSION } from './types';
import type { RequirementModel, RequirementModelItem } from './types';

export function buildRequirementModelFromLegacyMarkdown(
  document: string,
  documentHash: string,
): RequirementModel {
  const parsed = parseRequirementDocument(document);
  const convert = (kind: 'metric' | 'cleaning' | 'quality'): RequirementModelItem[] => {
    const items = new Map<string, RequirementModelItem>();
    const add = (
      code: string,
      fields: Record<string, string>,
      name?: string,
      extraFields?: Record<string, string>,
    ): void => {
      if (!code || items.has(code)) return;
      const allFields = { ...fields, ...extraFields };
      const proposedId = allFields.proposedId
        || (allFields.status?.includes('拟新增') ? allFields.assetId : undefined);
      items.set(code, {
        code,
        ...(name ? { name } : {}),
        ...(!proposedId && allFields.assetId ? { assetId: allFields.assetId } : {}),
        ...(proposedId ? { proposedId } : {}),
        docRef: code,
        fields: allFields,
      });
    };
    for (const entry of parsed.entries.filter((row) => row.kind === kind)) {
      add(entry.code, entry.fields, entry.fields.name, entry.extraFields);
    }
    for (const entry of parsed.labeledEntries.filter((row) => row.kind === kind)) {
      add(entry.code, entry.fields, entry.fields.name);
    }
    return [...items.values()];
  };

  return {
    schemaVersion: REQUIREMENT_MODEL_SCHEMA_VERSION,
    documentHash,
    indicators: convert('metric'),
    cleaningRules: convert('cleaning'),
    qualityRules: convert('quality'),
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
  };
}
