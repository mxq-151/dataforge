/**
 * 三类治理规则 SQL 的纯选择/构造逻辑。
 *
 * 浏览器「回写本体」与 dsh-agent 必须使用同一套候选 SQL、businessInputs 和
 * mapping 定位规则；本模块不访问网络、不依赖 Node API，也不判断 READY
 * （READY 与诊断的唯一权威是后端 /ontology/v2/sql/parse）。
 */
import type { DesignDocItem, DesignDocModel } from './types';

export type SqlRuleCollection = 'indicators' | 'cleaningRules' | 'qualityRules';

export const SQL_RULE_COLLECTIONS: readonly SqlRuleCollection[] = [
  'indicators', 'cleaningRules', 'qualityRules',
] as const;

export const SQL_RULE_ENTITY_TYPE: Record<SqlRuleCollection, string> = {
  indicators: 'Metric',
  cleaningRules: 'CleaningRule',
  qualityRules: 'QualityRule',
};

export const SQL_RULE_ANCHOR: Record<SqlRuleCollection, string> = {
  indicators: 'metric',
  cleaningRules: 'cleaning',
  qualityRules: 'quality',
};

export function ruleText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

export function parseRuleObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string' || !value.trim().startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function firstText(fields: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const value = ruleText(fields[key]);
    if (value) return value;
  }
  return '';
}

export interface RuleSource {
  sql: string;
  businessInputs: Record<string, unknown>;
  dialect?: string;
  defaultDatabase?: string;
  storageEngine?: string;
  /** 用于错误提示：SQL 来自规则本身还是 design mapping。 */
  source: string;
  /** mapping 级校验时，绑定该映射的展示表达式。 */
  implementationSql?: string;
}

const RULE_INPUT_KEYS: Record<SqlRuleCollection, readonly string[]> = {
  indicators: [
    'name', 'additivity', 'unit', 'direction', 'indicatorKind', 'refresh',
    'caliberVersion', 'caliberEffectiveFrom', 'caliberEffectiveTo', 'recomputePath',
    'sourceTable', 'usesCleaning', 'sliceableBy',
  ],
  cleaningRules: [
    'name', 'action', 'targetLevel', 'phase', 'rulesetCode', 'cleaningVersion',
    'sourceTable', 'executionOrder', 'idempotency', 'status', 'referenceSets',
    'mapRef', 'unmappedPolicy', 'method',
  ],
  qualityRules: [
    'name', 'type', 'ruleType', 'baselineDays', 'periodDays', 'metricRef',
    'warnThreshold', 'errorThreshold', 'expectedValue', 'aggMode',
  ],
};

function sanitizeRemediation(value: unknown): Record<string, unknown> | undefined {
  const raw = parseRuleObject(value);
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['action', 'scope', 'trigger']) {
    if (raw[key] !== undefined && raw[key] !== '') out[key] = raw[key];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * comparison 的表/字段/聚合方式是 SQL 已表达的实现结构，调用方只能确认
 * main/reference 业务角色；其余侧信息由后端从 SQL 骨架补齐并核对。
 */
function sanitizeComparison(value: unknown): Record<string, unknown> | undefined {
  const raw = parseRuleObject(value);
  if (!raw) return undefined;
  const out: Record<string, unknown> = {};
  for (const side of ['left', 'right']) {
    const row = parseRuleObject(raw[side]);
    const role = row?.role;
    if (role !== undefined && role !== '') out[side] = { role };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 只发送治理元数据与外部引用。predicate/params/checkSql/computation/timeBinding/
 * joinPath/keys/keep/bounds/targetFields 等实现内容必须由本轮 SQL 推导，
 * 防止模型 JSON 或 businessInputs 覆盖 SQL 实际表达的检查/计算语义。
 */
export function ruleBusinessInputs(
  collection: SqlRuleCollection,
  item: DesignDocItem,
): Record<string, unknown> {
  const fields = item.fields ?? {};
  const structured = parseRuleObject(fields.businessInputs) ?? parseRuleObject(fields.parserInputs) ?? {};
  const input: Record<string, unknown> = {};
  for (const key of RULE_INPUT_KEYS[collection]) {
    const value = structured[key] !== undefined ? structured[key] : fields[key];
    if (value !== undefined && value !== '' && value !== null) input[key] = value;
  }
  if (collection === 'cleaningRules') {
    if (!input.rulesetCode) input.rulesetCode = fields.rulesetCode || fields.ruleset || `rs_${item.code.toLowerCase()}`;
    if (!input.cleaningVersion) input.cleaningVersion = fields.cleaningVersion || fields.version || 'v1';
  } else if (collection === 'qualityRules') {
    const comparison = sanitizeComparison(structured.comparison ?? fields.comparison);
    if (comparison) input.comparison = comparison;
    const remediation = sanitizeRemediation(structured.remediation ?? fields.remediation);
    if (remediation) {
      input.remediation = remediation;
    } else if (fields.handling || fields.severity || fields.trigger) {
      input.remediation = {
        action: fields.handling || 'mark-and-keep',
        scope: fields.targetKind === '表' || fields.targetLevel === 'row' ? 'row' : 'field',
        trigger: /periodic|monthly|daily|每周|每月|每日|周期/i.test(`${fields.trigger ?? ''} ${fields.updateFrequency ?? ''}`) ? 'periodic' : 'on-load',
      };
    }
  }
  return input;
}

export function withRuleBusinessInputs(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  sql: string,
  source: string,
): RuleSource {
  return {
    sql,
    businessInputs: { [item.code]: ruleBusinessInputs(collection, item) },
    source,
  };
}

/**
 * 设计模型没有独立 SQL 列，历史数据常把表达式写成中文业务口径。
 * 只有带显式 @anchor 的 SQL 才是可校验实现；普通文本不能被伪装成 SQL。
 */
export function ruleSqlForItem(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  model?: DesignDocModel,
): RuleSource | null {
  const fields = item.fields ?? {};
  const explicit = firstText(fields, [
    'validationSql', 'parseSql', 'sqlText', 'sourceSql', 'checkSql', 'materializationSql',
  ]);
  const expression = firstText(fields, ['expressionSql', 'implementationSql']);
  const mapping = collection === 'cleaningRules'
    ? model?.design?.cleaningMappings?.find(row => row.ruleCode === item.code)
    : collection === 'qualityRules'
      ? model?.design?.qualityMappings?.find(row => row.ruleCode === item.code)
      : undefined;
  const tableMappings = collection === 'indicators'
    ? model?.design?.tableMappings?.filter(row => row.materializes?.includes(item.code)) ?? []
    : [];
  const candidates = [
    { value: explicit, source: 'fields.validationSql' },
    { value: expression, source: 'fields.expressionSql' },
    ...(mapping?.expression ? [{ value: mapping.expression, source: `design.${collection === 'cleaningRules' ? 'cleaningMappings' : 'qualityMappings'}.${mapping.code}.expression` }] : []),
    ...tableMappings.map(row => ({ value: row.expression ?? '', source: `design.tableMappings.${row.code}.expression` })),
  ];
  for (const candidate of candidates) {
    if (candidate.value && hasMatchingAnchor(candidate.value, collection, item.code)) {
      return withRuleBusinessInputs(collection, item, candidate.value, candidate.source);
    }
  }
  // 没有锚定 SQL 时，返回第一个显式 SQL 候选，让门禁给出“缺少锚点”，
  // 而不是静默把业务口径当 SQL 跳过。
  const fallback = candidates.find(candidate => candidate.value);
  if (fallback) return withRuleBusinessInputs(collection, item, fallback.value, fallback.source);
  return null;
}

/** 规则在 design 物理映射中的实现 SQL/挂载关系（用于规则级回执绑定）。 */
export function ruleImplementationSql(
  model: DesignDocModel | undefined,
  collection: SqlRuleCollection,
  code: string,
): string {
  if (!model) return '';
  if (collection === 'indicators') {
    return (model.design?.tableMappings ?? [])
      .filter(row => row.materializes?.includes(code))
      .map(row => `${row.code}\u0000${row.expression ?? ''}`)
      .join('\n');
  }
  const rows = collection === 'cleaningRules'
    ? model.design?.cleaningMappings ?? []
    : model.design?.qualityMappings ?? [];
  return rows
    .filter(row => row.ruleCode === code)
    .map(row => `${row.code}\u0000${row.expression ?? ''}`)
    .join('\n');
}

export interface RuleMappingRef {
  key: string;
  /** 每个规则在同一 mapping 下有独立回执；多指标表不再互相覆盖。 */
  receiptKey: string;
  code: string;
  layer?: string;
  table?: string;
  expression: string;
  validationSql: string;
  extra?: Record<string, unknown>;
}

/** 返回某规则在 design 中的全部物理映射（含 tableMappings 的多指标物化）。 */
export function ruleMappingRefs(
  model: DesignDocModel | undefined,
  collection: SqlRuleCollection,
  code: string,
): RuleMappingRef[] {
  if (!model) return [];
  if (collection === 'indicators') {
    return (model.design?.tableMappings ?? [])
      .filter(row => row.materializes?.includes(code))
      .map(row => {
        const raw = row as unknown as Record<string, unknown>;
        const extra = raw.extra as Record<string, unknown> | undefined;
        return {
          key: `tableMappings/${row.code}`,
          receiptKey: `tableMappings/${row.code}::${code}`,
          code: row.code,
          layer: row.layer,
          table: row.table,
          expression: row.expression ?? '',
          validationSql: ruleText(raw.validationSql) || ruleText(extra?.validationSql),
          ...(extra ? { extra } : {}),
        };
      });
  }
  const rows = collection === 'cleaningRules'
    ? model.design?.cleaningMappings ?? []
    : model.design?.qualityMappings ?? [];
  const group = collection === 'cleaningRules' ? 'cleaningMappings' : 'qualityMappings';
  return rows
    .filter(row => row.ruleCode === code)
    .map(row => {
      const raw = row as unknown as Record<string, unknown>;
      const extra = raw.extra as Record<string, unknown> | undefined;
      return {
        key: `${group}/${row.code}`,
        receiptKey: `${group}/${row.code}::${code}`,
        code: row.code,
        table: row.targetTable,
        expression: row.expression ?? '',
        validationSql: ruleText(raw.validationSql) || ruleText(extra?.validationSql),
        ...(extra ? { extra } : {}),
      };
    });
}

export function hasMatchingAnchor(sql: string, collection: SqlRuleCollection, code: string): boolean {
  const expected = SQL_RULE_ANCHOR[collection];
  const pattern = /--\s*@(metric|cleaning|rule|quality)\b([^\n\r]*)|\/\*\s*@(metric|cleaning|rule|quality)\b([\s\S]*?)\*\//gi;
  for (const match of sql.matchAll(pattern)) {
    const rawKind = (match[1] ?? match[3] ?? '').toLowerCase();
    const kind = rawKind === 'rule' ? 'cleaning' : rawKind;
    if (kind !== expected) continue;
    let rest = (match[2] ?? match[4] ?? '').trim();
    if (rest.startsWith(':')) rest = rest.slice(1).trim();
    let anchorCode = '';
    if (rest.startsWith('{')) {
      try {
        const json = JSON.parse(rest) as Record<string, unknown>;
        anchorCode = ruleText(json.code);
      } catch {
        return false;
      }
    } else {
      const explicit = rest.match(/\bcode\s*=\s*(?:"((?:\\.|[^"])*)"|'([^']*)'|(\S+))/i);
      if (explicit) {
        anchorCode = ruleText(explicit[1] ?? explicit[2] ?? explicit[3]).replace(/["']$/g, '');
      } else {
        anchorCode = rest.split(/\s+/)[0]?.replace(/^[:：,]+|[:：,]+$/g, '') ?? '';
      }
    }
    if (anchorCode.toLowerCase() === code.toLowerCase()) return true;
  }
  return false;
}

/**
 * 物理映射实际随 proposal 回写的是 expression，因此必须校验 expression 本身。
 * validationSql 只能在没有 expression（纯目标映射/旧模型）时作为替代。
 */
export function mappingImplementationSql(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  ref: RuleMappingRef,
): string {
  if (ref.expression) return ref.expression;
  if (ref.validationSql && hasMatchingAnchor(ref.validationSql, collection, item.code)) return ref.validationSql;
  return '';
}

/** 历史普通 ETL/字段表达式没有规则锚点；它们不属于规则 SQL 校验范围。 */
export function hasRuleSqlAnchor(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  ref: RuleMappingRef,
): boolean {
  return hasMatchingAnchor(ref.expression, collection, item.code)
    || hasMatchingAnchor(ref.validationSql, collection, item.code);
}

/** 供 finalize/validate/proposal 找到当前模型中的全部活跃规则。 */
export function activeRuleEntries(model: DesignDocModel): Array<{
  collection: SqlRuleCollection;
  item: DesignDocItem;
  model: DesignDocModel;
}> {
  return SQL_RULE_COLLECTIONS.flatMap(collection => model[collection]
    .filter(item => item.changeStatus !== 'removed')
    .map(item => ({ collection, item, model })));
}
