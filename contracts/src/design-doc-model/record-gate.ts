/** 设计文档条目结构门禁（设计模型 → 资产写入前的确定性结构校验）。
 *
 * 只按 `code + fields` 做条目结构校验（指标来源/编码、清洗/质检字段约束），
 * 不涉及资产身份绑定（assetId/proposedId/docRef）与本地墓碑（changeStatus）。
 * 产出 issues 列表，供 docs-agent preflight 汇总。
 */
import type { DesignDocItem, DesignDocModel } from './types';

export type GateIssueCode = 'unparseable' | 'invalid-semantics';

export interface GateIssue {
  code: GateIssueCode;
  itemType: 'indicators' | 'cleaningRules' | 'qualityRules';
  itemRef: string;
  message: string;
}

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

function firstQualifiedIdentifier(value: string): string {
  return value.match(/[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)+/)?.[0] ?? '';
}

/** 指标来源表：单来源写 sourceTable（或 source），多来源也可只写结构化 sourceSpec。 */
function indicatorSourceTable(item: DesignDocItem): string {
  const fields = item.fields ?? {};
  const rawSource = text(fields.sourceTable ?? fields.source);
  return text(fields.sourceTable) || firstQualifiedIdentifier(rawSource)
    || rawSource.split(/[\s（(、,，;；]/)[0] || '';
}

/** 质检严重级别归一：P0/P1/P2 封闭词表，兼容 阻断/告警/提示、error/warn 等业务写法。 */
export function normalizeQualitySeverity(value: string): string {
  const raw = text(value);
  const upper = raw.toUpperCase();
  if (/^P[0-2]$/.test(upper)) return upper;
  // 统一按大写匹配，兼容 error/warn 这类小写写法（需求侧常见）。
  if (/阻断|错误|严重|高|CRITICAL|ERROR|FATAL/.test(upper)) return 'P0';
  if (/告警|警告|中|WARN/.test(upper)) return 'P1';
  if (/提示|低|INFO|DEBUG/.test(upper)) return 'P2';
  return raw;
}

// ── 结构校验（对齐后端词表与实体校验器，但不替代服务端 validation）────────

const CLEANING_ACTIONS = new Set([
  'normalize-type', 'normalize-format', 'map-code', 'convert-unit', 'handle-outlier', 'filter-rows',
  'repair-key', 'fill-missing', 'dedupe', 'derive-field', 'derive-aggregate', 'derive-window', 'custom',
  // 旧 req-doc 常用动作名，映射到当前封闭词表。
  'trim', 'filter', 'filter-invalid', 'drop-duplicate', 'deduplicate'
]);
const FIELD_ACTIONS = new Set([
  'normalize-type', 'normalize-format', 'map-code', 'convert-unit', 'repair-key', 'fill-missing',
  'derive-field', 'derive-aggregate', 'derive-window'
]);
const QUALITY_TYPES: Record<string, string> = {
  NOT_NULL: 'NOT_NULL', IS_NOT_NULL: 'NOT_NULL', PRIMARY_KEY_UNIQUE: 'PRIMARY_KEY_UNIQUE',
  UNIQUE: 'PRIMARY_KEY_UNIQUE', VALUE_RANGE: 'VALUE_RANGE', RANGE: 'VALUE_RANGE',
  ROW_COUNT_FLUCTUATION: 'ROW_COUNT_FLUCTUATION', ROW_COUNT_MOM: 'ROW_COUNT_MOM',
  UPSTREAM_DOWNSTREAM_RECON: 'UPSTREAM_DOWNSTREAM_RECON', METRIC_CONSISTENCY: 'METRIC_CONSISTENCY',
  VALUE_DOMAIN_CONFORM: 'VALUE_DOMAIN_CONFORM', UNIQUE_KEY: 'UNIQUE_KEY',
  FOREIGN_KEY: 'FOREIGN_KEY', REGEX_FORMAT: 'REGEX_FORMAT'
};
const REMEDIATION_ACTIONS: Record<string, string> = {
  reject: 'reject', 阻断: 'reject', 拒绝: 'reject', 阻断写入: 'reject',
  quarantine: 'quarantine', 隔离: 'quarantine',
  'default fill': 'default-fill', 'default-fill': 'default-fill', 填充: 'default-fill',
  standardize: 'standardize', 标准化: 'standardize', 'mark-and-keep': 'mark-and-keep', 保留: 'mark-and-keep',
  告警: 'mark-and-keep', 警告: 'mark-and-keep', warn: 'mark-and-keep', alert: 'mark-and-keep',
  'purge-stale': 'purge-stale', 'rebuild-partition': 'rebuild-partition'
};

/**
 * 触发方式封闭词表只有 on-load / periodic。
 * 需求侧常写业务周期（daily/monthly/每日…），归一为 periodic 而不是判非法。
 */
const TRIGGER_ALIASES: Record<string, string> = {
  'on-load': 'on-load', onload: 'on-load', 加载时: 'on-load', 入库时: 'on-load', 写入时: 'on-load', 同步时: 'on-load',
  periodic: 'periodic', 周期: 'periodic', 周期性: 'periodic', 定时: 'periodic', 调度: 'periodic',
  daily: 'periodic', weekly: 'periodic', monthly: 'periodic', quarterly: 'periodic', yearly: 'periodic',
  每日: 'periodic', 每天: 'periodic', 每周: 'periodic', 每月: 'periodic', 每小时: 'periodic'
};

/** 触发方式归一；无法识别返回空串（交给门禁报错）。 */
export function normalizeQualityTrigger(value: unknown): string {
  const raw = text(value).toLowerCase();
  return raw ? TRIGGER_ALIASES[raw] ?? '' : '';
}

/** 质检规则类型归一；无法识别返回空串（交给门禁报错）。 */
export function normalizeQualityRuleType(value: unknown): string {
  const raw = text(value).toUpperCase().replace(/\s+/g, '_');
  return QUALITY_TYPES[raw] ?? '';
}

/** 质检处置动作归一；无法识别返回空串（交给门禁报错）。 */
export function normalizeQualityHandling(value: unknown): string {
  const raw = text(value).toLowerCase();
  return REMEDIATION_ACTIONS[raw] ?? '';
}

/** 清洗动作归一；无法识别返回空串（交给门禁报错）。 */
export function normalizeCleaningAction(raw: unknown): string {
  const value = text(raw).trim().toLowerCase();
  if (value === 'trim') return 'normalize-format';
  if (value === 'filter' || value === 'filter-invalid') return 'filter-rows';
  if (value === 'deduplicate' || value === 'drop-duplicate') return 'dedupe';
  return value;
}

const TARGET_LEVELS = new Set(['field', 'row', 'table']);

/** 清洗规则目标层级：优先显式 targetLevel/scope，其次按动作与目标字段推导。 */
function cleaningTargetLevel(fields: Record<string, string>, normalizedAction: string): string {
  const explicit = text(fields.targetLevel ?? fields.scope).toLowerCase();
  if (TARGET_LEVELS.has(explicit)) return explicit;
  if (normalizedAction === 'dedupe') return 'table';
  if (normalizedAction === 'filter-rows') return 'row';
  const targetFields = text(fields.targetFields ?? fields.targetField);
  if (targetFields) return 'field';
  if (FIELD_ACTIONS.has(normalizedAction)) return 'field';
  return 'row';
}

const RULE_CODE_PATTERN = /^[a-z][a-z0-9_]*$/;

/** 模型条目 → 结构门禁 issues；空主类条目视为 unparseable 阻断。 */
export function designDocRecordGateIssues(model: DesignDocModel): GateIssue[] {
  const issues: GateIssue[] = [];

  for (const item of model.indicators) {
    const code = text(item.code);
    if (!RULE_CODE_PATTERN.test(code)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'indicators', itemRef: code,
        message: `指标编码 ${code} 必须匹配 ^[a-z][a-z0-9_]*$（小写字母开头，仅小写字母/数字/下划线）`,
      });
    }
    if (!indicatorSourceTable(item) && !text(item.fields?.sourceSpec)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'indicators', itemRef: code,
        message: `指标 ${code} 缺少来源表 fields.sourceTable（必填：单来源 库.表 / 多来源 UNION_ALL(...) / 结构化 sourceSpec）`,
      });
    }
  }

  const qualityMappingByRule = new Map(
    (model.design?.qualityMappings ?? []).map(mapping => [text(mapping.ruleCode), mapping]),
  );
  for (const item of model.qualityRules) {
    const code = text(item.code);
    const fields = item.fields ?? {};
    if (!RULE_CODE_PATTERN.test(code)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则编码 ${code} 必须匹配 ^[a-z][a-z0-9_]*$（小写字母开头，仅小写字母/数字/下划线）`,
      });
    }
    const mapping = qualityMappingByRule.get(code);
    const rawType = text(mapping?.ruleType) || text(fields.type ?? fields.ruleType);
    if (!QUALITY_TYPES[rawType.toUpperCase().replace(/\s+/g, '_')]) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的 ruleType=${rawType || '空'} 不在后端封闭词表（请经 2.8.2 质检物理映射 ruleType 提交 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE 等合法类型）`,
      });
    }
    const rawHandling = text(fields.handling ?? fields.remediation);
    const action = REMEDIATION_ACTIONS[rawHandling.toLowerCase()];
    if (!action) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的处理方式无法映射到 remediation.action（reject/quarantine/default-fill/standardize/mark-and-keep 等）`,
      });
    }
    const rawTrigger = text(fields.trigger);
    if (rawTrigger && !normalizeQualityTrigger(rawTrigger)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的 trigger 非法：${rawTrigger}（合法：on-load / periodic；daily、monthly、每日 等周期词会归一为 periodic）`,
      });
    }
  }

  for (const item of model.cleaningRules) {
    const code = text(item.code);
    const fields = item.fields ?? {};
    const rawAction = text(fields.action ?? fields.phase);
    const normalizedAction = normalizeCleaningAction(rawAction);
    if (normalizedAction && !CLEANING_ACTIONS.has(normalizedAction)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code,
        message: `清洗规则 ${code} 的 action=${rawAction} 无法映射到后端词表`,
      });
    }
    if (normalizedAction) {
      const targetLevel = cleaningTargetLevel(fields, normalizedAction);
      if (normalizedAction === 'dedupe' && targetLevel === 'field') {
        issues.push({
          code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code,
          message: `dedupe 规则 ${code} 的目标层级必须为 row/table，不能绑定为 field`,
        });
      }
      if (normalizedAction === 'filter-rows' && targetLevel === 'field') {
        issues.push({
          code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code,
          message: `filter-rows 规则 ${code} 的目标层级必须为 row，不能绑定为 field`,
        });
      }
    }
    if (!RULE_CODE_PATTERN.test(code)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code,
        message: `清洗 ruleCode=${code} 必须匹配 ^[a-z][a-z0-9_]*$`,
      });
    }
  }

  if (model.indicators.length + model.cleaningRules.length + model.qualityRules.length === 0) {
    issues.push({
      code: 'unparseable', itemType: 'indicators', itemRef: '',
      message: '设计文档模型中没有任何指标/清洗/质检条目；已停止自动保存和上线，避免把空数组误当作明确清空。若确实要清空，请核对后手动处理。',
    });
  }
  return issues;
}
