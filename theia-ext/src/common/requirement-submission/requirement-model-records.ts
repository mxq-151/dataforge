/**
 * 结构化需求模型 → 五段式需求记录候选条目。
 *
 * 这里只做字段形状转换，不重新解析 Markdown，也不编造稳定 ID。
 * 已有 normalization/reconciliation 继续负责后端词表、参数和审批绑定。
 */
import type { RequirementModel, RequirementModelItem } from '../requirement-model/types';
import type { ProposalRecord } from './requirement-proposals';
import {
  DEFAULT_CLEANING_VERSION,
  DEFAULT_REQUIREMENT_SOURCE,
  defaultRulesetCode,
} from './requirement-proposals';
import { normalizeRequirementRecordItems, type MappedRequirementItems } from './requirement-record-items';

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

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

function scalarFields(item: RequirementModelItem): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item.fields ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    if (key === 'assetId' || key === 'proposedId' || key === 'code' || key === 'name') continue;
    if (key === 'params' && typeof value === 'string' && value.trim().startsWith('{')) {
      try {
        out.params = JSON.parse(value);
        continue;
      } catch {
        // 保留原字符串，让 normalization 给出可修复错误，而不是静默丢弃。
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

function ownId(item: RequirementModelItem, prefix: string): string {
  return [item.assetId, item.proposedId]
    .find(value => typeof value === 'string' && new RegExp(`^${prefix}:`, 'i').test(value)) ?? '';
}

/** 旧文档首列可能是 M-1；正式资产末段才是后端指标/质检稳定编码。 */
function dtoCode(item: RequirementModelItem, prefix: string): string {
  const id = ownId(item, prefix);
  const stablePart = id.split('/').filter(Boolean).pop();
  return stablePart && !/^v\d+(?:\.\d+)*$/i.test(stablePart) ? stablePart : item.code;
}

function baseRecord(item: RequirementModelItem): ProposalRecord {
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

function sourceOfIndicator(item: RequirementModelItem): { table: string; fields: string[]; assetIds: string[] } {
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

function indicatorRecord(item: RequirementModelItem): ProposalRecord {
  const record = baseRecord(item);
  const source = sourceOfIndicator(item);
  const timeText = text(item.fields.time);
  const qualifiedTime = firstQualifiedIdentifier(timeText).split('.').pop() ?? '';
  const timeField = qualifiedTime || timeText.split(/[\s/／，,；;]/)[0] || '';
  const caliber = text(item.fields.caliber ?? record.caliber);
  const fn = caliber.match(/\b(SUM|COUNT|AVG|MAX|MIN)\s*\(/i)?.[1]?.toUpperCase();
  return {
    ...record,
    code: dtoCode(item, 'metric'),
    ...(item.fields.caliber ? { caliber: item.fields.caliber } : {}),
    computation: {
      kind: fn ? 'agg' : 'expr',
      ...(fn ? { fn } : {}),
      ...(caliber ? { formula: caliber } : {}),
      ...(item.fields.filter ? { nullHandling: item.fields.filter } : {}),
      ...(source.fields.length ? { operands: source.fields } : {}),
    },
    source,
    timeBinding: {
      ...(timeField && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(timeField) ? { eventTimeField: timeField } : {}),
      ...(item.fields.grain ? { grain: item.fields.grain } : {}),
      ...(timeText ? { timeText } : {}),
    },
    ...(item.fields.drill || item.fields.dimensions
      ? { dimensions: listOf(item.fields.drill ?? item.fields.dimensions) }
      : {}),
    sourceOfTruth: DEFAULT_REQUIREMENT_SOURCE,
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

function cleaningRecord(item: RequirementModelItem, knownTables: string[]): ProposalRecord {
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
    ruleCode: item.code,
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

function severityOf(value: string): string {
  const raw = text(value);
  const upper = raw.toUpperCase();
  if (/^P[0-2]$/.test(upper)) return upper;
  if (/阻断|错误|严重|高|CRITICAL|ERROR/.test(raw)) return 'P0';
  if (/告警|警告|中|WARN/.test(raw)) return 'P1';
  if (/提示|低|INFO/.test(raw)) return 'P2';
  return raw;
}

function qualityRecord(item: RequirementModelItem): ProposalRecord {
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
    severity: severityOf(text(fields.severity ?? record.severity)),
    ...(fields.expression ? { expression: fields.expression } : {}),
    ...(fields.threshold ? { threshold: fields.threshold } : {}),
    ...(fields.handling ?? fields.remediation
      ? { remediation: fields.handling ?? fields.remediation }
      : {}),
    ...(fields.trigger ? { trigger: fields.trigger } : {}),
    sourceOfTruth: DEFAULT_REQUIREMENT_SOURCE,
  };
}

export interface ModelRecordCandidates {
  indicators: ProposalRecord[];
  cleaningRules: ProposalRecord[];
  qualityRules: ProposalRecord[];
  acceptanceItems: ProposalRecord[];
  deliveryObjects: ProposalRecord[];
}

export function requirementModelRecordCandidates(model: RequirementModel): ModelRecordCandidates {
  const knownTables = [
    ...model.indicators.map(item => text(item.fields.sourceTable ?? item.fields.source)),
    ...model.cleaningRules.map(item => text(item.fields.sourceTable ?? item.fields.targetTable)),
  ].filter(Boolean);
  return {
    indicators: model.indicators.map(indicatorRecord),
    cleaningRules: model.cleaningRules.map(item => cleaningRecord(item, knownTables)),
    qualityRules: model.qualityRules.map(qualityRecord),
    // 验收/交付对象沿用后端 unknown[] 契约；稳定 code 与扩展字段不丢失。
    acceptanceItems: model.acceptanceItems.map(item => ({ ...baseRecord(item), code: item.code })),
    deliveryObjects: model.deliveryObjects.map(item => ({ ...baseRecord(item), code: item.code })),
  };
}

export interface MappedRequirementModelItems extends MappedRequirementItems {
  acceptanceItems: ProposalRecord[];
  deliveryObjects: ProposalRecord[];
}

export function mapRequirementModelRecords(model: RequirementModel): MappedRequirementModelItems {
  const candidates = requirementModelRecordCandidates(model);
  const normalized = normalizeRequirementRecordItems({
    indicators: candidates.indicators,
    cleaningRules: candidates.cleaningRules,
    qualityRules: candidates.qualityRules,
    acceptanceItems: candidates.acceptanceItems,
    deliveryObjects: candidates.deliveryObjects,
  });
  const totalMainItems = candidates.indicators.length + candidates.cleaningRules.length + candidates.qualityRules.length;
  if (totalMainItems === 0) {
    normalized.issues.push({
      code: 'unparseable',
      itemType: 'indicators',
      itemRef: '',
      message: '需求模型中没有任何指标/清洗/质检条目；已停止自动保存和上线，避免把空数组误当作明确清空。若确实要清空，请在需求中心核对后手动保存。',
    });
  }
  return {
    ...normalized,
    acceptanceItems: candidates.acceptanceItems,
    deliveryObjects: candidates.deliveryObjects,
  };
}
