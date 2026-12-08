/** 模型身份、稳定 ID 与 Markdown 投影一致性校验（纯函数）。 */
import { requirementModelSchema } from './schema';
import { projectRequirementModel } from './projector';
import type {
  RequirementModel,
  RequirementModelIssue,
  RequirementModelItem,
  RequirementModelVerification,
  RequirementCollection,
} from './types';

const COLLECTIONS: RequirementCollection[] = [
  'indicators', 'cleaningRules', 'qualityRules', 'acceptanceItems', 'deliveryObjects',
];

function issue(
  code: RequirementModelIssue['code'],
  message: string,
  extra: Partial<RequirementModelIssue> = {},
): RequirementModelIssue {
  return { code, message, ...extra };
}

export function normalizeHash(value: string | undefined): string {
  return String(value ?? '').replace(/^sha256:/, '').toLowerCase();
}

export function verifyRequirementModel(input: {
  model: unknown;
  document?: string;
  actualDocumentHash?: string;
  previous?: RequirementModel | null;
}): RequirementModelVerification {
  const parsed = requirementModelSchema.safeParse(input.model);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 20).map((item) => issue(
        'E_REQUIREMENT_MODEL_SHAPE',
        `${item.path.join('.') || '<root>'}: ${item.message}`,
        { field: item.path.join('.') },
      )),
    };
  }
  const model = parsed.data as RequirementModel;
  const issues: RequirementModelIssue[] = [];

  for (const collection of COLLECTIONS) {
    const seen = new Set<string>();
    for (const item of model[collection]) {
      const code = item.code.trim();
      if (!code || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(code)) {
        issues.push(issue('E_REQUIREMENT_MODEL_CODE', `${collection} 存在非法稳定 code：${code || '<空>'}`, {
          collection, itemRef: code, field: 'code',
        }));
      }
      const key = code.toUpperCase();
      if (seen.has(key)) {
        issues.push(issue('E_REQUIREMENT_MODEL_DUPLICATE', `${collection} 的 code 重复：${code}`, {
          collection, itemRef: code, field: 'code',
        }));
      }
      seen.add(key);
    }

    const previousCodes = new Set((input.previous?.[collection] ?? []).map((item) => item.code.toUpperCase()));
    const currentCodes = new Set(model[collection].map((item) => item.code.toUpperCase()));
    for (const previousCode of previousCodes) {
      if (!currentCodes.has(previousCode)) {
        issues.push(issue(
          'E_REQUIREMENT_MODEL_ID_IMMUTABLE',
          `${collection} 不得删除或改名已有稳定编码：${previousCode}；请保留条目并标记 changeStatus=removed`,
          { collection, itemRef: previousCode, field: 'code' },
        ));
      }
    }
    if (input.previous) {
      const previousBindings = new Map(input.previous[collection].map((item) => [item.code.toUpperCase(), item]));
      for (const item of model[collection]) {
        const before = previousBindings.get(item.code.toUpperCase());
        if (!before) continue;
        for (const field of ['assetId', 'proposedId', 'docRef'] as const) {
          if (before[field] && item[field] && before[field] !== item[field]) {
            issues.push(issue(
              'E_REQUIREMENT_MODEL_ID_IMMUTABLE',
              `${collection} ${item.code} 的 ${field} 不得从 ${before[field]} 改为 ${item[field]}`,
              { collection, itemRef: item.code, field },
            ));
          }
        }
      }
    }
  }

  let actualDocumentHash = input.actualDocumentHash ? normalizeHash(input.actualDocumentHash) : undefined;
  if (input.document !== undefined) {
    issues.push(...verifyRequirementProjection(model, input.document));
  }
  const expectedDocumentHash = normalizeHash(model.documentHash);
  if (actualDocumentHash && expectedDocumentHash !== actualDocumentHash) {
    issues.push(issue(
      'E_REQUIREMENT_MODEL_DOC_HASH',
      '需求模型 documentHash 与当前 Markdown 不一致；文档或模型已被外部修改，请重新投影并审查',
      { field: 'documentHash' },
    ));
  }
  return {
    ok: issues.length === 0,
    issues,
    ...(actualDocumentHash ? { actualDocumentHash } : {}),
    expectedDocumentHash,
  };
}

/** 逐字比较“以当前文档为底重新投影”的结果，识别保留旧 hash 的局部篡改。 */
export function verifyRequirementProjection(model: RequirementModel, currentDocument: string): RequirementModelIssue[] {
  const projected = projectRequirementModel(model, currentDocument);
  if (projected === currentDocument) return [];
  return [issue(
    'E_REQUIREMENT_MODEL_PROJECTION_MISMATCH',
    '当前 Markdown 与需求模型的确定性投影不一致；请使用模型工具重新生成托管章节，禁止直接改写模型托管区域',
  )];
}

export function allModelItems(model: RequirementModel): Array<{ collection: RequirementCollection; item: RequirementModelItem }> {
  return COLLECTIONS.flatMap((collection) => model[collection].map((item) => ({ collection, item })));
}
