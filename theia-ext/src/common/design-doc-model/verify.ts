/** 模型身份、稳定 ID 与 Markdown 投影一致性校验（纯函数）。 */
import { designDocModelSchema } from './schema';
import { projectDesignDocModel } from './projector';
import { designDocCleaningDependencyIssues, designDocVersionIssues } from './versioning';
import { designDocGrainIssues } from './grain';
import type {
  DesignDocModel,
  DesignDocIssue,
  DesignDocItem,
  DesignDocVerification,
  DesignDocCollection,
} from './types';

const COLLECTIONS: DesignDocCollection[] = [
  'indicators', 'cleaningRules', 'qualityRules', 'acceptanceItems', 'deliveryObjects',
];

function issue(
  code: DesignDocIssue['code'],
  message: string,
  extra: Partial<DesignDocIssue> = {},
): DesignDocIssue {
  return { code, message, ...extra };
}

export function normalizeHash(value: string | undefined): string {
  return String(value ?? '').replace(/^sha256:/, '').toLowerCase();
}

/**
 * 条目身份键：同一实体可以被写成不同 code（例如首轮用 C01、补写时用
 * cln_zip_prefix_lpad 别名），code 只是文档侧稳定编码，proposedId/assetId
 * 与 ruleCode/metricCode 才是实体身份。仅按 code 去重会漏掉这类重复。
 */
export function designDocItemIdentity(item: DesignDocItem): string {
  const declared = String(item.proposedId ?? item.assetId ?? '').trim().toLowerCase();
  if (declared) return `id:${declared}`;
  const fields = item.fields ?? {};
  const alias = String(fields.ruleCode ?? fields.metricCode ?? fields.qualityCode ?? '').trim().toLowerCase();
  return alias ? `alias:${alias}` : '';
}

export function verifyDesignDocModel(input: {
  model: unknown;
  document?: string;
  actualDocumentHash?: string;
  previous?: DesignDocModel | null;
}): DesignDocVerification {
  const parsed = designDocModelSchema.safeParse(input.model);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.slice(0, 20).map((item) => issue(
        'E_DESIGN_DOC_SHAPE',
        `${item.path.join('.') || '<root>'}: ${item.message}`,
        { field: item.path.join('.') },
      )),
    };
  }
  const model = parsed.data as DesignDocModel;
  const issues: DesignDocIssue[] = [];

  for (const collection of COLLECTIONS) {
    const seen = new Set<string>();
    const identityOwner = new Map<string, string>();
    for (const item of model[collection]) {
      const code = item.code.trim();
      if (!code || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(code)) {
        issues.push(issue('E_DESIGN_DOC_CODE', `${collection} 存在非法稳定 code：${code || '<空>'}`, {
          collection, itemRef: code, field: 'code',
        }));
      }
      const key = code.toUpperCase();
      if (seen.has(key)) {
        issues.push(issue('E_DESIGN_DOC_DUPLICATE', `${collection} 的 code 重复：${code}`, {
          collection, itemRef: code, field: 'code',
        }));
      }
      seen.add(key);
      // code 不同但指向同一实体（同一 proposedId/assetId 或同一 ruleCode）同样是重复条目：
      // 后续写入必须归并到既有编码，而不是新建第二条。
      const identity = designDocItemIdentity(item);
      if (identity && item.changeStatus !== 'removed') {
        const owner = identityOwner.get(identity);
        if (owner && owner.toUpperCase() !== key) {
          issues.push(issue(
            'E_DESIGN_DOC_DUPLICATE',
            `${collection} 的 ${code} 与 ${owner} 指向同一实体（共享身份 ${identity}）；请归并到 ${owner} 并把别名放到该条目的 proposedId/ruleCode，不要再建第二条`,
            { collection, itemRef: code, field: (item.proposedId ?? item.assetId) ? 'proposedId' : 'fields.ruleCode' },
          ));
        } else if (!owner) {
          identityOwner.set(identity, item.code);
        }
      }
    }

    const previousCodes = new Set((input.previous?.[collection] ?? []).map((item) => item.code.toUpperCase()));
    const currentCodes = new Set(model[collection].map((item) => item.code.toUpperCase()));
    for (const previousCode of previousCodes) {
      if (!currentCodes.has(previousCode)) {
        issues.push(issue(
          'E_DESIGN_DOC_ID_IMMUTABLE',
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
              'E_DESIGN_DOC_ID_IMMUTABLE',
              `${collection} ${item.code} 的 ${field} 不得从 ${before[field]} 改为 ${item[field]}`,
              { collection, itemRef: item.code, field },
            ));
          }
        }
      }
    }
  }

  // 升版纪律：口径/实现变更必须递增版本，升到 v2+ 必须给前置版本。
  issues.push(...designDocVersionIssues(model, input.previous ?? null));
  issues.push(...designDocCleaningDependencyIssues(model, input.previous ?? null));
  issues.push(...designDocGrainIssues(model));

  let actualDocumentHash = input.actualDocumentHash ? normalizeHash(input.actualDocumentHash) : undefined;
  if (input.document !== undefined) {
    issues.push(...verifyDesignDocProjection(model, input.document));
  }
  const expectedDocumentHash = normalizeHash(model.documentHash);
  if (actualDocumentHash && expectedDocumentHash !== actualDocumentHash) {
    issues.push(issue(
      'E_DESIGN_DOC_DOC_HASH',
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
export function verifyDesignDocProjection(model: DesignDocModel, currentDocument: string): DesignDocIssue[] {
  const projected = projectDesignDocModel(model, currentDocument);
  if (projected === currentDocument) return [];
  return [issue(
    'E_DESIGN_DOC_PROJECTION_MISMATCH',
    '当前 Markdown 与需求模型的确定性投影不一致；请使用模型工具重新生成托管章节，禁止直接改写模型托管区域',
  )];
}

export function allModelItems(model: DesignDocModel): Array<{ collection: DesignDocCollection; item: DesignDocItem }> {
  return COLLECTIONS.flatMap((collection) => model[collection].map((item) => ({ collection, item })));
}
