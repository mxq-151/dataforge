/** 模型形状、code 和粒度校验（纯函数；不涉及文档哈希/投影/版本）。 */
import { designDocModelSchema } from './schema';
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

/** 条目身份键：以文档侧稳定编码 code 为准。 */
export function designDocItemIdentity(item: DesignDocItem): string {
  return String(item.code ?? '').trim().toLowerCase();
}

/** 条目的别名键（fields.ruleCode / metricCode / qualityCode），用于检出同实体的重复条目。 */
function designDocItemAlias(item: DesignDocItem): string {
  const fields = item.fields ?? {};
  return String(fields.ruleCode ?? fields.metricCode ?? fields.qualityCode ?? '').trim().toUpperCase();
}

export function verifyDesignDocModel(input: { model: unknown }): DesignDocVerification {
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
    const keyOwner = new Map<string, string>();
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
      // code 与 fields.ruleCode/metricCode/qualityCode 别名共同构成同实体判定键：
      // 不同 code 但指向同一别名同样是重复条目。
      const keys = [key];
      const alias = designDocItemAlias(item);
      if (alias && !keys.includes(alias)) keys.push(alias);
      for (const current of keys) {
        const owner = keyOwner.get(current);
        if (owner && owner.toUpperCase() !== key) {
          issues.push(issue(
            'E_DESIGN_DOC_DUPLICATE',
            `${collection} 的 ${code} 与 ${owner} 指向同一标识（${current}）；请归并到 ${owner} 并删除重复条目`,
            { collection, itemRef: code, field: `fields.${current.toLowerCase()}` },
          ));
        } else if (!owner) {
          keyOwner.set(current, code);
        }
      }
    }
  }

  issues.push(...designDocGrainIssues(model));

  return { ok: issues.length === 0, issues };
}
