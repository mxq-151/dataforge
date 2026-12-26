/**
 * 术语词典（问数语义词典）管理页纯逻辑：
 * - 编辑内容克隆/请求体构建/未保存变更签名；
 * - 版本历史的结构化 diff（同义词组 + 字段名映射，按名称/概念匹配）；
 * - 后端违规 path 解析与按条目归类辅助。
 *
 * 不依赖 React 与 DOM，便于单测覆盖（test/lexicon-model.test.ts）。
 */
import { DEFAULT_LEXICON_DOMAIN } from '../../api/lexicon';
import type {
  LexiconContent,
  LexiconFieldMapping,
  LexiconSynonymGroup,
  LexiconViolation
} from '../../api/lexicon';

export type LexiconDiffStatus = 'added' | 'removed' | 'modified' | 'unchanged';

export interface SynonymGroupDiff {
  name: string;
  status: LexiconDiffStatus;
  before?: LexiconSynonymGroup;
  after?: LexiconSynonymGroup;
  addedTerms: string[];
  removedTerms: string[];
}

export interface FieldMappingDiff {
  concept: string;
  status: LexiconDiffStatus;
  before?: LexiconFieldMapping;
  after?: LexiconFieldMapping;
  addedCanonical: string[];
  removedCanonical: string[];
  addedAuxiliary: string[];
  removedAuxiliary: string[];
}

export interface LexiconDiff {
  synonyms: SynonymGroupDiff[];
  fields: FieldMappingDiff[];
  changed: boolean;
  addedCount: number;
  removedCount: number;
  modifiedCount: number;
  unchangedCount: number;
}

export interface ViolationTarget {
  section: 'synonyms' | 'fields' | 'general';
  index: number | null;
}

const trimText = (value: string | null | undefined): string => (value ?? '').trim();
const keyOf = (value: string | null | undefined): string => trimText(value).toLowerCase();
const trimList = (values: string[] | null | undefined): string[] => (values ?? []).map(value => trimText(value));

function stringArrayEqual(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

function keySetEqual(left: string[], right: string[]): boolean {
  const leftKeys = new Set(left.map(keyOf));
  const rightKeys = new Set(right.map(keyOf));
  if (leftKeys.size !== rightKeys.size) {
    return false;
  }
  for (const key of leftKeys) {
    if (!rightKeys.has(key)) {
      return false;
    }
  }
  return true;
}

export function emptyLexiconContent(
  contractVersion = 'v2',
  businessDomain = DEFAULT_LEXICON_DOMAIN
): LexiconContent {
  return {
    businessDomain: trimText(businessDomain) || DEFAULT_LEXICON_DOMAIN,
    lexiconVersion: contractVersion,
    synonyms: [],
    fields: []
  };
}

/** 校验新建业务域编码（与后端 lexicon:<domain> 规则对齐）。 */
export function normalizeLexiconDomain(raw: string): { domain: string | null; error: string | null } {
  const domain = trimText(raw);
  if (!domain) {
    return { domain: null, error: '请输入业务域编码' };
  }
  if (domain.length > 64) {
    return { domain: null, error: '业务域编码不能超过 64 个字符' };
  }
  if (/[:\s/\\]/.test(domain)) {
    return { domain: null, error: '业务域编码不能包含冒号、斜杠或空白' };
  }
  return { domain, error: null };
}

export function cloneLexiconContent(content: LexiconContent | null | undefined): LexiconContent {
  const base = content ?? emptyLexiconContent();
  return {
    businessDomain: base.businessDomain ?? 'common',
    lexiconVersion: base.lexiconVersion ?? 'v2',
    synonyms: (base.synonyms ?? []).map(group => ({
      name: group?.name ?? '',
      terms: [...(group?.terms ?? [])]
    })),
    fields: (base.fields ?? []).map(field => ({
      concept: field?.concept ?? '',
      canonicalFields: [...(field?.canonicalFields ?? [])],
      auxiliaryFields: [...(field?.auxiliaryFields ?? [])]
    }))
  };
}

/** 构建提交给 validate / draft 的请求内容：仅做 trim，保持数组下标与编辑表单一致。 */
export function buildLexiconPayload(content: LexiconContent, contractVersion = 'v2'): LexiconContent {
  return {
    businessDomain: trimText(content.businessDomain) || 'common',
    lexiconVersion: trimText(content.lexiconVersion) || contractVersion,
    synonyms: (content.synonyms ?? []).map(group => ({
      name: trimText(group?.name),
      terms: trimList(group?.terms)
    })),
    fields: (content.fields ?? []).map(field => ({
      concept: trimText(field?.concept),
      canonicalFields: trimList(field?.canonicalFields),
      auxiliaryFields: trimList(field?.auxiliaryFields)
    }))
  };
}

/** 内容签名：用于判断「是否有未保存修改」（与服务端 trim 规范化口径一致）。 */
export function lexiconContentSignature(content: LexiconContent | null | undefined): string {
  if (!content) {
    return '';
  }
  return JSON.stringify(buildLexiconPayload(content, 'v2'));
}

function occurrenceKey(baseKey: string, counters: Map<string, number>): string {
  const normalized = baseKey || '$blank';
  const seq = (counters.get(normalized) ?? 0) + 1;
  counters.set(normalized, seq);
  return `${normalized}#${seq}`;
}

function mapOccurrences<T>(
  items: T[] | null | undefined,
  selector: (item: T) => string | null | undefined
): Map<string, T> {
  const counters = new Map<string, number>();
  const map = new Map<string, T>();
  (items ?? []).forEach(item => {
    if (!item) {
      return;
    }
    map.set(occurrenceKey(keyOf(selector(item)), counters), item);
  });
  return map;
}

function diffSynonymGroup(before: LexiconSynonymGroup | undefined, after: LexiconSynonymGroup | undefined): SynonymGroupDiff {
  const beforeName = trimText(before?.name);
  const afterName = trimText(after?.name);
  const beforeTerms = trimList(before?.terms);
  const afterTerms = trimList(after?.terms);
  const beforeKeys = new Set(beforeTerms.map(keyOf));
  const afterKeys = new Set(afterTerms.map(keyOf));
  const addedTerms = afterTerms.filter(term => !beforeKeys.has(keyOf(term)));
  const removedTerms = beforeTerms.filter(term => !afterKeys.has(keyOf(term)));
  let status: LexiconDiffStatus;
  if (!before) {
    status = 'added';
  } else if (!after) {
    status = 'removed';
  } else {
    const changed = beforeName !== afterName || !stringArrayEqual(beforeTerms, afterTerms);
    status = changed ? 'modified' : 'unchanged';
  }
  return {
    name: afterName || beforeName,
    status,
    before,
    after,
    addedTerms,
    removedTerms
  };
}

function diffFieldMapping(before: LexiconFieldMapping | undefined, after: LexiconFieldMapping | undefined): FieldMappingDiff {
  const beforeConcept = trimText(before?.concept);
  const afterConcept = trimText(after?.concept);
  const beforeCanonical = trimList(before?.canonicalFields);
  const afterCanonical = trimList(after?.canonicalFields);
  const beforeAuxiliary = trimList(before?.auxiliaryFields);
  const afterAuxiliary = trimList(after?.auxiliaryFields);
  const beforeCanonicalKeys = new Set(beforeCanonical.map(keyOf));
  const afterCanonicalKeys = new Set(afterCanonical.map(keyOf));
  const beforeAuxiliaryKeys = new Set(beforeAuxiliary.map(keyOf));
  const afterAuxiliaryKeys = new Set(afterAuxiliary.map(keyOf));
  let status: LexiconDiffStatus;
  if (!before) {
    status = 'added';
  } else if (!after) {
    status = 'removed';
  } else {
    const changed = beforeConcept !== afterConcept
      || !stringArrayEqual(beforeCanonical, afterCanonical)
      || !keySetEqual(beforeAuxiliary, afterAuxiliary);
    status = changed ? 'modified' : 'unchanged';
  }
  return {
    concept: afterConcept || beforeConcept,
    status,
    before,
    after,
    addedCanonical: afterCanonical.filter(field => !beforeCanonicalKeys.has(keyOf(field))),
    removedCanonical: beforeCanonical.filter(field => !afterCanonicalKeys.has(keyOf(field))),
    addedAuxiliary: afterAuxiliary.filter(field => !beforeAuxiliaryKeys.has(keyOf(field))),
    removedAuxiliary: beforeAuxiliary.filter(field => !afterAuxiliaryKeys.has(keyOf(field)))
  };
}

/** 结构化 diff：before 为基线版本，after 为目标版本（新增=after 独有，删除=before 独有）。 */
export function diffLexiconContent(
  beforeContent: LexiconContent | null | undefined,
  afterContent: LexiconContent | null | undefined
): LexiconDiff {
  const before = cloneLexiconContent(beforeContent ?? emptyLexiconContent());
  const after = cloneLexiconContent(afterContent ?? emptyLexiconContent());

  const beforeSynonyms = mapOccurrences(before.synonyms, group => group.name);
  const afterSynonymCounters = new Map<string, number>();
  const synonymDiffs: SynonymGroupDiff[] = [];
  after.synonyms.forEach(group => {
    const key = occurrenceKey(keyOf(group.name), afterSynonymCounters);
    const matched = beforeSynonyms.get(key);
    if (matched !== undefined) {
      beforeSynonyms.delete(key);
    }
    synonymDiffs.push(diffSynonymGroup(matched, group));
  });
  beforeSynonyms.forEach(removed => {
    synonymDiffs.push(diffSynonymGroup(removed, undefined));
  });

  const beforeFields = mapOccurrences(before.fields, field => field.concept);
  const afterFieldCounters = new Map<string, number>();
  const fieldDiffs: FieldMappingDiff[] = [];
  after.fields.forEach(field => {
    const key = occurrenceKey(keyOf(field.concept), afterFieldCounters);
    const matched = beforeFields.get(key);
    if (matched !== undefined) {
      beforeFields.delete(key);
    }
    fieldDiffs.push(diffFieldMapping(matched, field));
  });
  beforeFields.forEach(removed => {
    fieldDiffs.push(diffFieldMapping(removed, undefined));
  });

  const allStatuses = [...synonymDiffs, ...fieldDiffs].map(item => item.status);
  const addedCount = allStatuses.filter(status => status === 'added').length;
  const removedCount = allStatuses.filter(status => status === 'removed').length;
  const modifiedCount = allStatuses.filter(status => status === 'modified').length;
  const unchangedCount = allStatuses.filter(status => status === 'unchanged').length;
  return {
    synonyms: synonymDiffs,
    fields: fieldDiffs,
    changed: addedCount + removedCount + modifiedCount > 0,
    addedCount,
    removedCount,
    modifiedCount,
    unchangedCount
  };
}

/** 解析后端违规 path 所属分区与条目下标；无法归入条目时返回 general。 */
export function parseViolationTarget(path: string): ViolationTarget {
  const match = /^(synonyms|fields)\[(\d+)\]/.exec(path ?? '');
  if (!match) {
    return { section: 'general', index: null };
  }
  return {
    section: match[1] as 'synonyms' | 'fields',
    index: Number(match[2])
  };
}

/** 取某个数组条目（同义词组/字段映射）下的全部违规。 */
export function violationsForIndex(
  violations: LexiconViolation[],
  section: 'synonyms' | 'fields',
  index: number
): LexiconViolation[] {
  const prefix = `${section}[${index}]`;
  return violations.filter(violation => violation.path === prefix || violation.path.startsWith(`${prefix}.`));
}

export function hasErrorViolations(violations: LexiconViolation[]): boolean {
  return violations.some(violation => violation.severity === 'error');
}

/** 后端 LocalDateTime → yyyy-MM-dd HH:mm:ss（展示口径与语义管理其他页签一致）。 */
export function formatLexiconTime(value?: string | null): string {
  if (!value) {
    return '—';
  }
  const text = String(value).replace('T', ' ');
  return text.length > 19 ? text.slice(0, 19) : text;
}
