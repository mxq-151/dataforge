/** 设计文档条目结构门禁（设计模型 → 资产写入前的确定性结构校验）。
 *
 * 定稿前对模型五类条目做结构校验，对齐后端 CleaningEntityValidator /
 * GovernanceEntityValidator 的结构规则；只产出 issues，不再构造
 * 提交 DTO（记录映射消费方已随需求中心前端下线）。
 */
import type { DesignDocItem, DesignDocModel } from './types';

export const DEFAULT_ASSET_SOURCE = 'req-doc@dsh';
export const DEFAULT_CLEANING_VERSION = 'v1';

export type GateIssueCode = 'missing-stable-id' | 'missing-proposed-id' | 'unparseable' | 'unsupported-cleaning-version' | 'invalid-semantics';

export interface GateIssue {
  code: GateIssueCode;
  itemType: 'indicators' | 'cleaningRules' | 'qualityRules';
  itemRef: string;
  message: string;
}

type ProposalRecord = Record<string, unknown>;

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

const textValue = text;

function listOf(value: unknown): string[] {
  const raw = text(value);
  if (!raw || /^[-—–/]+$/.test(raw)) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return [...new Set(parsed.map(text).filter(Boolean))];
    } catch {
      // 非法 JSON 按普通分隔文本处理，后续校验保留原始问题。
    }
  }
  return [...new Set(raw.split(/[\n、,，;；\s]+/).map(item => item.replace(/^[`"']+|[`"']+$/g, '')).filter(Boolean))];
}

function scalarFields(item: DesignDocItem): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item.fields ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    if (key === 'assetId' || key === 'proposedId' || key === 'code' || key === 'name') continue;
    if (key === 'params' && typeof value === 'string' && value.trim().startsWith('{')) {
      try {
        out.params = JSON.parse(value);
        continue;
      } catch {
        // 保留原字符串，让门禁给出可修复错误，而不是静默丢弃。
      }
    }
    if ((key === 'sourceAssetId' || key === 'targetAssetId') && typeof value === 'string') {
      out[key] = listOf(value);
      continue;
    }
    out[key] = value;
  }
  return out;
}

function ownId(item: DesignDocItem, prefix: string): string {
  return [item.assetId, item.proposedId]
    .find(value => typeof value === 'string' && new RegExp(`^${prefix}:`, 'i').test(value)) ?? '';
}

/**
 * 资产 ID 末段稳定编码：cleaning:dw/cln_x → cln_x；
 * cleaning:cln_x（无域名路径）→ cln_x；metric:olist_m01_gmv → olist_m01_gmv。
 */
function assetIdTail(id: string): string {
  const tail = id.split('/').filter(Boolean).pop() ?? '';
  return tail.replace(/^[A-Za-z]+:/, '');
}

/** 旧文档首列可能是 M-1；正式资产末段才是后端指标/质检稳定编码。 */
function dtoCode(item: DesignDocItem, prefix: string): string {
  const stablePart = assetIdTail(ownId(item, prefix));
  return stablePart && !/^v\d+(?:\.\d+)*$/i.test(stablePart) ? stablePart : item.code;
}

function baseRecord(item: DesignDocItem): ProposalRecord {
  const fields = scalarFields(item);
  if (fields.params && typeof fields.params === 'object') {
    const { rulesetCode: _rulesetCode, cleaningVersion: _cleaningVersion, ...params } = fields.params as Record<string, unknown>;
    fields.params = params;
  }
  return {
    ...fields,
    docRef: item.docRef ?? item.code,
    ...(item.name ?? item.fields.name ? { name: item.name ?? item.fields.name } : {}),
    ...(item.assetId ? { assetId: item.assetId } : {}),
    ...(item.proposedId ? { proposedId: item.proposedId, status: 'proposed' } : {}),
    ...(item.changeStatus ? { changeStatus: item.changeStatus } : {}),
    ...(item.extra ?? {}),
  };
}

function firstQualifiedIdentifier(value: string): string {
  return value.match(/[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)+/)?.[0] ?? '';
}

function sourceOfIndicator(item: DesignDocItem): { table: string; fields: string[]; assetIds: string[] } {
  const fields = item.fields;
  const rawSource = text(fields.sourceTable ?? fields.source);
  const table = text(fields.sourceTable) || firstQualifiedIdentifier(rawSource)
    || rawSource.split(/[\s（(、,，;；]/)[0] || '';
  const assetIds = listOf(fields.sourceAssetId)
    .filter(id => /^(?:table|field|sourceentity|sourcefield):/i.test(id));
  return {
    table,
    fields: listOf(fields.sourceFields ?? fields.sourceField),
    assetIds,
  };
}

function indicatorRecord(item: DesignDocItem): ProposalRecord {
  const record = baseRecord(item);
  const source = sourceOfIndicator(item);
  const fields = item.fields ?? {};
  const caliber = text(fields.caliber ?? record.caliber);
  const fn = caliber.match(/\b(SUM|COUNT|AVG|MAX|MIN)\s*\(/i)?.[1]?.toUpperCase();
  const timeBinding: Record<string, unknown> = {
    ...(text(fields.eventTimeField) ? { eventTimeField: text(fields.eventTimeField) } : {}),
    ...(text(fields.timeGrain) ? { grain: text(fields.timeGrain) } : {}),
    ...(text(fields.timeFieldSource) ? { timeFieldSource: text(fields.timeFieldSource) } : {}),
    ...(text(fields.eventTimeRole) ? { eventTimeRole: text(fields.eventTimeRole) } : {}),
    ...(text(fields.timezone) ? { timezone: text(fields.timezone) } : {}),
    ...(text(fields.boundary) ? { boundary: text(fields.boundary) } : {}),
    ...(text(fields.alignment) ? { alignment: text(fields.alignment) } : {}),
  };
  return {
    ...record,
    code: dtoCode(item, 'metric'),
    ...(fields.caliber ? { caliber: fields.caliber } : {}),
    ...(text(fields.metricGrain) ? { grain: text(fields.metricGrain) } : {}),
    ...(text(fields.definition) || text(fields.meaning) ? { definition: text(fields.definition) || text(fields.meaning) } : {}),
    computation: {
      kind: fn ? 'agg' : 'expr',
      ...(fn ? { fn } : {}),
      ...(caliber ? { formula: caliber } : {}),
      ...(fields.filter ? { nullHandling: fields.filter } : {}),
      ...(source.fields.length ? { operands: source.fields } : {}),
    },
    source,
    ...(Object.keys(timeBinding).length ? { timeBinding } : {}),
    ...(fields.drill || fields.dimensions
      ? { dimensions: listOf(fields.drill ?? fields.dimensions) }
      : {}),
    sourceOfTruth: DEFAULT_ASSET_SOURCE,
  };
}

function splitTarget(
  rawTable: string,
  rawTarget: string,
  rawFields: string,
  knownTables: string[],
): { table: string; fields: string[] } {
  let table = text(rawTable).replace(/^[`"']+|[`"']+$/g, '');
  const fields = listOf(rawFields).map(field => field.replace(/^.*\./, ''));
  const target = text(rawTarget);
  if (!table) {
    const known = knownTables.filter(candidate => target.includes(candidate)).sort((left, right) => right.length - left.length)[0];
    if (known) {
      table = known;
      if (fields.length === 0) {
        fields.push(...listOf(target.slice(target.indexOf(known) + known.length).replace(/^\./, '')).map(field => field.replace(/^.*\./, '')));
      }
    } else {
      const qualified = firstQualifiedIdentifier(target);
      if (qualified) {
        const parts = qualified.split('.');
        if (parts.length >= 3) table = parts.slice(0, 2).join('.');
        else table = parts[0];
        if (fields.length === 0) fields.push(...parts.slice(table.split('.').length));
      } else {
        table = target.split(/[\s、,，;；]/)[0] ?? '';
      }
    }
  }
  if (table.includes('.') && fields.length === 0 && target.startsWith(`${table}.`)) {
    fields.push(...listOf(target.slice(table.length + 1)).map(field => field.replace(/^.*\./, '')));
  }
  return { table, fields: [...new Set(fields.filter(Boolean))] };
}

function cleaningRecord(item: DesignDocItem, knownTables: string[]): ProposalRecord {
  const record = baseRecord(item);
  const fields = item.fields;
  const sourceTable = text(fields.sourceTable ?? fields.source);
  const sourceFields = listOf(fields.sourceFields ?? fields.sourceField);
  const target = splitTarget(
    text(fields.targetTable),
    text(fields.target),
    text(fields.targetFields ?? fields.sourceFields),
    knownTables,
  );
  const resolvedSourceTable = sourceTable || target.table;
  const targetAssetIds = listOf(fields.targetAssetId)
    .filter(id => /^(?:table|field|sourceentity|sourcefield):/i.test(id));
  const rawParams = record.params && typeof record.params === 'object'
    ? { ...record.params as Record<string, unknown> }
    : {};
  const rulesetCode = text(fields.rulesetCode ?? rawParams.rulesetCode) || defaultRulesetCode(resolvedSourceTable || target.table || 'TABLE');
  const cleaningVersion = text(fields.cleaningVersion ?? fields.version ?? rawParams.cleaningVersion) || DEFAULT_CLEANING_VERSION;
  for (const key of ['rulesetCode', 'cleaningVersion']) delete rawParams[key];
  return {
    ...record,
    // 与指标/质检对齐：后端稳定编码取 cleaning: 资产 ID 末段（cln_*），
    // 文档首列的 C01 只是人读编号，不能当 ruleCode（否则 R-CL2 必然失败）。
    ruleCode: dtoCode(item, 'cleaning'),
    sourceTable: resolvedSourceTable,
    target: {
      table: target.table || resolvedSourceTable,
      fields: target.fields.length ? target.fields : sourceFields,
      ...(fields.targetLevel ? { level: fields.targetLevel } : {}),
      ...(targetAssetIds.length ? { assetIds: targetAssetIds } : {}),
    },
    scope: text(fields.scope) || (target.fields.length ? 'field' : 'row'),
    params: {
      ...rawParams,
      ...(fields.expression ? { expression: fields.expression } : {}),
      ...(fields.exception ? { exceptionHandling: fields.exception } : {}),
      ...(fields.priority ? { priority: fields.priority } : {}),
      ...(fields.version ? { effectiveVersion: fields.version } : {}),
      rulesetCode,
      cleaningVersion,
    },
    rulesetCode,
    cleaningVersion,
    ...(fields.idempotency ? { idempotency: fields.idempotency } : {}),
    ...(fields.materialization ? { materialization: fields.materialization } : {}),
  };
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

function qualityRecord(item: DesignDocItem): ProposalRecord {
  const record = baseRecord(item);
  const fields = item.fields;
  const target = text(fields.target ?? record.target);
  const targetAssetId = listOf(fields.targetAssetId)
    .find(id => /^(?:table|field|metric|bentity|bdomain|sourceentity|sourcefield):/i.test(id));
  const rawTargetKind = text(fields.targetKind);
  const targetKind = ({
    '字段': 'SourceField', '列': 'SourceField', field: 'SourceField', sourcefield: 'SourceField',
    '表': 'SourceEntity', table: 'SourceEntity', sourceentity: 'SourceEntity',
    '指标': 'Metric', metric: 'Metric',
  } as Record<string, string>)[rawTargetKind.toLowerCase()]
    || rawTargetKind
    || (/^metric:/i.test(target) ? 'Metric' : /\.[A-Za-z_][\w]*$/i.test(target) ? 'SourceField' : 'SourceEntity');
  return {
    ...record,
    code: dtoCode(item, 'quality'),
    ruleType: text(fields.type ?? fields.ruleType ?? record.ruleType),
    targets: Array.isArray(record.targets) ? record.targets : [{
      kind: targetKind,
      ...(targetAssetId ? { assetId: targetAssetId } : { ref: target }),
    }],
    severity: normalizeQualitySeverity(text(fields.severity ?? record.severity)),
    ...(fields.expression ? { expression: fields.expression } : {}),
    ...(fields.threshold ? { threshold: fields.threshold } : {}),
    ...(fields.handling ?? fields.remediation
      ? { remediation: fields.handling ?? fields.remediation }
      : {}),
    ...(fields.trigger ? { trigger: normalizeQualityTrigger(fields.trigger) || fields.trigger } : {}),
    sourceOfTruth: DEFAULT_ASSET_SOURCE,
  };
}

function stableHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 同表未提供 rulesetCode 时使用的稳定编码；不会随规则顺序或随机数变化。 */
export function defaultRulesetCode(sourceTable: string): string {
  const slug = sourceTable
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 48);
  return `RS_${slug || 'TABLE'}_${stableHash(sourceTable)}`;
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
  UPSTREAM_DOWNSTREAM_RECON: 'UPSTREAM_DOWNSTREAM_RECON', METRIC_CONSISTENCY: 'METRIC_CONSISTENCY'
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

/** 只取条目自身绑定；source.assetIds/target.assetIds 是上游或目标资源，不能充当本条 ID。 */
const explicitAssetId = (item: ProposalRecord, prefix: string): string => {
  const prefixes = prefix === 'cleaning' ? ['cleaning', 'ruleset'] : [prefix];
  const isStableId = (value: string): boolean => prefixes.some(type => value.toLowerCase().startsWith(`${type}:`));
  return [textValue(item.assetId), textValue(item.proposedId)].find(isStableId) ?? '';
};

/** 显式 proposedId / proposed 状态登记为提案；正式 assetId 保持 resolved 引用。 */
const bindingPatch = (item: ProposalRecord, assetId: string): ProposalRecord => {
  const status = textValue(item.status).toLowerCase();
  if (textValue(item.proposedId) || ['proposed', 'pending', 'approval-pending', '待审批', '拟新增'].includes(status)) {
    return { proposedId: assetId, status: 'proposed' };
  }
  return { assetId };
};

const REQUIRED_CLEANING_PARAMS: Record<string, string[]> = {
  'normalize-type': ['fromType', 'toType', 'unparsablePolicy'],
  'map-code': ['mapRef', 'unmappedPolicy'],
  'convert-unit': ['fromUnit', 'toUnit'],
  // bounds 只适用于可量化阈值；字段/时间先后比较由 SQL 谓词表达，后端校验为权威。
  'handle-outlier': ['method'],
  'filter-rows': ['predicate', 'keep'],
  'repair-key': ['kind', 'orphanPolicy'],
  'fill-missing': ['strategy'],
  dedupe: ['keys', 'keep'],
  'derive-field': ['assignment'],
  'derive-aggregate': ['aggregationExpr', 'joinKeys', 'fillIfNoMatch'],
  'derive-window': ['windowExpr'],
  custom: ['customActionRef']
};

/** 模型五类条目 → 结构门禁 issues；空主类条目视为 unparseable 阻断。 */
export function designDocRecordGateIssues(model: DesignDocModel): GateIssue[] {
  const issues: GateIssue[] = [];
  const knownTables = [
    ...model.indicators.map(item => text(item.fields.sourceTable ?? item.fields.source)),
    ...model.cleaningRules.map(item => text(item.fields.sourceTable ?? item.fields.targetTable)),
  ].filter(Boolean);
  const metricRecords = model.indicators.map(indicatorRecord);
  const cleaningRecords = model.cleaningRules.map(item => cleaningRecord(item, knownTables));
  const qualityRecords = model.qualityRules.map(qualityRecord);

  for (const item of metricRecords) {
    const code = text(item.code) || text(item.docRef);
    if (!explicitAssetId(item, 'metric')) {
      issues.push({
        code: 'missing-stable-id', itemType: 'indicators', itemRef: code,
        message: `指标 ${code} 缺少资产/提议 ID；请在 1.4 指标定义填写 metric: 开头的正式 assetId 或拟新增 proposedId`,
      });
    }
  }

  for (const rule of qualityRecords) {
    const code = text(rule.code) || text(rule.docRef);
    if (!explicitAssetId(rule, 'quality')) {
      issues.push({
        code: 'missing-stable-id', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 缺少资产/提议 ID；请在 1.6 质检规则填写 quality: 开头的正式 assetId 或拟新增 proposedId`,
      });
    }
    const rawRemediation = rule.remediation && typeof rule.remediation === 'object'
      ? rule.remediation as Record<string, unknown>
      : { action: text(rule.remediation) };
    const action = REMEDIATION_ACTIONS[text(rawRemediation.action).toLowerCase()]
      ?? REMEDIATION_ACTIONS[text(rule.remediation).toLowerCase()];
    if (!action) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的处理方式无法映射到 remediation.action（reject/quarantine/default-fill/standardize/mark-and-keep 等）`,
      });
    }
    const normalizedType = QUALITY_TYPES[text(rule.ruleType).toUpperCase()];
    if (!normalizedType) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的 ruleType=${text(rule.ruleType) || '空'} 不在后端封闭词表，请改为 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE 等合法类型`,
      });
    }
    const rawTrigger = text(rawRemediation.trigger || rule.trigger);
    if (rawTrigger && !normalizeQualityTrigger(rawTrigger)) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的 remediation.trigger 非法：${rawTrigger}（合法：on-load / periodic；daily、monthly、每日 等周期词会归一为 periodic）`,
      });
    }
  }

  for (const rule of cleaningRecords) {
    const code = text(rule.ruleCode) || text(rule.docRef);
    const proposedId = explicitAssetId(rule, 'cleaning');
    if (/\/v\d+(?:\.\d+)*$/i.test(proposedId)) {
      issues.push({
        code: 'unsupported-cleaning-version', itemType: 'cleaningRules', itemRef: code,
        message: `清洗条目 ${code} 的 ID 指向 CleaningVersion（以版本号结尾），不能作为单条 CleaningRule 直接物化；请在 1.5 数据清洗填写具体 cleaning: 规则资产 ID`,
      });
    }
    if (code === text(rule.docRef) && !/^(?:CLN|CLEAN|RULE)[_-]/i.test(code) && !proposedId) {
      issues.push({
        code: 'missing-stable-id', itemType: 'cleaningRules', itemRef: code,
        message: `清洗规则 ${code} 只有文档临时编号；请在“规则编码”列填写稳定 CLN_* 编码并补充具体 cleaning: 资产/提议 ID`,
      });
    }
    if (!proposedId) {
      issues.push({
        code: 'missing-stable-id', itemType: 'cleaningRules', itemRef: code,
        message: `清洗规则 ${code} 缺少资产/提议 ID；请在 1.5 数据清洗填写 cleaning: 开头的正式 assetId 或拟新增 proposedId`,
      });
    }
    const normalizedAction = normalizeCleaningAction(text(rule.action));
    if (!CLEANING_ACTIONS.has(normalizedAction)) {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗规则 ${code} 的 action=${text(rule.action)} 无法映射到后端词表` });
    }
    const targetNode = rule.target && typeof rule.target === 'object' ? rule.target as Record<string, unknown> : {};
    const targetFields = Array.isArray(targetNode.fields) ? targetNode.fields.map(text).filter(Boolean) : [];
    const rawScope = text(rule.scope).toLowerCase();
    const explicitLevel = text(targetNode.level || rawScope).toLowerCase();
    const targetLevel = ['field', 'row', 'table'].includes(explicitLevel)
      ? explicitLevel
      : rawScope === 'row' || rawScope === 'field'
        ? rawScope
        : normalizedAction === 'dedupe'
          ? 'table'
          : targetFields.length > 0 || FIELD_ACTIONS.has(normalizedAction)
            ? 'field'
            : 'row';
    if (normalizedAction === 'dedupe' && targetLevel === 'field') {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `dedupe 规则 ${code} 的目标层级必须为 row/table，不能绑定为 field` });
    }
    if (normalizedAction === 'filter-rows' && targetLevel === 'field') {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `filter-rows 规则 ${code} 的目标层级必须为 row，不能绑定为 field` });
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(code)) {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗 ruleCode=${code} 必须匹配 [a-z0-9][a-z0-9_-]{0,63}，且与 cleaning: 资产 ID 末段一致` });
    } else if (proposedId && assetIdTail(proposedId) !== code) {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗 ruleCode=${code} 与资产 ID 末段 ${assetIdTail(proposedId)} 不一致（R-CL2）` });
    }
    const normalizedParams = rule.params && typeof rule.params === 'object' ? rule.params as Record<string, unknown> : {};
    const missingParams = (REQUIRED_CLEANING_PARAMS[normalizedAction] ?? []).filter(key => normalizedParams[key] === undefined || normalizedParams[key] === null || normalizedParams[key] === '');
    if (missingParams.length > 0) {
      issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗规则 ${code} 缺少必填参数 ${missingParams.join(', ')}；请在 1.5 数据清洗 params JSON 中补全后再上线` });
    }
  }

  if (metricRecords.length + cleaningRecords.length + qualityRecords.length === 0) {
    issues.push({
      code: 'unparseable', itemType: 'indicators', itemRef: '',
      message: '设计文档模型中没有任何指标/清洗/质检条目；已停止自动保存和上线，避免把空数组误当作明确清空。若确实要清空，请核对后手动处理。',
    });
  }
  return issues;
}
