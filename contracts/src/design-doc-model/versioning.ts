/**
 * 模型级变更告警（替代旧版本号强校验）。
 *
 * 版本号字段不落文档（2.2/2.3/2.4 列头固定），版本链由 `.vds/versions` 快照与文档历史跟踪。
 * 对比上一快照解析出的模型与当前模型（仅比较两边都存在的 code），对"静默改口径/元数据"
 * 输出 warning（不阻断）：
 * - 指标：2.2 投影字段（definition/unit/metricGrain/sourceTable/sourceSpec/targetTable/
 *   additivity/direction/rounding/derivation/windowSpec/drillPaths）+ design.metricDrills[code].sliceableBy；
 * - 清洗规则：2.3 字段（meaning/exception/owner/remark）+ 2.8.1 的 sourceTable/targetTable；
 * - 质检规则：2.4 字段（meaning/severity/handling/trigger/acceptance/metricRef/owner/remark）+
 *   2.8.2 的 ruleType/targetTable/targetField。
 *
 * 纯函数，不依赖 Node API（浏览器与 DSH 共用）。
 */
import type { DesignDocIssue, DesignDocItem, DesignDocModel } from './types';

/** 决定“指标口径/元数据是否变了”的字段集合（2.2 业务/治理元数据）。 */
const METRIC_CHANGE_KEYS = [
  'definition', 'unit', 'metricGrain', 'sourceTable', 'sourceSpec', 'targetTable',
  'additivity', 'direction', 'rounding', 'derivation', 'windowSpec', 'drillPaths',
] as const;

/** 决定“清洗规则元数据是否变了”的字段集合（2.3）。 */
const CLEANING_CHANGE_KEYS = ['meaning', 'exception', 'owner', 'remark'] as const;

/** 决定“质检规则元数据是否变了”的字段集合（2.4）。 */
const QUALITY_CHANGE_KEYS = [
  'meaning', 'severity', 'handling', 'trigger', 'acceptance', 'metricRef', 'owner', 'remark',
] as const;

/** 2.8.1 清洗物理映射对比键。 */
const CLEANING_MAPPING_CHANGE_KEYS = ['sourceTable', 'targetTable'] as const;

/** 2.8.2 质检物理映射对比键。 */
const QUALITY_MAPPING_CHANGE_KEYS = ['ruleType', 'targetTable', 'targetField'] as const;

function text(value: unknown): string {
  return String(value ?? '').trim();
}

function fieldText(item: DesignDocItem, key: string): string {
  return text(item.fields?.[key]);
}

function changedFieldKeys(
  previousItem: DesignDocItem,
  currentItem: DesignDocItem,
  keys: readonly string[],
  prefix = '',
): string[] {
  return keys
    .filter(key => fieldText(previousItem, key) !== fieldText(currentItem, key))
    .map(key => `${prefix}${key}`);
}

function changedMappingKeys(
  previousMapping: Record<string, unknown> | undefined,
  currentMapping: Record<string, unknown> | undefined,
  keys: readonly string[],
  prefix: string,
): string[] {
  return keys
    .filter(key => text(previousMapping?.[key]) !== text(currentMapping?.[key]))
    .map(key => `${prefix}${key}`);
}

function drillKey(model: DesignDocModel, metricCode: string): string {
  const drill = (model.design?.metricDrills ?? [])
    .find(entry => text(entry.metricCode) === metricCode);
  const refs = (drill?.sliceableBy ?? []).map(ref => text(ref)).filter(Boolean);
  return [...new Set(refs)].sort().join('\u0001');
}

function indexByCode(items: readonly DesignDocItem[]): Map<string, DesignDocItem> {
  const map = new Map<string, DesignDocItem>();
  for (const item of items ?? []) {
    const key = text(item.code).toLowerCase();
    if (key && !map.has(key)) map.set(key, item);
  }
  return map;
}

function warningIssue(
  collection: DesignDocIssue['collection'],
  code: string,
  changed: string[],
  subject: string,
): DesignDocIssue {
  return {
    code: 'caliber-silent-change',
    severity: 'warning',
    collection,
    itemRef: code,
    ...(changed.length === 1 ? { field: changed[0] } : {}),
    message: `${subject} ${code} 的口径/元数据已变更但无版本声明（版本由文档历史跟踪）：${changed.join('、')}`,
  };
}

/**
 * 对比上一快照模型与当前模型，输出静默变更告警（warning，不阻断）。
 * 仅比较两边都存在的 code；仅存在于一侧的条目由 delta/删除语义处理，不在此告警。
 */
export function designDocChangeWarnings(
  previous: DesignDocModel,
  current: DesignDocModel,
): DesignDocIssue[] {
  if (!previous || !current) return [];
  const issues: DesignDocIssue[] = [];

  // ── 指标 ──────────────────────────────────────────────────────
  const previousIndicators = indexByCode(previous.indicators ?? []);
  for (const indicator of current.indicators ?? []) {
    const code = text(indicator.code);
    const before = previousIndicators.get(code.toLowerCase());
    if (!before) continue;
    const changed = changedFieldKeys(before, indicator, METRIC_CHANGE_KEYS);
    if (drillKey(previous, text(before.code)) !== drillKey(current, code)) {
      changed.push('metricDrills.sliceableBy');
    }
    if (changed.length > 0) {
      issues.push(warningIssue('indicators', code, changed, '指标'));
    }
  }

  // ── 清洗规则 ──────────────────────────────────────────────────
  const previousCleaning = indexByCode(previous.cleaningRules ?? []);
  const previousCleaningMappings = new Map<string, Record<string, unknown>>();
  for (const mapping of previous.design?.cleaningMappings ?? []) {
    const key = text(mapping.ruleCode).toLowerCase();
    if (key && !previousCleaningMappings.has(key)) {
      previousCleaningMappings.set(key, mapping as unknown as Record<string, unknown>);
    }
  }
  const currentCleaningMappings = new Map<string, Record<string, unknown>>();
  for (const mapping of current.design?.cleaningMappings ?? []) {
    const key = text(mapping.ruleCode).toLowerCase();
    if (key && !currentCleaningMappings.has(key)) {
      currentCleaningMappings.set(key, mapping as unknown as Record<string, unknown>);
    }
  }
  for (const rule of current.cleaningRules ?? []) {
    const code = text(rule.code);
    const key = code.toLowerCase();
    const before = previousCleaning.get(key);
    if (!before) continue;
    const changed = changedFieldKeys(before, rule, CLEANING_CHANGE_KEYS);
    changed.push(...changedMappingKeys(
      previousCleaningMappings.get(key),
      currentCleaningMappings.get(key),
      CLEANING_MAPPING_CHANGE_KEYS,
      'cleaningMapping.',
    ));
    if (changed.length > 0) {
      issues.push(warningIssue('cleaningRules', code, changed, '清洗规则'));
    }
  }

  // ── 质检规则 ──────────────────────────────────────────────────
  const previousQuality = indexByCode(previous.qualityRules ?? []);
  const previousQualityMappings = new Map<string, Record<string, unknown>>();
  for (const mapping of previous.design?.qualityMappings ?? []) {
    const key = text(mapping.ruleCode).toLowerCase();
    if (key && !previousQualityMappings.has(key)) {
      previousQualityMappings.set(key, mapping as unknown as Record<string, unknown>);
    }
  }
  const currentQualityMappings = new Map<string, Record<string, unknown>>();
  for (const mapping of current.design?.qualityMappings ?? []) {
    const key = text(mapping.ruleCode).toLowerCase();
    if (key && !currentQualityMappings.has(key)) {
      currentQualityMappings.set(key, mapping as unknown as Record<string, unknown>);
    }
  }
  for (const rule of current.qualityRules ?? []) {
    const code = text(rule.code);
    const key = code.toLowerCase();
    const before = previousQuality.get(key);
    if (!before) continue;
    const changed = changedFieldKeys(before, rule, QUALITY_CHANGE_KEYS);
    changed.push(...changedMappingKeys(
      previousQualityMappings.get(key),
      currentQualityMappings.get(key),
      QUALITY_MAPPING_CHANGE_KEYS,
      'qualityMapping.',
    ));
    if (changed.length > 0) {
      issues.push(warningIssue('qualityRules', code, changed, '质检规则'));
    }
  }

  return issues;
}
