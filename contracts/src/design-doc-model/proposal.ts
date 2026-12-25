/**
 * 设计文档 → 语义规约资产写入计划（手动「回写语义规约」专用）。
 *
 * 纯函数层不访问网络、不依赖 Node API。agent 不直接调用这里；Theia 在用户明确
 * 点击「回写语义规约」后才执行计划。所有资产 ID 只取模型显式绑定，或按文档路径 +
 * 条目编码稳定生成，绝不使用随机数。
 */
import type { DesignDocItem, DesignDocModel } from './types';
import { normalizeQualitySeverity, normalizeQualityTrigger } from './record-gate';
import {
  mergeMetricDefinition,
  parseMetricSourceSpecField,
  parseValueDomainReferenceTable,
  resolveMetricDerivation,
  resolveQualityAcceptance,
  splitAliasList,
  toCanonicalSourceFieldId,
  valueDomainAssetId,
} from './design-spec';

export const DESIGN_DOC_PROPOSAL_COLLECTIONS = [
  'indicators',
  'cleaningRules',
  'qualityRules',
  'acceptanceItems',
  'deliveryObjects',
] as const;

export type DesignDocProposalCollection = typeof DESIGN_DOC_PROPOSAL_COLLECTIONS[number];

export const DESIGN_DOC_PROPOSAL_EXTRA_COLLECTIONS = ['valueDomains', 'fieldRelations'] as const;

export type DesignDocProposalEntityType =
  | 'Metric' | 'CleaningRule' | 'QualityRule' | 'AcceptanceItem' | 'DeliveryObject'
  | 'ValueDomain' | 'SourceField';

export interface ProposalAssetContent {
  payload: Record<string, unknown>;
  relations: Record<string, unknown>;
}

/** 后端 /sql/parse 返回的 READY 候选；proposal 只信任本次实时解析结果。 */
export interface ProposalRuleValidation {
  entityType: 'Metric' | 'CleaningRule' | 'QualityRule' | string;
  code: string | null;
  status: string;
  assetId?: string | null;
  payload?: Record<string, unknown> | null;
  relations?: Record<string, unknown> | null;
  evidence?: Record<string, unknown> | null;
  parserVersion?: string;
  publishVersion?: number | null;
  /** 本次 parse 实际发送的调用方治理输入（非后端返回），用于安全回填 sourceTable/version 等。 */
  validatedInputs?: Record<string, unknown>;
}

export interface ProposalAsset {
  collection: DesignDocProposalCollection | typeof DESIGN_DOC_PROPOSAL_EXTRA_COLLECTIONS[number];
  entityType: DesignDocProposalEntityType;
  assetId: string;
  code: string;
  removed: boolean;
  content: ProposalAssetContent;
  /**
   * 仅合并既有资产的 relations 补丁（如 SourceField.usesValueDomain/parentField）：
   * 回写服务必须读取当前头 payload 后合并 relations，不得覆盖既有 payload 与其他关系。
   */
  relationPatch?: Record<string, unknown>;
  /**
   * 仅合并既有资产的 payload 补丁（如 SourceField.aliases）：
   * 回写服务必须读取当前头 payload 后合并指定键，不得覆盖既有 payload 其他字段。
   */
  payloadPatch?: Record<string, unknown>;
}

export interface DesignDocProposalPlan {
  batchId: string;
  assets: ProposalAsset[];
  /** 需要在写入后核对删除影响的批次；removed 条目包含在内。 */
  removed: ProposalAsset[];
}

const ENTITY_TYPES = {
  indicators: 'Metric',
  cleaningRules: 'CleaningRule',
  qualityRules: 'QualityRule',
  acceptanceItems: 'AcceptanceItem',
  deliveryObjects: 'DeliveryObject',
} as const;

const ID_PREFIX = {
  indicators: 'metric',
  cleaningRules: 'cleaning',
  qualityRules: 'quality',
  acceptanceItems: 'acceptance',
  deliveryObjects: 'out',
} as const;

function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

function list(value: unknown): string[] {
  const raw = text(value);
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return [...new Set(parsed.map(text).filter(Boolean))];
    } catch {
      // 按普通分隔文本处理，保留原始值供结构门禁报告。
    }
  }
  return [...new Set(raw.split(/[\n、,，;；]+/).map(item => item.replace(/^[`"']+|[`"']+$/g, '')).filter(Boolean))];
}

function stableHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** 批次 ID = 项目名称 + "_" + 设计文档文件名（含 .md）。 */
export function designDocBatchId(projectName: string, docFileName: string): string {
  const project = text(projectName);
  const file = text(docFileName).split(/[\\/]/).pop() ?? '';
  if (!project) throw new Error('缺少当前项目名称，无法生成 batchId');
  if (!file) throw new Error('缺少设计文档文件名，无法生成 batchId');
  const batchId = `${project}_${file}`;
  if (batchId.length > 512) throw new Error('batchId 超过后端 512 字符上限，请缩短项目名称或文件名');
  return batchId;
}

/** 取条目自身的稳定资产 ID；来源/目标字段里的 ID 不能冒充本条身份。 */
export function explicitProposalAssetId(item: DesignDocItem): string {
  return text(item.assetId) || text(item.proposedId);
}

/** 文档路径 + 条目编码生成稳定身份；同一文档重复提交不会产生新资产。 */
export function generatedProposalAssetId(
  collection: DesignDocProposalCollection,
  docPath: string,
  item: DesignDocItem,
): string {
  const docToken = stableHash(docPath.replace(/\\/g, '/'));
  const code = text(item.code) || 'ITEM';
  return `${ID_PREFIX[collection]}:${docToken}/${code}`;
}

export function resolveProposalAssetId(
  collection: DesignDocProposalCollection,
  docPath: string,
  item: DesignDocItem,
): string {
  return explicitProposalAssetId(item) || generatedProposalAssetId(collection, docPath, item);
}

function typedIds(values: unknown): string[] {
  return list(values).filter(value => value.includes(':'));
}

function codeToAssetId(
  model: DesignDocModel,
  collection: DesignDocProposalCollection,
  docPath: string,
): Map<string, string> {
  const result = new Map<string, string>();
  for (const item of model[collection]) {
    result.set(item.code, resolveProposalAssetId(collection, docPath, item));
  }
  return result;
}

function resolveCodes(value: unknown, ids: Map<string, string>): string[] {
  const out = new Set<string>();
  for (const token of list(value)) {
    if (token.includes(':')) out.add(token);
    const id = ids.get(token);
    if (id) out.add(id);
  }
  return [...out];
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  const raw = text(value);
  if (!raw.startsWith('{')) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseJsonObjectValue(value: unknown): Record<string, unknown> {
  const parsed = parseJsonObject(value);
  if (Object.keys(parsed).length > 0) return parsed;
  const raw = text(value);
  if (!raw || raw === '—' || raw === '-') return {};
  const out: Record<string, unknown> = {};
  for (const pair of raw.split(/[;；\n]/)) {
    const segment = pair.trim();
    if (!segment) continue;
    const eq = segment.indexOf('=');
    if (eq <= 0) return {};
    const key = segment.slice(0, eq).trim();
    const val = segment.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    out[key] = val === 'true' ? true : val === 'false' ? false : /^-?\d+$/.test(val) ? Number(val) : val;
  }
  return out;
}

function additivity(value: string): string | undefined {
  if (!value) return undefined;
  if (/semi|半可加/.test(value)) return 'semi_additive';
  if (/non|非可加|不可加/.test(value)) return 'non_additive';
  if (/additive|可加/.test(value)) return 'additive';
  return value;
}


/** 备注字段：去除首尾空白与表格空占位符，缺省不写入 payload。 */
function remarkOf(fields: Record<string, string>): string | undefined {
  const value = text(fields.remark);
  return value && value !== '—' && value !== '-' ? value : undefined;
}

function metricAsset(item: DesignDocItem): ProposalAssetContent {
  const fields = item.fields;
  const sourceAssetIds = typedIds(fields.sourceAssetId);
  const mergedDefinition = mergeMetricDefinition(fields);
  const aliases = splitAliasList(fields.aliases);
  const sourceSpec = parseMetricSourceSpecField(fields.sourceSpec).spec;
  const multiSource = Boolean(sourceSpec && (sourceSpec.combine !== 'SINGLE' || sourceSpec.sources.length > 1));
  const derivation = resolveMetricDerivation(fields);
  // computation 是 SQL 已表达的实现结构，必须来自后端 READY 候选；
  // 这里仅保留空占位，生成计划后由 validatedRuleContent 覆盖。
  const computation: Record<string, unknown> = {};
  const payload: Record<string, unknown> = {
    code: item.code,
    name: item.name || fields.name || item.code,
    // 业务定义与计算口径合并文本：definition 与 caliber 同步写合并文本，兼容下游读取。
    ...(mergedDefinition ? { definition: mergedDefinition, caliber: mergedDefinition } : {}),
    ...(fields.domain ? { domainCode: fields.domain, domain: fields.domain } : {}),
    ...(fields.metricGrain ? { grain: fields.metricGrain } : {}),
    ...(fields.unit ? { unit: fields.unit } : {}),
    ...(fields.precision || fields.rounding ? { precision: fields.precision || fields.rounding } : {}),
    ...(fields.rounding ? { rounding: Number(fields.rounding) } : {}),
    ...(fields.owner ? { owner: fields.owner } : {}),
    ...(remarkOf(fields) ? { remark: remarkOf(fields) } : {}),
    ...(fields.refresh ? { refresh: fields.refresh } : {}),
    ...(additivity(fields.additivity) ? { additivity: additivity(fields.additivity) } : {}),
    ...(fields.direction ? { direction: text(fields.direction) } : {}),
    ...(fields.drillPaths ? { drillPaths: fields.drillPaths } : {}),
    ...(fields.targetTable ? { targetTable: fields.targetTable } : {}),
    // 升版纪律必须进语义规约，否则口径变更无法追溯。
    ...(fields.caliberVersion ? { caliberVersion: text(fields.caliberVersion) } : {}),
    ...(aliases.length ? { aliases } : {}),
    // 多来源 / 窗口派生才写扩展键；单来源普通聚合保持旧 payload 不变。
    ...(multiSource && sourceSpec ? { sourceSpec } : {}),
    ...(derivation.derivation === 'WINDOW' ? { derivation: 'WINDOW' } : {}),
    ...(derivation.derivation === 'WINDOW' && derivation.windowSpec ? { windowSpec: derivation.windowSpec } : {}),
    computation,
    // 业务口径（definition 合并文本）来自设计文档；computation/sourceTable/timeBinding
    // 等逻辑契约字段由后端 READY 候选（本轮合成 SQL 解析结果）覆盖，禁止直接信任模型 JSON。
    sourceOfTruth: 'req-doc@dsh',
  };
  const relations: Record<string, unknown> = {
    ...(sourceAssetIds.length ? { fromField: sourceAssetIds } : {}),
  };
  return { payload, relations };
}

const CLEANING_ACTION_ALIASES: Record<string, string> = {
  trim: 'normalize-format',
  filter: 'filter-rows',
  'filter-invalid': 'filter-rows',
  'drop-duplicate': 'dedupe',
  deduplicate: 'dedupe',
};

function cleaningAsset(item: DesignDocItem): ProposalAssetContent {
  const fields = item.fields;
  const rawAction = text(fields.action ?? fields.phase).toLowerCase();
  const action = CLEANING_ACTION_ALIASES[rawAction] ?? rawAction;
  // 2.3 参数 params 为文档元数据（JSON 或 key=value）；实现 SQL 由 ETL SQL 锚点承接。
  const params: Record<string, unknown> = parseJsonObjectValue(fields.params);
  if (fields.exception && params.exceptionHandling === undefined) params.exceptionHandling = fields.exception;
  if (fields.priority && params.priority === undefined) params.priority = fields.priority;
  if (fields.version && params.effectiveVersion === undefined) params.effectiveVersion = fields.version;
  const target: Record<string, unknown> = {
    ...(fields.targetTable ? { table: fields.targetTable } : {}),
    ...(fields.target ? { ref: fields.target } : {}),
    ...(fields.targetFields || fields.sourceFields ? { fields: list(fields.targetFields || fields.sourceFields) } : {}),
    ...(fields.targetLevel
      ? { level: text(fields.targetLevel) }
      : fields.targetField || fields.targetFields
        ? { level: 'field' }
        : fields.targetTable
          ? { level: 'table' }
          : { level: 'row' }),
  };
  const targetAssetIds = typedIds(fields.targetAssetId);
  if (targetAssetIds.length) target.assetIds = targetAssetIds;
  // dedupe.keep 是后端封闭词表（first/last/max-of/min-of）；需求侧常写 latest/新/最后 等别名。
  if (action === 'dedupe') {
    const keepAliases: Record<string, string> = {
      latest: 'last', newest: 'last', last: 'last', 最新: 'last', 最后: 'last', 保留最后: 'last',
      first: 'first', oldest: 'first', earliest: 'first', 最早: 'first', 保留最早: 'first',
      'max-of': 'max-of', 'min-of': 'min-of',
    };
    const keep = text(params['keep']);
    if (keep) params['keep'] = keepAliases[keep.toLowerCase()] ?? keepAliases[keep] ?? keep;
  }
  const executionOrder = Number(fields.executionOrder ?? 1);
  const targetFields = list(fields.targetFields ?? fields.sourceFields);
  if (targetFields.length) target.fields = targetFields;
  if (fields.targetLevel) target.level = text(fields.targetLevel);
  const payload: Record<string, unknown> = {
    ruleCode: item.code,
    name: item.name || fields.name || item.code,
    ...(fields.meaning || fields.businessMeaning || fields.description
      ? { meaning: text(fields.meaning ?? fields.businessMeaning ?? fields.description) }
      : {}),
    action,
    phase: action === 'fill-missing'
      ? (fields.targetLevel === 'field' ? 'fill-missing-nonkey' : 'fill-missing-key')
      : action,
    executionOrder: Number.isFinite(executionOrder) ? executionOrder : 1,
    idempotency: fields.idempotency || 'idempotent',
    status: 'active',
    target,
    params,
    ...(fields.sourceTable || fields.source ? { sourceTable: fields.sourceTable || fields.source } : {}),
    ...(fields.scope ? { scope: fields.scope } : {}),
    ...(fields.rulesetCode ? { rulesetCode: fields.rulesetCode } : {}),
    ...(fields.cleaningVersion || fields.version ? { cleaningVersion: fields.cleaningVersion || fields.version } : {}),
    ...(fields.predecessorCleaning ? { predecessorCleaning: text(fields.predecessorCleaning) } : {}),
    ...(fields.owner ? { owner: fields.owner } : {}),
    ...(fields.exception || fields.exceptionHandling
      ? { exceptionHandling: text(fields.exception ?? fields.exceptionHandling) }
      : {}),
    ...(remarkOf(fields) ? { remark: remarkOf(fields) } : {}),
  };
  return {
    payload,
    relations: targetAssetIds.length ? { targetsField: targetAssetIds } : {},
  };
}

const QUALITY_TYPE_ALIASES: Record<string, string> = {
  IS_NOT_NULL: 'NOT_NULL',
  UNIQUE: 'PRIMARY_KEY_UNIQUE',
  RANGE: 'VALUE_RANGE',
};

const REMEDIATION_ACTIONS: Record<string, string> = {
  阻断: 'reject',
  拒绝: 'reject',
  阻断写入: 'reject',
  隔离: 'quarantine',
  填充: 'default-fill',
  标准化: 'standardize',
  保留: 'mark-and-keep',
  告警: 'mark-and-keep',
  警告: 'mark-and-keep',
};

function qualityAsset(item: DesignDocItem): ProposalAssetContent {
  const fields = item.fields;
  const rawType = text(fields.type ?? fields.ruleType).toUpperCase();
  const ruleType = QUALITY_TYPE_ALIASES[rawType] ?? rawType;
  const rawHandling = text(fields.handling ?? fields.remediation);
  const action = REMEDIATION_ACTIONS[rawHandling] ?? (rawHandling.toLowerCase() || 'reject');
  const targetRef = fields.target ?? '';
  const targetAssetId = typedIds(fields.targetAssetId)[0];
  const targetKind = fields.targetKind || (/^metric:/i.test(targetRef) ? 'Metric' : 'SourceField');
  const params = parseJsonObjectValue(fields.params);
  const acceptance = resolveQualityAcceptance(item);
  const metricRef = text(fields.metricRef);
  // metricRef 落 QualityRuleAsset.params.metricRef（字符串），满足治理校验 R-Q3。
  if (metricRef) params.metricRef = metricRef;
  const payload: Record<string, unknown> = {
    code: item.code,
    name: item.name || fields.name || item.code,
    ruleType,
    severity: normalizeQualitySeverity(text(fields.severity)) || 'P1',
    ...(fields.meaning || fields.businessMeaning || fields.description
      ? { meaning: text(fields.meaning ?? fields.businessMeaning ?? fields.description) }
      : {}),
    // 验收标准（2.4 验收标准列）与治理阈值保留业务值；checkSql 由 quality SQL 锚点承接。
    ...(acceptance ? { acceptance, threshold: acceptance } : {}),
    ...(metricRef ? { metricRef } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    ...(fields.owner ? { owner: fields.owner } : {}),
    ...(remarkOf(fields) ? { remark: remarkOf(fields) } : {}),
    remediation: {
      action,
      scope: 'row',
      trigger: normalizeQualityTrigger(fields.trigger) || 'on-load',
    },
  };
  const relations: Record<string, unknown> = {
    on: targetAssetId ? [targetAssetId] : [],
  };
  // 非资产 ID 的物理表.字段引用保留在 targets 中，供审批人核对；不能伪装成 IRI。
  if (!targetAssetId && targetRef) {
    payload.targets = [{ kind: targetKind, ref: targetRef }];
  }
  return { payload, relations };
}

function deliveryAsset(
  item: DesignDocItem,
  metricIds: Map<string, string>,
): ProposalAssetContent {
  const fields = item.fields;
  const materializes = resolveCodes(fields.materializes ?? fields.metrics, metricIds);
  const payload: Record<string, unknown> = {
    code: item.code,
    name: item.name || fields.name || item.code,
    ...(fields.description || fields.meaning ? { description: fields.description || fields.meaning } : {}),
    ...(fields.grain ? { grain: fields.grain } : {}),
    ...(fields.owner ? { owner: fields.owner } : {}),
  };
  return {
    payload,
    ...(materializes.length ? { relations: { materializes } } : { relations: {} }),
  };
}

function acceptanceAsset(
  item: DesignDocItem,
  deliveryIds: Map<string, string>,
  metricIds: Map<string, string>,
): ProposalAssetContent {
  const fields = item.fields;
  const criterion = fields.criteria ?? fields.criterion ?? fields.acceptanceCriteria ?? fields.definition ?? item.name ?? item.code;
  const priority = /^P[012]$/i.test(fields.priority ?? fields.severity)
    ? (fields.priority ?? fields.severity).toUpperCase()
    : 'P1';
  const accepts = resolveCodes(fields.accepts ?? fields.deliveryObjectIds ?? fields.deliveryIds, deliveryIds);
  const covers = resolveCodes(fields.covers ?? fields.metricIds ?? fields.coveredMetricIds, metricIds);
  return {
    payload: {
      itemRef: item.code,
      criterion,
      target: fields.target || `设计文档条目 ${item.code} 的交付结果`,
      priority,
      ...(fields.verification || fields.method ? { verification: fields.verification || fields.method } : {}),
      ...(fields.owner ? { owner: fields.owner } : {}),
      status: 'active',
    },
    relations: {
      ...(accepts.length ? { accepts } : {}),
      ...(covers.length ? { covers } : {}),
    },
  };
}

/** 从 CleaningRule assetId（cleaning:{engine}/{db}/{table}/...）或 target.fields 推导 canonical sourceTable。 */
function canonicalCleaningSourceTable(assetId: string, payload: Record<string, unknown>): string | undefined {
  const match = /^cleaning:([^/]+)\/([^/]+)\/([^/]+)\//.exec(text(assetId));
  if (match) return `table:${match[1]}/${match[2]}/${match[3]}`;
  const target = payload.target && typeof payload.target === 'object' && !Array.isArray(payload.target)
    ? payload.target as Record<string, unknown>
    : undefined;
  const fields = Array.isArray(target?.fields) ? target?.fields : [];
  for (const field of fields) {
    const raw = text(field);
    const parts = raw.split('/');
    if (raw.startsWith('table:') && parts.length >= 4) return parts.slice(0, -1).join('/');
  }
  return undefined;
}

/** 生成手动写入计划；removed 条目只生成删除计划，不生成内容写入。 */
export function buildDesignDocProposalPlan(input: {
  model: DesignDocModel;
  docPath: string;
  projectName: string;
  /** 本次实时后端解析结果，key 为规则 code（大小写不敏感）；活跃三类规则缺一不可。 */
  ruleValidations: Record<string, ProposalRuleValidation>;
  /**
   * 文档先落盘、用户手动回写语料的工作流下，预览只统计批次资产，不要求后端实时校验；
   * 实际语料解析与错误反馈由后端 /semspec/binding/corpus 完成。
   */
  allowUnvalidatedRules?: boolean;
}): DesignDocProposalPlan {
  const docPath = input.docPath.replace(/\\/g, '/');
  const fileName = docPath.split('/').pop() ?? docPath;
  const batchId = designDocBatchId(input.projectName, fileName);
  const metricIds = codeToAssetId(input.model, 'indicators', docPath);
  const deliveryIds = new Map<string, string>();
  for (const item of input.model.deliveryObjects) {
    deliveryIds.set(item.code, resolveProposalAssetId('deliveryObjects', docPath, item));
  }

  const validations = new Map<string, ProposalRuleValidation>();
  for (const [code, validation] of Object.entries(input.ruleValidations ?? {})) {
    validations.set(code.toLowerCase(), validation);
  }
  const assets: ProposalAsset[] = [];
  for (const collection of DESIGN_DOC_PROPOSAL_COLLECTIONS) {
    input.model[collection].forEach((item, index) => {
      const removed = item.changeStatus === 'removed';
      const assetId = resolveProposalAssetId(collection, docPath, item);
      let content: ProposalAssetContent;
      switch (collection) {
        case 'indicators': content = metricAsset(item); break;
        case 'cleaningRules': content = cleaningAsset(item); break;
        case 'qualityRules': content = qualityAsset(item); break;
        case 'deliveryObjects': content = deliveryAsset(item, metricIds); break;
        case 'acceptanceItems': content = acceptanceAsset(item, deliveryIds, metricIds); break;
      }
      if (!removed && (collection === 'indicators' || collection === 'cleaningRules' || collection === 'qualityRules')) {
        const expectedType = collection === 'indicators' ? 'Metric' : collection === 'cleaningRules' ? 'CleaningRule' : 'QualityRule';
        const validation = validations.get(item.code.toLowerCase());
        const validationReady = Boolean(validation
          && validation.status === 'READY'
          && validation.entityType === expectedType
          && String(validation.code ?? '').toLowerCase() === item.code.toLowerCase());
        // 指标始终需要本次后端 READY 校验（由 2.2 逻辑契约合成 SQL 解析）；
        // 清洗/质检实现 SQL 已下沉到 ETL/quality SQL 锚点，仅在条目显式提供 validationSql 时要求校验。
        const needsValidation = collection === 'indicators' || Boolean(text(item.fields?.validationSql));
        if (needsValidation && !validationReady && !input.allowUnvalidatedRules) {
          throw new Error(`E_SQL_RULE_VALIDATION_REQUIRED: ${item.code} 缺少本次后端 READY 校验，拒绝生成回写计划`);
        }
        if (validationReady && validation) {
          const generated = content;
          // 从后端候选开始，只回填白名单中的业务/治理字段；sourceTable、target、
          // timeBinding、computation、params、fromField/on
          // 等逻辑契约/实现或血缘字段即使候选缺失，也不得回退到可被直接修改的模型 JSON。
          const businessKeys = collection === 'indicators'
            ? ['code', 'name', 'definition', 'domainCode', 'domain', 'caliber', 'grain', 'unit', 'precision', 'rounding', 'roundingScale', 'direction', 'querySemantics', 'drillPaths', 'owner', 'remark', 'refresh', 'additivity', 'caliberVersion', 'aliases', 'sourceSpec', 'derivation', 'windowSpec', 'sourceOfTruth']
            : collection === 'cleaningRules'
              ? ['ruleCode', 'name', 'sourceTable', 'rulesetCode', 'cleaningVersion', 'predecessorCleaning', 'scope', 'idempotency', 'executionOrder', 'owner', 'remark']
              : ['code', 'name', 'severity', 'threshold', 'params', 'owner', 'remark', 'remediation'];
          const payload: Record<string, unknown> = { ...(validation.payload ?? {}) };
          for (const key of businessKeys) {
            if (payload[key] !== undefined) continue;
            // sourceTable/rulesetCode/version/remediation 等必须优先取本次 parse 实际发送值；
            // 只有请求未提供的版本血缘/责任人/展示阈值等才回退到生成器的业务字段。
            const fromRequest = validation.validatedInputs?.[key];
            if (fromRequest !== undefined && fromRequest !== '') payload[key] = fromRequest;
            else if (generated.payload[key] !== undefined) payload[key] = generated.payload[key];
          }
          if (collection === 'cleaningRules') {
            // R-CL34：CleaningRule.payload.sourceTable 必须是 canonical SourceTable ID
            // （table:{engine}/{db}/{table}），与 target.fields 的表段一致；后端解析候选
            // 的 assetId 已携带 canonical 表身份（cleaning:{engine}/{db}/{table}/...）。
            const canonical = canonicalCleaningSourceTable(
              !removed && collection === 'cleaningRules' && validation.assetId ? validation.assetId : assetId,
              payload,
            );
            if (canonical) payload.sourceTable = canonical;
          }
          const relations: Record<string, unknown> = { ...(validation.relations ?? {}) };
          if (collection === 'indicators' && typeof validation.evidence?.expressionSql === 'string') {
            // computationBasis 只接受后端从本轮 SQL 提取的表达式；模型同名字段不可直接信任。
            payload.computationBasis = validation.evidence.expressionSql;
          }
          content = { payload, relations };
        }
      }
      const validation = (collection === 'indicators' || collection === 'cleaningRules' || collection === 'qualityRules')
        ? validations.get(item.code.toLowerCase())
        : undefined;
      assets.push({
        collection,
        entityType: ENTITY_TYPES[collection],
        // 清洗版本的正式资产 ID 由后端解析候选给出；指标/质检沿用文档稳定身份。
        assetId: !removed && collection === 'cleaningRules' && validation?.assetId
          ? validation.assetId
          : assetId,
        code: item.code || `#${index + 1}`,
        removed,
        content,
      });
    });
  }

  // 共享 ValueDomain 资产（2.5 值域定义）：由设计文档模型直接生成，payload 不含 status/evidence。
  for (const valueDomain of input.model.design?.valueDomains ?? []) {
    const name = text(valueDomain.name);
    if (!name) continue;
    const source = text(valueDomain.source)
      || (text(valueDomain.sourceTable) ? '引用表' : (valueDomain.values?.length ? '内嵌枚举' : ''));
    const isReference = source === '引用表';
    const referenceTable = isReference ? parseValueDomainReferenceTable(valueDomain.sourceTable) : null;
    const values = isReference
      ? []
      : (valueDomain.values ?? [])
        .map((value) => {
          const code = text(value.code);
          if (!code) return undefined;
          const label = text(value.label);
          const description = text(value.description);
          const aliases = (value.aliases ?? []).map(text).filter(Boolean);
          return {
            code,
            ...(label ? { label } : {}),
            ...(description ? { description } : {}),
            ...(aliases.length ? { aliases } : {}),
            ...(typeof value.ordinal === 'number' && Number.isInteger(value.ordinal) ? { ordinal: value.ordinal } : {}),
            ...(text(value.parentCode) ? { parentCode: text(value.parentCode) } : {}),
          };
        })
        .filter((value): value is NonNullable<typeof value> => Boolean(value));
    const label = text(valueDomain.label);
    const remark = text(valueDomain.remark);
    const payload: Record<string, unknown> = {
      name,
      ...(label ? { label } : {}),
      valueType: text(valueDomain.valueType),
      ...(source ? { source } : {}),
      values,
      ...(isReference ? {
        sourceTable: referenceTable?.tableRef ?? text(valueDomain.sourceTable),
        ...(referenceTable?.codeColumn ? { codeColumn: referenceTable.codeColumn } : {}),
        ...(referenceTable?.labelColumn ? { labelColumn: referenceTable.labelColumn } : {}),
        ...(referenceTable?.parentColumn ? { parentColumn: referenceTable.parentColumn } : {}),
        ...(referenceTable?.levelColumn ? { levelColumn: referenceTable.levelColumn } : {}),
      } : {}),
      ...(remark ? { remark } : {}),
    };
    assets.push({
      collection: 'valueDomains',
      entityType: 'ValueDomain',
      assetId: valueDomainAssetId(name),
      code: name,
      removed: false,
      content: { payload, relations: {} },
    });
  }

  // SourceField 关系补丁：usesValueDomain / parentField 只合并 relations，不覆盖字段 payload。
  const fieldRelations = new Map<string, Record<string, unknown>>();
  const addFieldRelation = (fieldId: string, key: string, value: string) => {
    const canonicalFieldId = toCanonicalSourceFieldId(fieldId) || fieldId;
    if (!canonicalFieldId || !value) return;
    const patch = fieldRelations.get(canonicalFieldId) ?? {};
    if (patch[key] === undefined) patch[key] = value;
    fieldRelations.set(canonicalFieldId, patch);
  };
  for (const valueDomain of input.model.design?.valueDomains ?? []) {
    const name = text(valueDomain.name);
    if (!name) continue;
    const domainId = valueDomainAssetId(name);
    for (const field of valueDomain.usedBy ?? []) {
      addFieldRelation(text(field), 'usesValueDomain', domainId);
    }
  }
  for (const hierarchy of input.model.design?.fieldHierarchies ?? []) {
    const childId = toCanonicalSourceFieldId(hierarchy.child);
    const parentId = toCanonicalSourceFieldId(hierarchy.parent);
    addFieldRelation(childId || text(hierarchy.child), 'parentField', parentId || text(hierarchy.parent));
  }
  // SourceField payload 补丁：aliases（v1.30）；与 relations 补丁按同一 fieldId 合并为单一资产。
  const fieldPayloadPatches = new Map<string, Record<string, unknown>>();
  for (const fieldAlias of input.model.design?.fieldAliases ?? []) {
    const fieldId = toCanonicalSourceFieldId(fieldAlias.field) || text(fieldAlias.field);
    if (!fieldId) continue;
    const aliases = (fieldAlias.aliases ?? []).map(text).filter(Boolean);
    if (aliases.length === 0) continue;
    const patch = fieldPayloadPatches.get(fieldId) ?? {};
    patch.aliases = [...new Set(aliases)];
    fieldPayloadPatches.set(fieldId, patch);
  }
  const fieldPatchIds = new Set([...fieldRelations.keys(), ...fieldPayloadPatches.keys()]);
  for (const fieldId of fieldPatchIds) {
    const relationsPatch = fieldRelations.get(fieldId);
    const payloadPatch = fieldPayloadPatches.get(fieldId);
    assets.push({
      collection: 'fieldRelations',
      entityType: 'SourceField',
      assetId: fieldId,
      code: fieldId,
      removed: false,
      content: { payload: payloadPatch ?? {}, relations: relationsPatch ?? {} },
      ...(relationsPatch ? { relationPatch: relationsPatch } : {}),
      ...(payloadPatch ? { payloadPatch } : {}),
    });
  }
  return { batchId, assets, removed: assets.filter(asset => asset.removed) };
}
