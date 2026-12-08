/**
 * Markdown 解析结果 → 需求记录可物化条目（Theia 与 DSH 共用）。
 * 这里的校验对齐 CleaningEntityValidator / GovernanceEntityValidator 的结构门禁，
 * 但不替代服务端 validation 与全局发布 precheck。
 */
import type { ProposalRecord, RequirementProposals } from './requirement-proposals';

export interface RequirementMappingIssue {
  code: 'missing-stable-id' | 'missing-proposed-id' | 'unparseable' | 'unsupported-cleaning-version' | 'invalid-semantics';
  itemType: 'indicators' | 'cleaningRules' | 'qualityRules';
  itemRef: string;
  message: string;
}

export interface MappedRequirementItems {
  indicators: ProposalRecord[];
  cleaningRules: ProposalRecord[];
  qualityRules: ProposalRecord[];
  issues: RequirementMappingIssue[];
  warnings: string[];
}

const textValue = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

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

const normalizeCleaningAction = (raw: string): string => {
  const value = raw.trim().toLowerCase();
  if (value === 'trim') return 'normalize-format';
  if (value === 'filter' || value === 'filter-invalid') return 'filter-rows';
  if (value === 'deduplicate' || value === 'drop-duplicate') return 'dedupe';
  return value;
};

/** 从目标表/字段构造后端可消费的 sourceTable/column；完整资产 ID 优先保留。 */
const qualityTargetFields = (rule: ProposalRecord): Record<string, unknown> => {
  const targets = Array.isArray(rule.targets) ? rule.targets : [];
  const target = targets[0] && typeof targets[0] === 'object' ? targets[0] as Record<string, unknown> : {};
  const assetId = textValue(target.assetId);
  const ref = textValue(target.ref);
  const parts = ref.split('.');
  const column = parts.length >= 2 ? parts[parts.length - 1] : '';
  const sourceTable = parts.length >= 2 ? parts.slice(0, -1).join('.') : ref;
  return {
    ...(column ? { column } : {}),
    ...(sourceTable && sourceTable !== column ? { sourceTable } : {}),
    ...(assetId ? { targetAssetId: assetId } : {})
  };
};

const explicitAssetId = (item: ProposalRecord, prefix: string): string => {
  const prefixes = prefix === 'cleaning' ? ['cleaning', 'ruleset'] : [prefix];
  const isStableId = (value: string): boolean => prefixes.some(type => value.toLowerCase().startsWith(`${type}:`));
  // 只取条目自身绑定；source.assetIds/target.assetIds 是上游或目标资源，
  // 绝不能拿来充当本条指标/清洗/质检规则的 ID。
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

/**
 * 新记录校验要求每条资产有稳定 ID。只有文档显式给出的 ID 才可复用；
 * 临时编号 M-1/C-1 不得被拼接成新的稳定 ID。
 */
export function normalizeRequirementRecordItems(proposals: RequirementProposals): MappedRequirementItems {
  const issues: RequirementMappingIssue[] = [];
  const metricRows = proposals.indicators ?? [];
  const qualityRows = proposals.qualityRules ?? [];
  const cleaningRows = proposals.cleaningRules ?? [];

  const indicators = metricRows.map(item => {
    const code = textValue(item.code) || textValue(item.docRef);
    const proposedId = explicitAssetId(item, 'metric');
    if (!proposedId) {
      issues.push({
        code: 'missing-stable-id',
        itemType: 'indicators',
        itemRef: code,
        message: `指标 ${code} 缺少资产/提议 ID；请在第 5 章填写 metric: 开头的正式 assetId 或拟新增 proposedId`
      });
    }
    const { assetId: _assetId, proposedId: _proposedId, status: _status, source, ...rest } = item;
    const sourceNode = source && typeof source === 'object' ? source as Record<string, unknown> : {};
    const sourceAssetIds = Array.isArray(sourceNode.assetIds)
      ? sourceNode.assetIds.map(textValue).filter(id => /^(?:table|field|sourceentity|sourcefield):/i.test(id))
      : [];
    return {
      ...rest,
      ...(source && typeof source === 'object' ? {
        source: {
          ...sourceNode,
          ...(sourceAssetIds.length > 0 ? { assetIds: sourceAssetIds } : {})
        }
      } : {}),
      ...(sourceAssetIds.length > 0 ? { sourceAssetIds } : {}),
      ...(proposedId ? bindingPatch(item, proposedId) : {})
    };
  });

  const qualityRules = qualityRows.map(item => {
    const code = textValue(item.code) || textValue(item.ruleCode) || textValue(item.docRef);
    const proposedId = explicitAssetId(item, 'quality');
    if (!proposedId) {
      issues.push({
        code: 'missing-stable-id',
        itemType: 'qualityRules',
        itemRef: code,
        message: `质检规则 ${code} 缺少资产/提议 ID；请在第 7 章填写 quality: 开头的正式 assetId 或拟新增 proposedId`
      });
    }
    const { assetId: _assetId, proposedId: _proposedId, status: _status, remediation, trigger, ruleType, ...rest } = item;
    const rawRemediation = remediation && typeof remediation === 'object'
      ? remediation as Record<string, unknown>
      : { action: textValue(remediation) };
    const action = REMEDIATION_ACTIONS[textValue(rawRemediation.action).toLowerCase()]
      ?? REMEDIATION_ACTIONS[textValue(remediation).toLowerCase()];
    if (!action) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的处理方式无法映射到 remediation.action（reject/quarantine/default-fill/standardize/mark-and-keep 等）`
      });
    }
    const normalizedType = QUALITY_TYPES[textValue(ruleType).toUpperCase()];
    if (!normalizedType) {
      issues.push({
        code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code,
        message: `质检规则 ${code} 的 ruleType=${textValue(ruleType) || '空'} 不在后端封闭词表，请改为 NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE 等合法类型`
      });
    }
    const normalizedTrigger = textValue(rawRemediation.trigger || trigger).toLowerCase();
    if (normalizedTrigger && !['on-load', 'periodic'].includes(normalizedTrigger)) {
      issues.push({ code: 'invalid-semantics', itemType: 'qualityRules', itemRef: code, message: `质检规则 ${code} 的 remediation.trigger 非法：${normalizedTrigger}` });
    }
    return {
      ...rest,
      ...qualityTargetFields(item),
      ruleType: normalizedType ?? textValue(ruleType),
      remediation: {
        action: action ?? textValue(rawRemediation.action) ?? 'reject',
        scope: textValue(rawRemediation.scope) || 'row',
        trigger: normalizedTrigger || 'on-load'
      },
      ...(proposedId ? bindingPatch(item, proposedId) : {})
    };
  });

  const cleaningRules: ProposalRecord[] = [];
  for (const rule of cleaningRows) {
      const code = textValue(rule.ruleCode) || textValue(rule.docRef);
      const proposedId = explicitAssetId(rule, 'cleaning');
      const idLooksLikeVersion = /\/v\d+(?:\.\d+)*$/i.test(proposedId);
      if (idLooksLikeVersion) {
        issues.push({
          code: 'unsupported-cleaning-version',
          itemType: 'cleaningRules',
          itemRef: code,
          message: `清洗条目 ${code} 的 ID 指向 CleaningVersion（以版本号结尾），不能作为单条 CleaningRule 直接物化；请在第 6 章填写具体 cleaning: 规则资产 ID，或在需求中心使用已展开的规则条目`
        });
      }
      if (code === textValue(rule.docRef) && !/^(?:CLN|CLEAN|RULE)[_-]/i.test(code) && !proposedId) {
        issues.push({
          code: 'missing-stable-id',
          itemType: 'cleaningRules',
          itemRef: code,
          message: `清洗规则 ${code} 只有文档临时编号；请在“规则编码”列填写稳定 CLN_* 编码并补充具体 cleaning: 资产/提议 ID`
        });
      }
      if (!proposedId) {
        issues.push({
          code: 'missing-stable-id',
          itemType: 'cleaningRules',
          itemRef: code,
          message: `清洗规则 ${code} 缺少资产/提议 ID；请在第 6 章填写 cleaning: 开头的正式 assetId 或拟新增 proposedId`
        });
      }
      const { assetId: _assetId, proposedId: _proposedId, status: _status, target, action, phase, idempotency, params, ...rest } = rule;
      const normalizedAction = normalizeCleaningAction(textValue(action));
      if (!CLEANING_ACTIONS.has(normalizedAction)) {
        issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗规则 ${code} 的 action=${textValue(action)} 无法映射到后端词表` });
      }
      const targetNode = target && typeof target === 'object' ? target as Record<string, unknown> : {};
      const targetFields = Array.isArray(targetNode.fields) ? targetNode.fields.map(textValue).filter(Boolean) : [];
      const rawScope = textValue(rest.scope).toLowerCase();
      const explicitLevel = textValue(targetNode.level || rawScope).toLowerCase();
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
      } else if (proposedId && proposedId.split('/').pop() !== code) {
        issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗 ruleCode=${code} 与资产 ID 末段 ${proposedId.split('/').pop()} 不一致（R-CL2）` });
      }
      const normalizedParams = params && typeof params === 'object' ? params as Record<string, unknown> : {};
      const requiredKeys: Record<string, string[]> = {
        'normalize-type': ['fromType', 'toType', 'unparsablePolicy'],
        'map-code': ['mapRef', 'unmappedPolicy'],
        'convert-unit': ['fromUnit', 'toUnit'],
        'handle-outlier': ['method', 'bounds'],
        'filter-rows': ['predicate', 'keep'],
        'repair-key': ['kind', 'orphanPolicy'],
        'fill-missing': ['strategy'],
        dedupe: ['keys', 'keep'],
        'derive-field': ['assignment'],
        'derive-aggregate': ['aggregationExpr', 'joinKeys', 'fillIfNoMatch'],
        'derive-window': ['windowExpr'],
        custom: ['customActionRef']
      };
      const missingParams = (requiredKeys[normalizedAction] ?? []).filter(key => normalizedParams[key] === undefined || normalizedParams[key] === null || normalizedParams[key] === '');
      if (missingParams.length > 0) {
        issues.push({ code: 'invalid-semantics', itemType: 'cleaningRules', itemRef: code, message: `清洗规则 ${code} 缺少必填参数 ${missingParams.join(', ')}；请在第 6 章 params JSON 中补全后再上线` });
      }
      cleaningRules.push({
        ...rest,
        action: normalizedAction,
        phase: normalizedAction === 'fill-missing'
          ? (targetLevel === 'field' ? 'fill-missing-nonkey' : 'fill-missing-key')
          : normalizedAction,
        idempotency: textValue(idempotency) || 'idempotent',
        executionOrder: Number(rest.executionOrder ?? 1),
        target: { ...targetNode, level: targetLevel },
        params: normalizedParams,
        sourceTable: textValue(rule.sourceTable),
        rulesetCode: textValue(rule.rulesetCode),
        cleaningVersion: textValue(rule.cleaningVersion),
        ...(proposedId ? bindingPatch(rule, proposedId) : {})
      });
  }

  return {
    indicators,
    cleaningRules,
    qualityRules,
    issues,
    warnings: []
  };
}