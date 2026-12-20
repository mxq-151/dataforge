/**
 * 三类治理规则 SQL 的纯选择/构造逻辑。
 *
 * 浏览器「回写本体」与 dsh-agent 必须使用同一套候选 SQL、businessInputs 和
 * mapping 定位规则；本模块不访问网络、不依赖 Node API，也不判断 READY
 * （READY 与诊断的唯一权威是后端 /ontology/v2/sql/parse）。
 */
import type { DesignDocItem, DesignDocModel } from './types';
import {
  DEFAULT_METRIC_TIMEZONE,
  DEFAULT_TIME_ALIGNMENT,
  parseDesignCellList,
  parseMetricTimeBindingFields,
  parseSourceFieldId,
} from './design-spec';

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
    'name', 'additivity', 'unit', 'direction', 'refresh',
    'caliberVersion', 'caliberEffectiveFrom', 'caliberEffectiveTo', 'recomputePath',
    'sourceTable', 'caliber', 'remark', 'drillPaths',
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

/** 将 2.2 可下钻维度（canonical / 库.表.列）转换为后端 sliceableBy 的 canonical SourceField ID。 */
function canonicalSliceableBy(model: DesignDocModel | undefined, item: DesignDocItem): string[] {
  const drill = model?.design?.metricDrills?.find(entry => String(entry.metricCode ?? '').trim().toLowerCase() === item.code.toLowerCase());
  const raw = drill?.sliceableBy?.length ? drill.sliceableBy : parseDesignCellList(item.fields?.sliceableBy);
  const tableIndex = new Map((model?.design?.tableMappings ?? []).map(mapping => [String(mapping.table ?? '').toLowerCase(), mapping]));
  const out: string[] = [];
  for (const token of raw) {
    const value = String(token ?? '').trim().replace(/`/g, '');
    if (!value) continue;
    let canonical = value;
    if (!value.startsWith('table:')) {
      const parts = value.split('.');
      if (parts.length === 3) {
        const [db, table, column] = parts as [string, string, string];
        canonical = `table:hive/${db}/${table}/${column}`;
      } else if (parts.length === 2) {
        const [table, column] = parts as [string, string];
        const mapping = tableIndex.get(table.toLowerCase());
        const engine = String(mapping?.engine ?? 'hive').trim().toLowerCase() || 'hive';
        const db = String(mapping?.database ?? mapping?.layer ?? '').trim().toLowerCase();
        if (!db) continue;
        canonical = `table:${engine}/${db}/${table}/${column}`;
      } else {
        continue;
      }
    }
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** 从指标字段（新协议 timeBinding 字符串或扁平字段）组装 /sql/parse 的 timeBinding 对象。 */
function metricTimeBindingInput(
  item: DesignDocItem,
  model: DesignDocModel | undefined,
): Record<string, unknown> | undefined {
  const fields = item.fields ?? {};
  const parsed = parseMetricTimeBindingFields(fields);
  const binding: Record<string, unknown> = { ...parsed.binding };
  const sourceTable = ruleText(fields.sourceTable);
  if (!binding.eventTimeField && typeof binding.field === 'string' && binding.field) {
    const mapping = (model?.design?.tableMappings ?? []).find(row => String(row.table ?? '').toLowerCase() === sourceTable.toLowerCase());
    const engine = String(mapping?.engine ?? 'hive').trim().toLowerCase() || 'hive';
    const db = String(mapping?.database ?? mapping?.layer ?? '').trim().toLowerCase();
    if (db && sourceTable) binding.eventTimeField = `table:${engine}/${db}/${sourceTable}/${binding.field}`;
  }
  if (binding.grain || binding.eventTimeField || binding.field) {
    if (!binding.timezone) binding.timezone = DEFAULT_METRIC_TIMEZONE;
    if (!binding.alignment) binding.alignment = DEFAULT_TIME_ALIGNMENT;
    if (typeof binding.requiredFilter !== 'boolean') binding.requiredFilter = false;
    if (!binding.timeFieldSource) binding.timeFieldSource = 'explicit';
  }
  if (!binding.field && typeof binding.eventTimeField === 'string') {
    binding.field = parseSourceFieldId(binding.eventTimeField)?.column;
  }
  return Object.keys(binding).length > 0 ? binding : undefined;
}

function parseJsonObjectInput(raw: string): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  const out: Record<string, unknown> = {};
  for (const pair of raw.split(/[;；,，\n]/)) {
    const segment = pair.trim();
    if (!segment) continue;
    const eq = segment.indexOf('=');
    if (eq <= 0) return undefined;
    let value = segment.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out[segment.slice(0, eq).trim()] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseDrillPathsInput(raw: string): unknown[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const JOIN_PATH_SEGMENT = /^[a-zA-Z_][\w$.]*\s+[a-zA-Z_]\w*\s+on\s+.+$/i;

function referencesColumn(expression: string, column: string): boolean {
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}(?:$|[^A-Za-z0-9_])`, 'i').test(expression);
}

function hasNonNullCondition(expression: string, column: string): boolean {
  const escaped = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}\\s+is\\s+not\\s+null`, 'i').test(expression)) return true;
  if (new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}\\s*(?:=|<>|!=|>=|<=|>|<)\\s*[^\\s),]+`, 'i').test(expression)) return true;
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escaped}\\s+between\\s+`, 'i').test(expression);
}

/**
 * 由 2.2 指标字段合成内存校验 SQL（与后端 DesignDocContractParser 同构）：
 * SELECT <逻辑表达式> AS value FROM <来源表> t [LEFT JOIN ...] [WHERE <过滤谓词>]
 * 仅用于 /ontology/v2/sql/parse 校验，不落盘、不进入设计文档。
 */
export function synthesizeMetricValidationSql(
  item: DesignDocItem,
  model?: DesignDocModel,
): { sql: string; businessInputs: Record<string, unknown> } | null {
  const fields = item.fields ?? {};
  const logicalExpression = ruleText(fields.logicalExpression);
  const sourceTable = ruleText(fields.sourceTable);
  if (!logicalExpression || !sourceTable) return null;
  const code = item.code;
  const timeBinding = metricTimeBindingInput(item, model);
  const timeColumn = typeof timeBinding?.field === 'string' && timeBinding.field
    ? timeBinding.field
    : typeof timeBinding?.eventTimeField === 'string'
      ? parseSourceFieldId(timeBinding.eventTimeField)?.column
      : undefined;
  const mapping = (model?.design?.tableMappings ?? []).find(row => String(row.table ?? '').toLowerCase() === sourceTable.toLowerCase());
  const database = String(mapping?.database ?? '').trim();
  const from = database ? `${database}.${sourceTable}` : sourceTable;
  const lines: string[] = [
    `-- @metric: ${code} target=value`,
    `SELECT ${logicalExpression} AS value`,
    `FROM ${from} t`,
  ];
  const joinPath = ruleText(fields.joinPath);
  if (joinPath) {
    for (const rawSegment of joinPath.split(/[;；]/).map(segment => segment.trim()).filter(Boolean)) {
      const normalized = rawSegment.replace(/^(?:left|inner|right|full|cross)?\s*(?:outer\s+)?join\s+/i, '');
      if (JOIN_PATH_SEGMENT.test(normalized)) lines.push(`LEFT JOIN ${normalized}`);
    }
  }
  let where = ruleText(fields.filterPredicate);
  if (timeColumn) {
    const requiredFilter = timeBinding?.requiredFilter === true;
    const referenced = Boolean(where) && referencesColumn(where, timeColumn);
    const nonNull = Boolean(where) && hasNonNullCondition(where, timeColumn);
    if (requiredFilter && !nonNull) {
      const realFilter = `t.${timeColumn} IS NOT NULL`;
      where = where ? `(${where}) AND ${realFilter}` : realFilter;
    } else if (!referenced) {
      // 恒真占位仅满足 eventTimeField 参与 SQL 的校验，不写入 computation.filterSql。
      const placeholder = `t.${timeColumn} IS NOT NULL OR t.${timeColumn} IS NULL`;
      where = where ? `(${where}) AND (${placeholder})` : `(${placeholder})`;
    }
  }
  if (where) lines.push(`WHERE ${where}`);
  const businessInputs: Record<string, unknown> = {};
  const put = (key: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') businessInputs[key] = value;
  };
  put('name', item.name || fields.name);
  put('additivity', fields.additivity);
  put('direction', fields.direction);
  put('unit', fields.unit);
  put('grain', fields.metricGrain);
  put('sourceTable', sourceTable);
  put('definition', fields.definition || fields.meaning);
  put('caliber', fields.caliber);
  put('remark', fields.remark);
  put('refresh', fields.refresh);
  put('caliberVersion', fields.caliberVersion);
  if (fields.rounding && /^\d+$/.test(fields.rounding.trim())) {
    businessInputs.rounding = Number(fields.rounding.trim());
  }
  if (ruleText(fields.filterPredicate)) businessInputs.filterSql = ruleText(fields.filterPredicate);
  if (timeBinding) {
    const { field: _physicalField, ...parseBinding } = timeBinding;
    businessInputs.timeBinding = parseBinding;
  }
  const querySemantics = parseJsonObjectInput(ruleText(fields.querySemantics));
  if (querySemantics) businessInputs.querySemantics = querySemantics;
  const drillPaths = parseDrillPathsInput(ruleText(fields.drillPaths));
  if (drillPaths) businessInputs.drillPaths = drillPaths;
  const sliceableBy = canonicalSliceableBy(model, item);
  if (sliceableBy.length > 0) businessInputs.sliceableBy = sliceableBy;
  return { sql: lines.join('\n'), businessInputs };
}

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
    if (value === undefined || value === '' || value === null) continue;
    // 设计文档模型 fields 值统一为字符串；sliceableBy 是结构化治理输入，
    // 允许以 JSON 字符串保存，发送后端前还原为数组/对象。
    if (key === 'sliceableBy' && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          input[key] = JSON.parse(trimmed) as unknown;
          continue;
        } catch {
          // 非法 JSON 原样发送，由后端 diagnostics 给出可修复错误。
        }
      }
    }
    input[key] = value;
  }
  if (collection === 'indicators') {
    // grain（业务统计粒度）只取 metricGrain，不能复用设计行粒度 fields.grain。
    const metricGrain = ruleText(structured.grain) || ruleText(fields.metricGrain);
    if (metricGrain) input.grain = metricGrain;
    const definition = ruleText(structured.definition) || ruleText(fields.definition) || ruleText(fields.meaning);
    if (definition) input.definition = definition;
    const built = metricTimeBindingInput(item, undefined);
    if (built) {
      const { field: _physicalField, ...parseBinding } = built;
      input.timeBinding = parseBinding;
    }
    if (ruleText(fields.rounding) && /^\d+$/.test(ruleText(fields.rounding))) {
      input.rounding = Number(ruleText(fields.rounding));
    }
    const querySemantics = parseJsonObjectInput(ruleText(fields.querySemantics));
    if (querySemantics) input.querySemantics = querySemantics;
    const drillPaths = parseDrillPathsInput(ruleText(fields.drillPaths));
    if (drillPaths) input.drillPaths = drillPaths;
    const sliceableBy = canonicalSliceableBy(undefined, item);
    if (sliceableBy.length > 0) input.sliceableBy = sliceableBy;
    // aliases 不随 parse 发送（LOCAL 校验返回 unverifiable，由回写阶段处理）；
    // usesCleaning/requiredFilters 由后端 SQL 推导，不设文档覆盖列。
    delete input.aliases;
    delete input.usesCleaning;
    delete input.requiredFilters;
    delete input.indicatorKind;
  } else if (collection === 'cleaningRules') {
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
  model?: DesignDocModel,
): RuleSource {
  const businessInputs = ruleBusinessInputs(collection, item);
  if (collection === 'indicators') {
    const synthesized = synthesizeMetricValidationSql(item, model);
    if (synthesized) Object.assign(businessInputs, synthesized.businessInputs);
    const sliceableBy = canonicalSliceableBy(model, item);
    if (sliceableBy.length > 0) businessInputs.sliceableBy = sliceableBy;
    const timeBinding = metricTimeBindingInput(item, model);
    if (timeBinding) {
      const { field: _physicalField, ...parseBinding } = timeBinding;
      businessInputs.timeBinding = parseBinding;
    }
  }
  return {
    sql,
    businessInputs: { [item.code]: businessInputs },
    source,
  };
}

/** 条目是否需要走 /sql/parse 校验：指标恒需要（由 2.2 逻辑契约合成 SQL）；清洗/质检仅在显式提供 validationSql 时需要。 */
export function itemRequiresSqlValidation(collection: SqlRuleCollection, item: DesignDocItem): boolean {
  if (collection === 'indicators') return true;
  return Boolean(ruleText(item.fields?.validationSql));
}

/**
 * 取得规则的可校验 SQL：
 * - indicators：2.2 逻辑契约（逻辑表达式/过滤谓词/来源表/关联路径/时间绑定）合成内存 SQL（含 @metric 锚点）；
 * - cleaningRules/qualityRules：实现 SQL 已下沉到 ETL/quality SQL 锚点，不再要求文档内 SQL；
 *   仅当条目显式提供 fields.validationSql 时继续走 /sql/parse 校验链路。
 */
export function ruleSqlForItem(
  collection: SqlRuleCollection,
  item: DesignDocItem,
  model?: DesignDocModel,
): RuleSource | null {
  const fields = item.fields ?? {};
  if (collection === 'indicators') {
    const synthesized = synthesizeMetricValidationSql(item, model);
    if (!synthesized) return null;
    return {
      sql: synthesized.sql,
      businessInputs: { [item.code]: synthesized.businessInputs },
      source: 'fields.logicalExpression',
    };
  }
  const explicit = firstText(fields, [
    'validationSql', 'parseSql', 'sqlText', 'sourceSql', 'checkSql',
  ]);
  if (!explicit) return null;
  return withRuleBusinessInputs(collection, item, explicit, 'fields.validationSql', model);
}

/** 规则在 design 物理映射中的实现 SQL/挂载关系（用于规则级回执绑定）。 */
export function ruleImplementationSql(
  _model: DesignDocModel | undefined,
  _collection: SqlRuleCollection,
  _code: string,
): string {
  return '';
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

/** 新协议下设计映射不再承载规则实现 SQL，因此不存在 mapping 级校验回执。 */
export function ruleMappingRefs(
  _model: DesignDocModel | undefined,
  _collection: SqlRuleCollection,
  _code: string,
): RuleMappingRef[] {
  return [];
}

export interface RuleAnchor {
  kind: 'metric' | 'cleaning' | 'quality';
  code: string;
  /** 锚点附加属性（key 统一小写；JSON 锚点中的对象/数组序列化为 JSON 字符串）。 */
  attributes: Record<string, string>;
}

/** 解析 SQL 中的全部规则锚点及其附加属性；@rule 归一为 cleaning。 */
export function parseRuleAnchors(sql: string): RuleAnchor[] {
  const anchors: RuleAnchor[] = [];
  const pattern = /--\s*@(metric|cleaning|rule|quality)\b([^\n\r]*)|\/\*\s*@(metric|cleaning|rule|quality)\b([\s\S]*?)\*\//gi;
  for (const match of sql.matchAll(pattern)) {
    const rawKind = (match[1] ?? match[3] ?? '').toLowerCase();
    const kind = (rawKind === 'rule' ? 'cleaning' : rawKind) as RuleAnchor['kind'];
    if (kind !== 'metric' && kind !== 'cleaning' && kind !== 'quality') continue;
    let rest = (match[2] ?? match[4] ?? '').trim();
    if (rest.startsWith(':')) rest = rest.slice(1).trim();
    let code = '';
    const attributes: Record<string, string> = {};
    if (rest.startsWith('{')) {
      try {
        const json = JSON.parse(rest) as Record<string, unknown>;
        code = ruleText(json.code);
        for (const [key, value] of Object.entries(json)) {
          if (key.toLowerCase() === 'code' || value === undefined || value === null) continue;
          attributes[key.toLowerCase()] = typeof value === 'object' ? JSON.stringify(value) : String(value);
        }
      } catch {
        continue;
      }
    } else {
      const explicit = rest.match(/^code\s*=\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|(\S+))/i);
      let consumed = 0;
      if (explicit) {
        code = ruleText(explicit[1] ?? explicit[2] ?? explicit[3]).replace(/["']$/g, '');
        consumed = explicit[0].length;
      } else {
        const head = rest.match(/^(\S+)/);
        if (!head) continue;
        code = head[1]!.replace(/^[:：,]+|[:：,]+$/g, '');
        consumed = head[0].length;
      }
      const attrPattern = /([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|(\S+))/g;
      for (const attr of rest.slice(consumed).matchAll(attrPattern)) {
        const key = attr[1]!.toLowerCase();
        const value = (attr[2] ?? attr[3] ?? attr[4] ?? '').replace(/\\"/g, '"').replace(/\\'/g, "'");
        attributes[key] = value;
      }
    }
    if (!code) continue;
    anchors.push({ kind, code, attributes });
  }
  return anchors;
}

export function hasMatchingAnchor(sql: string, collection: SqlRuleCollection, code: string): boolean {
  const expected = SQL_RULE_ANCHOR[collection];
  return parseRuleAnchors(sql)
    .some(anchor => anchor.kind === expected && anchor.code.toLowerCase() === code.toLowerCase());
}

/** 取与指定规则 code/类型匹配的第一个锚点。 */
export function findMatchingAnchor(
  sql: string,
  collection: SqlRuleCollection,
  code: string,
): RuleAnchor | undefined {
  const expected = SQL_RULE_ANCHOR[collection];
  return parseRuleAnchors(sql)
    .find(anchor => anchor.kind === expected && anchor.code.toLowerCase() === code.toLowerCase());
}

/**
 * 提取 SQL 的 FROM/JOIN 物理表引用（去除注释与字符串字面量，跳过 CTE 别名）。
 * 仅做表引用一致性校验用，不承担 SQL 语义/血缘推导职责。
 */
export function extractSqlSourceTables(sql: string): string[] {
  let text = String(sql ?? '');
  text = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/'(?:''|\\'|[^'])*'/g, "''")
    .replace(/"(?:""|\\"|[^"])*"/g, '""');
  const cteNames = new Set<string>();
  for (const match of text.matchAll(/\b(?:with|,)\s*([A-Za-z_][\w$]*)\s+as\s*\(/gi)) {
    cteNames.add(match[1]!.toLowerCase());
  }
  const refs = new Set<string>();
  const pattern = /\b(?:from|join)\s+(?:only\s+)?([`A-Za-z_][\w$`]*(?:\.[`A-Za-z_][\w$`]*){0,2})/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1]!.replace(/`/g, '').toLowerCase();
    const table = raw.split('.').pop() ?? '';
    if (!table || cteNames.has(table)) continue;
    refs.add(raw);
  }
  return [...refs];
}

/**
 * 从多规则脚本中切出指定规则的「锚点 + 语句」片段；找不到返回空串。
 * 用于一行 tableMapping 物化多个指标时，只展示当前指标对应的 SQL。
 */
export function extractRuleStatement(
  sql: string,
  collection: SqlRuleCollection,
  code: string,
): string {
  const pattern = /--\s*@(metric|cleaning|rule|quality)\b([^\n\r]*)|\/\*\s*@(metric|cleaning|rule|quality)\b([\s\S]*?)\*\//gi;
  const matches = [...sql.matchAll(pattern)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const anchor = parseRuleAnchors(match[0])[0];
    if (!anchor || anchor.kind !== SQL_RULE_ANCHOR[collection] || anchor.code.toLowerCase() !== code.toLowerCase()) continue;
    const start = match.index ?? 0;
    const end = index + 1 < matches.length ? (matches[index + 1]!.index ?? sql.length) : sql.length;
    return sql.slice(start, end).replace(/[;\s]+$/, '').trim();
  }
  return '';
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
