/**
 * 升版纪律契约：口径版本 / 清洗版本 + 前置版本。
 *
 * 规则（与提示词 01 §9 第 6 条一致）：
 * - 指标必须有 caliberVersion，清洗规则必须有 cleaningVersion，格式 vN / vN.M；
 * - 口径指纹（caliber/logicalExpression/filterPredicate/joinPath/timeBinding/sourceTable…）或清洗元数据指纹（action/params/target…）
 *   相对上一版发生变化时，版本必须递增，否则视为“静默改口径”；
 * - 版本递增到 v2 及以上时，清洗规则必须给出 predecessorCleaning（上一版版本号），保证可回溯。
 *
 * 指纹只用规范化后的字段文本，不依赖 Node API（浏览器与 DSH 共用）。
 */
import type { DesignDocIssue, DesignDocItem, DesignDocModel } from './types';

export const VERSION_PATTERN = /^v\d+(?:\.\d+)*$/i;

/** 决定“指标口径是否变了”的字段；只放会影响结果值的字段，展示类字段不算。 */
const CALIBER_KEYS = [
  'definition', 'caliber', 'logicalExpression', 'filterPredicate', 'joinPath', 'timeBinding',
  'metricGrain', 'sourceTable', 'sourceSpec', 'targetTable', 'unit', 'precision', 'rounding',
  'additivity', 'direction', 'derivation', 'windowSpec',
  'querySemantics', 'drillPaths', 'sliceableBy',
  'eventTimeField', 'timeGrain', 'timeFieldSource', 'eventTimeRole', 'timezone',
  'boundary', 'alignment', 'timeRequiredFilter', 'timeWindow',
] as const;

/** 决定“清洗元数据是否变了”的字段（实现 SQL 已由 ETL SQL 锚点承接）。 */
const CLEANING_KEYS = [
  'action', 'params', 'targetLevel', 'targetTable', 'targetFields',
  'sourceTable', 'executionOrder', 'exception', 'scope',
] as const;

function fingerprint(item: DesignDocItem, keys: readonly string[]): string {
  const fields = item.fields ?? {};
  return keys
    .map((key) => `${key}=${String(fields[key] ?? '').trim()}`)
    .join('\u0001');
}

export function caliberFingerprint(item: DesignDocItem): string {
  return fingerprint(item, CALIBER_KEYS);
}

export function cleaningFingerprint(item: DesignDocItem): string {
  return fingerprint(item, CLEANING_KEYS);
}

/** 解析版本号；非法返回 null。 */
export function parseVersion(value: string | undefined): number[] | null {
  const raw = String(value ?? '').trim();
  if (!VERSION_PATTERN.test(raw)) return null;
  return raw.slice(1).split('.').map(part => Number(part));
}

/** a - b：>0 表示 a 更新；非法版本按 0 处理。 */
export function compareVersion(left: string | undefined, right: string | undefined): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

interface VersionedCollection {
  collection: 'indicators' | 'cleaningRules';
  versionKey: 'caliberVersion' | 'cleaningVersion';
  label: string;
  fingerprintOf: (item: DesignDocItem) => string;
}

const VERSIONED: VersionedCollection[] = [
  { collection: 'indicators', versionKey: 'caliberVersion', label: '指标', fingerprintOf: caliberFingerprint },
  { collection: 'cleaningRules', versionKey: 'cleaningVersion', label: '清洗规则', fingerprintOf: cleaningFingerprint },
];

function issue(
  code: DesignDocIssue['code'],
  message: string,
  extra: Partial<DesignDocIssue> = {},
): DesignDocIssue {
  return { code, message, ...extra };
}

/** 升版纪律校验。`previous` 为空时只做「必备 + 格式」；有上一版模型时追加
 * 「改了口径却没升版」与「升版缺前置版本」两类阻断。 */
export function designDocVersionIssues(
  model: DesignDocModel,
  previous?: DesignDocModel | null,
): DesignDocIssue[] {
  const issues: DesignDocIssue[] = [];

  for (const spec of VERSIONED) {
    const previousByCode = new Map(
      (previous?.[spec.collection] ?? []).map(item => [item.code.toUpperCase(), item]),
    );
    for (const item of model[spec.collection]) {
      if (item.changeStatus === 'removed') continue;
      const version = String(item.fields?.[spec.versionKey] ?? '').trim();
      if (!version) {
        issues.push(issue(
          'E_VERSION_MISSING',
          `${spec.label} ${item.code} 缺少 ${spec.versionKey}（格式 vN / vN.M）：口径与实现必须可追溯版本`,
          { collection: spec.collection, itemRef: item.code, field: `fields.${spec.versionKey}` },
        ));
        continue;
      }
      if (!parseVersion(version)) {
        issues.push(issue(
          'E_VERSION_FORMAT',
          `${spec.label} ${item.code} 的 ${spec.versionKey}=${version} 不是合法版本号（vN / vN.M）`,
          { collection: spec.collection, itemRef: item.code, field: `fields.${spec.versionKey}` },
        ));
        continue;
      }

      const before = previousByCode.get(item.code.toUpperCase());
      if (!before) continue;
      const beforeVersion = String(before.fields?.[spec.versionKey] ?? '').trim();
      const changed = spec.fingerprintOf(before) !== spec.fingerprintOf(item);
      const delta = compareVersion(version, beforeVersion);
      if (changed && delta <= 0) {
        issues.push(issue(
          'E_VERSION_NOT_BUMPED',
          `${spec.label} ${item.code} 的口径/实现已变更，但 ${spec.versionKey} 未递增（${beforeVersion || '空'} → ${version}）`,
          { collection: spec.collection, itemRef: item.code, field: `fields.${spec.versionKey}` },
        ));
      }
      if (spec.collection === 'cleaningRules' && delta > 0 && version !== 'v1') {
        const predecessor = String(item.fields?.predecessorCleaning ?? '').trim();
        if (!predecessor) {
          issues.push(issue(
            'E_PREDECESSOR_MISSING',
            `清洗规则 ${item.code} 升到 ${version} 但缺少 predecessorCleaning（应填上一版 ${beforeVersion || 'v1'}）`,
            { collection: 'cleaningRules', itemRef: item.code, field: 'fields.predecessorCleaning' },
          ));
        } else if (!parseVersion(predecessor)) {
          issues.push(issue(
            'E_VERSION_FORMAT',
            `清洗规则 ${item.code} 的 predecessorCleaning=${predecessor} 不是合法版本号`,
            { collection: 'cleaningRules', itemRef: item.code, field: 'fields.predecessorCleaning' },
          ));
        }
      }
    }
  }

  return issues;
}
