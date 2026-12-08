/**
 * 需求文档 → metric / cleaning / governance 三通道提案。
 *
 * 该模块是 agent docs-submit 与 Theia 手动提交共用的唯一字段语义实现：
 * - 只做字符串/表格解析，不依赖 Node API、dsh-kit 或网络；
 * - 复用旧 req-push 的字段名，不发明新的后端通道；
 * - 稳定指标编码与 ruleCode 原样保留；rulesetCode 只在缺失时按来源表稳定派生；
 * - 无法识别的清洗行、空文档直接返回错误；缺失但无法确定的字段只报告 warning，
 *   不猜造业务值。
 */

import { findColumn, parseMarkdownTables as parseSharedTables } from '../requirement-document/markdown';
import { fieldsForKind } from '../requirement-document/dictionary';
import type { RequirementKind } from '../requirement-document/types';

function sharedAliases(kind: RequirementKind): Record<string, string[]> {
  return Object.fromEntries(fieldsForKind(kind).map(field => [field.key, field.aliases]));
}

const METRIC_SHARED = sharedAliases('metric');
const CLEANING_SHARED = sharedAliases('cleaning');
const QUALITY_SHARED = sharedAliases('quality');

export const DEFAULT_REQUIREMENT_SOURCE = 'req-doc@dsh';
export const DEFAULT_CLEANING_VERSION = 'v1';

export type ProposalRecord = Record<string, unknown>;

export type RequirementProposals = {
  metric?: { metrics: ProposalRecord[] };
  cleaning?: { cleaningVersions: CleaningVersionProposal[] };
  governance?: { qualityRules: ProposalRecord[]; openQuestions: ProposalRecord[] };
} & Record<string, unknown>;

export interface CleaningVersionProposal {
  sourceTable: string;
  rulesetCode: string;
  cleaningVersion: string;
  rules: ProposalRecord[];
}

export interface RequirementSubmissionPayload {
  title: string;
  document: string;
  proposals?: RequirementProposals;
  source?: string;
  projectName?: string;
  docName?: string;
  docVersion?: string;
  docHash?: string;
  specHash?: string;
}

export interface ParsedRequirementProposals {
  proposals: RequirementProposals;
  warnings: string[];
  errors: string[];
  counts: { metrics: number; cleaningRules: number; qualityRules: number; openQuestions: number };
  specHash?: string;
  docVersion?: string;
}

export interface BuildSubmissionResult<T extends RequirementSubmissionPayload> {
  ok: true;
  payload: T;
  warnings: string[];
  parsed?: ParsedRequirementProposals;
}

export interface BuildSubmissionFailure {
  ok: false;
  code: 'E_REQUIREMENT_DOC_INVALID';
  message: string;
  errors: string[];
  warnings: string[];
}

export type BuildSubmissionOutcome<T extends RequirementSubmissionPayload> = BuildSubmissionResult<T> | BuildSubmissionFailure;

interface TableRow {
  cells: string[];
  header: string[];
  line: number;
}

interface Table {
  header: string[];
  rows: TableRow[];
}

interface Entry {
  code: string;
  docRef: string;
  /** 旧版表格首列是 M-1/C-1 时，资产/提议 ID 中的稳定业务编码。 */
  stableCode?: string;
  fields: Record<string, string>;
  line: number;
}

interface InvalidRow {
  line: number;
  reason: string;
}

interface ParsedEntries {
  entries: Entry[];
  invalidRows: InvalidRow[];
}

const METRIC_ALIASES: Record<string, string[]> = {
  ...METRIC_SHARED,
  name: [...new Set([...(METRIC_SHARED.name ?? []), '指标'])],
  time: [...new Set([...(METRIC_SHARED.time ?? []), '时间绑定'])],
  computation: ['计算方式', '聚合方式'],
  sourceFields: ['来源字段', '来源列'],
  assetId: ['来源资产 ID', '来源资产ID'],
  additivity: ['可加性', '加法性'],
  refresh: ['更新频率', '刷新频率'],
  dimensions: ['可切分维度', '维度'],
  proposedId: ['proposedId', '提议 ID', '提议ID'],
  identity: ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID'],
  status: ['状态']
};

const CLEANING_ALIASES: Record<string, string[]> = {
  ...CLEANING_SHARED,
  expression: [...new Set([...(CLEANING_SHARED.expression ?? []), '规则'])],
  exception: [...new Set([...(CLEANING_SHARED.exception ?? []), '失败处置'])],
  effectiveVersion: CLEANING_SHARED.version ?? ['生效版本', '规则版本'],
  scope: ['范围', '作用范围'],
  idempotency: ['幂等性', '幂等'],
  materialization: ['物化方式', '物化'],
  outputTable: ['输出表'],
  params: ['参数', 'params'],
  proposedId: ['proposedId', '提议 ID', '提议ID'],
  identity: ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID'],
  status: ['状态']
};

const QUALITY_ALIASES: Record<string, string[]> = {
  ...QUALITY_SHARED,
  expression: [...new Set([...(QUALITY_SHARED.expression ?? []), '规则'])],
  targetKind: ['目标类型', 'targetKind'],
  threshold: ['阈值'],
  remediation: [...new Set([...(QUALITY_SHARED.handling ?? []), '补救动作', '失败处置'])],
  trigger: ['触发方式', 'trigger'],
  proposedId: ['proposedId', '提议 ID', '提议ID'],
  identity: ['资产/提议 ID', '资产/提议ID', '资产 ID', '资产ID'],
  status: ['状态']
};

function clean(value: unknown): string {
  return String(value ?? '')
    .replace(/<br\s*\/?>/gi, '、')
    .replace(/^`+|`+$/g, '')
    .trim();
}

function normalizeIdentifier(value: string): string {
  return clean(value)
    .replace(/^[`"']+|[`"']+$/g, '')
    .replace(/[，。；,;]+$/, '');
}

function looksLikeCode(value: string): boolean {
  const code = normalizeIdentifier(value);
  return code.length > 0 && !/^\d+$/.test(code) && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(code);
}

function parseMarkdownTables(text: string): Table[] {
  return parseSharedTables(text).map(table => ({
    header: table.header,
    rows: table.rows.map(row => ({
      cells: row.cells.map(cell => cell.value),
      header: row.header,
      line: row.line,
    })),
  }));
}

function cell(row: TableRow, aliases: string[]): string {
  const index = findColumn(row.header, aliases);
  return index >= 0 ? clean(row.cells[index]) : '';
}

function chapterSlices(document: string): Map<number, string> {
  const heading = /^##[ \t]*(\d+)\.(?!\d)[ \t]*[^\n]*$/gm;
  const marks: Array<{ no: number; start: number }> = [];
  for (const match of document.matchAll(heading)) {
    marks.push({ no: Number(match[1]), start: match.index ?? 0 });
  }
  const result = new Map<number, string>();
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index];
    if (result.has(mark.no)) continue;
    const end = index + 1 < marks.length ? marks[index + 1].start : document.length;
    result.set(mark.no, document.slice(mark.start, end));
  }
  return result;
}

function mergeEntry(map: Map<string, Entry>, entry: Entry): void {
  const current = map.get(entry.code);
  if (!current) {
    map.set(entry.code, entry);
    return;
  }
  for (const [key, value] of Object.entries(entry.fields)) {
    if (value && (!current.fields[key] || /^[-—–/]+$|^(?:待|未|N\/A)/i.test(current.fields[key]))) {
      current.fields[key] = value;
    }
  }
  if (current.docRef === current.code && entry.docRef !== entry.code) current.docRef = entry.docRef;
  if (!current.stableCode && entry.stableCode) current.stableCode = entry.stableCode;
}

function parseChapterEntries(chapter: string | undefined, channel: 'metric' | 'cleaning' | 'quality'): ParsedEntries {
  if (!chapter) return { entries: [], invalidRows: [] };
  const aliases = channel === 'metric' ? METRIC_ALIASES : channel === 'cleaning' ? CLEANING_ALIASES : QUALITY_ALIASES;
  const codeAliases =
    channel === 'metric'
      ? ['指标编码', '编码']
      : channel === 'cleaning'
        ? ['清洗规则编码', '规则编码', '编码']
        : ['质检规则编码', '质量规则编码', '规则编码', '编码'];
  const entries = new Map<string, Entry>();
  const invalidRows: InvalidRow[] = [];

  const channelMarkers =
    channel === 'metric'
      ? [
          ['指标名称', '指标'],
          ['计算口径', '口径'],
          ['数据来源', '来源表', '来源'],
          ['来源列', '来源字段']
        ]
      : channel === 'cleaning'
        ? [['规则编码', '清洗规则编码'], ['阶段'], ['动作'], ['目标表', '目标字段', '目标']]
        : [
            ['规则类型', '类型'],
            ['检查规则', '规则表达式', '表达式'],
            ['检查对象', '目标']
          ];

  for (const table of parseMarkdownTables(chapter)) {
    let codeIndex = findColumn(table.header, codeAliases);
    let codeIsDocRef = false;
    if (codeIndex < 0) {
      codeIndex = findColumn(table.header, ['编号', 'ID']);
      codeIsDocRef = codeIndex >= 0;
    }
    const markerCount = channelMarkers.filter(group => findColumn(table.header, group) >= 0).length;
    // 仅有“编号 + 更新频率/承载表”的时效、交付引用表不是第 5/6 章定义表。
    if (codeIndex < 0 || markerCount < 2) continue;
    const docRefIndex = codeIsDocRef ? codeIndex : findColumn(table.header, ['编号', '条目 ID', '条目ID']);

    for (const row of table.rows) {
      const code = normalizeIdentifier(row.cells[codeIndex] ?? '');
      if (!looksLikeCode(code)) {
        invalidRows.push({ line: row.line, reason: `第 ${row.line} 行缺少有效稳定编码（原值：${code || '空'}）` });
        continue;
      }
      const fields: Record<string, string> = {};
      for (const [key, names] of Object.entries(aliases)) {
        const value = cell(row, names);
        if (value) fields[key] = value;
      }
      const docRef = docRefIndex >= 0 ? normalizeIdentifier(row.cells[docRefIndex]) : code;
      const identity = clean(fields.identity);
      const identityCode = identity.match(/^(?:metric|cleaning|quality):[^\s（(]+\/([A-Za-z0-9_.:-]+)/i)?.[1];
      mergeEntry(entries, {
        code,
        docRef: looksLikeCode(docRef) ? docRef : code,
        ...(identityCode ? { stableCode: normalizeIdentifier(identityCode) } : {}),
        fields,
        line: row.line
      });
    }
  }

  // 兼容历史列表式：“指标编码：M001 / 规则编码：C001”。
  const label =
    channel === 'metric' ? '指标编码' : channel === 'cleaning' ? '(?:清洗规则编码|规则编码)' : '(?:质检规则编码|质量规则编码|规则编码)';
  const pattern = new RegExp(`${label}\\s*[：:]\\s*\`?([A-Za-z0-9][A-Za-z0-9_.:-]*)\`?`, 'g');
  const matches = [...chapter.matchAll(pattern)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const code = normalizeIdentifier(match[1]);
    if (!looksLikeCode(code)) continue;
    const start = (match.index ?? 0) + match[0].length;
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? chapter.length) : chapter.length;
    const body = chapter.slice(start, end);
    const fields: Record<string, string> = {};
    for (const line of body.split(/\r?\n/).slice(0, 40)) {
      const field = line.match(/^\s*[-*]?\s*([^：:|]{2,24})\s*[：:]\s*(.+?)\s*$/);
      if (!field) continue;
      const labelText = field[1].replace(/^#+\s*/, '').trim();
      for (const [key, names] of Object.entries(aliases)) {
        if (names.some(name => labelText === name || labelText.includes(name))) {
          fields[key] = clean(field[2]);
          break;
        }
      }
    }
    mergeEntry(entries, { code, docRef: code, fields, line: 0 });
  }

  return { entries: [...entries.values()], invalidRows };
}

function listOf(value: string): string[] {
  const text = clean(value);
  if (!text || /^[-—–/]+$/.test(text)) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(item => clean(item)).filter(Boolean);
    } catch {
      // 非 JSON 单元格按普通分隔文本处理。
    }
  }
  return [
    ...new Set(
      text
        .split(/[、,，;；\n]+/)
        .map(item => normalizeIdentifier(item).replace(/^(?:table|field):/, ''))
        .filter(item => item && !/^(?:[-—–/]|无|空)$/.test(item))
    )
  ];
}

function firstQualifiedIdentifier(value: string): string {
  const matches = value.match(/[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)+/g);
  return matches?.[0] ? normalizeIdentifier(matches[0]) : '';
}

function splitTableAndFields(
  rawTable: string,
  rawTarget: string,
  rawFields: string,
  knownTables: string[]
): { table: string; fields: string[] } {
  let table = normalizeIdentifier(rawTable);
  let fields = listOf(rawFields).map(field => field.replace(/^.*\./, ''));
  const target = clean(rawTarget);

  if (!table) {
    const matchedKnown = knownTables.filter(candidate => target.includes(candidate)).sort((left, right) => right.length - left.length)[0];
    if (matchedKnown) {
      table = matchedKnown;
      if (!fields.length) {
        const remainder = target.slice(target.indexOf(matchedKnown) + matchedKnown.length).replace(/^\./, '');
        fields = listOf(remainder).map(field => field.replace(/^.*\./, ''));
      }
    } else {
      const qualified = firstQualifiedIdentifier(target);
      if (qualified) {
        const parts = qualified.split('.');
        if (parts.length >= 3) {
          table = parts.slice(0, 2).join('.');
          if (!fields.length) fields = [parts.slice(2).join('.')];
        } else {
          table = parts[0];
          if (!fields.length) fields = [parts.slice(1).join('.')];
        }
      } else {
        const first = normalizeIdentifier(target.split(/[\s、,，;；]/)[0] ?? '');
        if (looksLikeCode(first)) table = first;
      }
    }
  }

  if (table.includes('.') && fields.length === 0 && target.startsWith(`${table}.`)) {
    fields = listOf(target.slice(table.length + 1)).map(field => field.replace(/^.*\./, ''));
  }
  return { table, fields: [...new Set(fields.filter(Boolean))] };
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

function sourceOf(entry: Entry): { table: string; fields: string[]; assetIds: string[] } {
  const raw = entry.fields.source ?? '';
  const explicitTable = entry.fields.sourceTable ?? '';
  const table = normalizeIdentifier(explicitTable || firstQualifiedIdentifier(raw) || raw.split(/[\s（(、,，;；]/)[0] || '');
  return {
    table,
    fields: listOf(entry.fields.sourceFields),
    assetIds: listOf(entry.fields.assetId)
  };
}

function proposedIdOf(entry: Entry): string | undefined {
  const explicit = normalizeIdentifier(entry.fields.proposedId);
  if (explicit) return explicit;
  const identity = clean(entry.fields.identity);
  return /拟新增|proposed/i.test(identity) ? normalizeIdentifier(identity.split(/[\s（(]/)[0]) : undefined;
}

function isExisting(entry: Entry): boolean {
  if (/existing|已发布|已存在/i.test(entry.fields.status ?? '')) return true;
  const identity = clean(entry.fields.identity);
  return /^(?:metric|cleaning|cleaningVersion):/i.test(identity) && !/拟新增|proposed/i.test(identity);
}

function metricProposal(entry: Entry, sourceOfTruth: string): ProposalRecord {
  const source = sourceOf(entry);
  const metricCode = entry.stableCode ?? entry.code;
  const timeText = entry.fields.time ?? '';
  const timeField = normalizeIdentifier(firstQualifiedIdentifier(timeText).split('.').pop() || timeText.split(/[\s/／，,；;]/)[0]);
  const computationText = entry.fields.computation || entry.fields.caliber || '';
  const fn = computationText.match(/\b(SUM|COUNT|AVG|MAX|MIN)\s*\(/i)?.[1]?.toUpperCase();
  const computation: ProposalRecord = {
    kind: fn ? 'agg' : 'expr',
    ...(fn ? { fn } : {}),
    ...(computationText ? { formula: computationText } : {}),
    ...(entry.fields.filter ? { nullHandling: entry.fields.filter } : {}),
    ...(source.fields.length ? { operands: source.fields } : {})
  };
  return {
    docRef: entry.docRef,
    ...(proposedIdOf(entry) ? { proposedId: proposedIdOf(entry) } : {}),
    code: metricCode,
    ...(entry.fields.name ? { name: entry.fields.name } : {}),
    ...(entry.fields.caliber ? { caliber: entry.fields.caliber } : {}),
    computation,
    source,
    timeBinding: {
      ...(timeField && looksLikeCode(timeField) ? { eventTimeField: timeField } : {}),
      ...(entry.fields.grain ? { grain: entry.fields.grain } : {}),
      ...(entry.fields.time ? { timeText: entry.fields.time } : {})
    },
    ...(entry.fields.unit ? { unit: entry.fields.unit } : {}),
    ...(entry.fields.additivity ? { additivity: entry.fields.additivity } : {}),
    ...(entry.fields.refresh ? { refresh: entry.fields.refresh } : {}),
    ...(entry.fields.filter ? { filter: entry.fields.filter } : {}),
    ...(entry.fields.drill || entry.fields.dimensions ? { dimensions: listOf(entry.fields.drill || entry.fields.dimensions) } : {}),
    sourceOfTruth
  };
}

function parseParams(raw: string, code: string, errors: string[]): ProposalRecord {
  if (!raw) return {};
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as ProposalRecord;
    } catch {
      errors.push(`第 6 章规则 ${code} 的 params 不是合法 JSON，无法识别`);
      return {};
    }
  }
  return {};
}

function scopeOf(entry: Entry, fieldCount: number): string {
  const raw = clean(entry.fields.scope).toLowerCase();
  if (raw === 'row' || raw === '行' || raw === '行级') return 'row';
  if (raw === 'both' || raw === '行和字段' || raw === '行+字段') return 'both';
  if (raw === 'field' || raw === '字段' || raw === '字段级') return 'field';
  return fieldCount > 0 ? 'field' : 'row';
}

function idempotencyOf(raw: string): string | undefined {
  const value = clean(raw).toLowerCase();
  if (!value) return undefined;
  if (/pin|固定版本|需固定/.test(value)) return 'pin-required';
  if (/non|非幂等/.test(value)) return 'non-idempotent';
  if (/idempotent|幂等/.test(value)) return 'idempotent';
  return value;
}

function materializationOf(raw: string): string | undefined {
  const value = clean(raw).toLowerCase();
  if (!value) return undefined;
  if (/materialized|物化/.test(value) && !/逻辑|logical/.test(value)) return 'materialized';
  if (/logical|逻辑/.test(value)) return 'logical';
  return value;
}

function qualityKind(target: string, explicit: string): string {
  const raw = clean(explicit);
  if (raw) return raw;
  if (/^metric:/i.test(target)) return 'Metric';
  if (/\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(target) || /\.[A-Za-z_][A-Za-z0-9_]+$/.test(target)) {
    return 'SourceField';
  }
  return 'SourceEntity';
}

function severityOf(raw: string): string {
  const value = clean(raw);
  const normalized = value.toUpperCase();
  if (/^P[0-2]$/.test(normalized)) return normalized;
  if (/阻断|错误|严重|CRITICAL|ERROR/.test(value)) return 'P0';
  if (/告警|警告|WARN/.test(value)) return 'P1';
  if (/提示|INFO/.test(value)) return 'P2';
  return value;
}

const QUESTION_CATEGORY: Array<{ pattern: RegExp; value: string }> = [
  { pattern: /口径|caliber/i, value: 'caliber' },
  { pattern: /可得|data-availability/i, value: 'data-availability' },
  { pattern: /质量|data-quality/i, value: 'data-quality' },
  { pattern: /来源|归因|source-attribution/i, value: 'source-attribution' },
  { pattern: /范围|交付|scope/i, value: 'scope' },
  { pattern: /时效|SLA/i, value: 'sla' },
  { pattern: /权限|脱敏|compliance/i, value: 'permission-compliance' },
  { pattern: /技术|technical/i, value: 'technical' }
];

function questionCategory(raw: string): string {
  for (const item of QUESTION_CATEGORY) if (item.pattern.test(raw)) return item.value;
  return 'other';
}

function parseQuestions(chapter: string | undefined): { questions: ProposalRecord[]; warnings: string[] } {
  if (!chapter) return { questions: [], warnings: [] };
  const questions = new Map<string, ProposalRecord>();
  const warnings: string[] = [];
  let headingCategory = '';

  const add = (code: string, text: string, category: string, status = 'open', affectsText = ''): void => {
    if (!looksLikeCode(code)) return;
    if (questions.has(code)) return;
    const blocking = /【?阻断】?|blocking\s*[=:：]\s*true/i.test(text);
    const affects = listOf(affectsText || (text.match(/影响\s*[：:]\s*([^；;。]+)/)?.[1] ?? ''));
    const question = text
      .replace(/^[-*]\s*/, '')
      .replace(new RegExp(`^(?:\\*\\*)?${code}(?:\\*\\*)?\\s*`, 'i'), '')
      .replace(/【阻断】|【非阻断】/g, '')
      .replace(/；?\s*影响\s*[：:][^；;]*/g, '')
      .replace(/；?\s*状态\s*[：:][^；;]*/g, '')
      .trim();
    questions.set(code, {
      docRef: code,
      question: question || text,
      category: questionCategory(category),
      blocking,
      affects,
      status: status || 'open',
      sourceOfTruth: DEFAULT_REQUIREMENT_SOURCE
    });
    if (!category) warnings.push(`第 1 章问题 ${code} 未提供分类，按 other 提交`);
  };

  for (const line of chapter.split(/\r?\n/)) {
    const heading = line.match(/^###\s+(.+)$/);
    if (heading) {
      headingCategory = heading[1];
      continue;
    }
    if (!/^\s*[-*]\s+/.test(line)) continue;
    const match = line.match(/(?:Q|S)[-_]?\d{1,4}/i);
    if (!match) continue;
    const status = line.match(/状态\s*[：:]\s*([A-Za-z_-]+)/)?.[1] ?? 'open';
    const affects = line.match(/影响\s*[：:]\s*([^；;。]+)/)?.[1] ?? '';
    add(normalizeIdentifier(match[0]), line.slice((match.index ?? 0) + match[0].length), headingCategory, status, affects);
  }

  for (const table of parseMarkdownTables(chapter)) {
    const codeIndex = findColumn(table.header, ['问题编号', '编号', 'Q编号', 'ID']);
    const questionIndex = findColumn(table.header, ['待确认问题', '问题', '问题描述', 'question']);
    if (codeIndex < 0 || questionIndex < 0) continue;
    const categoryIndex = findColumn(table.header, ['分类', '类别', 'category']);
    const blockingIndex = findColumn(table.header, ['是否阻断', '阻断', 'blocking']);
    const affectsIndex = findColumn(table.header, ['影响', '影响范围', 'affects']);
    const statusIndex = findColumn(table.header, ['状态', 'status']);
    for (const row of table.rows) {
      const code = normalizeIdentifier(row.cells[codeIndex] ?? '');
      if (!looksLikeCode(code)) continue;
      const category = categoryIndex >= 0 ? row.cells[categoryIndex] : headingCategory;
      const blockingText = blockingIndex >= 0 ? row.cells[blockingIndex] : '';
      const status = statusIndex >= 0 ? row.cells[statusIndex] || 'open' : 'open';
      const affects = affectsIndex >= 0 ? row.cells[affectsIndex] : '';
      add(code, row.cells[questionIndex], category, status, affects);
      if (blockingIndex >= 0 && /是|true|阻断/i.test(blockingText)) {
        const item = questions.get(code);
        if (item) item.blocking = true;
      }
    }
  }

  return { questions: [...questions.values()], warnings };
}

export function extractSpecHash(document: string): string | undefined {
  const raw = document.match(/specHash\s*[=:：]\s*`?((?:sha256:)?[a-f0-9]{64})/i)?.[1];
  return raw ? normalizeContentHash(raw) : undefined;
}

/** 从相对/绝对路径取 docName（去 .md）；纯字符串实现，浏览器与 Node 均可调用。 */
export function docNameFromPath(path: string): string | undefined {
  const base = clean(path.split(/[?#]/)[0].split(/[/\\]/).pop()).replace(/\.md$/i, '');
  return base || undefined;
}

export function extractDocVersion(document: string): string | undefined {
  const raw = document.match(/(?:docVersion|文档版本)\s*[=:：]\s*`?([A-Za-z0-9_.-]+)/i)?.[1];
  return raw ? clean(raw) : undefined;
}

/** 统一为旧 req-push 的 sha256:<hex> 形态；已有前缀不重复添加。 */
export function normalizeContentHash(value: string | undefined): string | undefined {
  const hash = clean(value);
  if (!hash) return undefined;
  return /^[a-f0-9]{64}$/i.test(hash) ? `sha256:${hash.toLowerCase()}` : hash;
}

/** 浏览器/WebCrypto SHA-256；不可用时由调用方决定省略并报告，不使用 Node crypto。 */
export async function sha256Hex(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('当前环境不支持 WebCrypto SHA-256');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 从第 5/6/7 章和第 1 章构造三通道提案。
 * 默认不把“没有任何清洗/质检条目”当成结构错误；定稿结构门禁由主线负责。
 */
export function parseRequirementProposals(document: string, options: { sourceOfTruth?: string } = {}): ParsedRequirementProposals {
  const warnings: string[] = [];
  const errors: string[] = [];
  const sourceOfTruth = options.sourceOfTruth ?? DEFAULT_REQUIREMENT_SOURCE;
  if (!document.trim()) {
    return {
      proposals: {},
      warnings,
      errors: ['需求文档为空，禁止提交'],
      counts: { metrics: 0, cleaningRules: 0, qualityRules: 0, openQuestions: 0 }
    };
  }

  const chapters = chapterSlices(document);
  const metricParsed = parseChapterEntries(chapters.get(5), 'metric');
  const cleaningParsed = parseChapterEntries(chapters.get(6), 'cleaning');
  const qualityParsed = parseChapterEntries(chapters.get(7), 'quality');
  for (const [chapter, parsed] of [
    [5, metricParsed],
    [6, cleaningParsed],
    [7, qualityParsed]
  ] as const) {
    for (const invalid of parsed.invalidRows) {
      errors.push(`第 ${chapter} 章存在无法识别的条目：${invalid.reason}`);
    }
  }
  const metricEntries = metricParsed.entries.filter(entry => !isExisting(entry));
  const cleaningEntries = cleaningParsed.entries.filter(entry => !isExisting(entry));
  const qualityEntries = qualityParsed.entries;

  const knownTables = [
    ...new Set([
      ...metricEntries.map(entry => sourceOf(entry).table).filter(Boolean),
      ...cleaningEntries.map(entry => normalizeIdentifier(entry.fields.sourceTable)).filter(Boolean)
    ])
  ];

  const metrics: ProposalRecord[] = [];
  for (const entry of metricEntries) {
    const missing = [
      !entry.fields.name ? '指标名称' : '',
      !entry.fields.caliber ? '计算口径' : '',
      !sourceOf(entry).table ? '数据来源表' : ''
    ].filter(Boolean);
    if (missing.length) {
      errors.push(`第 5 章指标 ${entry.code} 缺少 ${missing.join('、')}，无法构造完整提案`);
      continue;
    }
    metrics.push(metricProposal(entry, sourceOfTruth));
    if (!entry.fields.additivity) warnings.push(`指标 ${entry.code} 未提供可加性，已省略该字段，需后端确认默认口径`);
    if (!entry.fields.refresh) warnings.push(`指标 ${entry.code} 未提供更新频率，已省略该字段`);
  }

  interface CleaningGroup {
    sourceTable: string;
    rulesetCode: string;
    cleaningVersion: string;
    rules: ProposalRecord[];
  }
  const groups = new Map<string, CleaningGroup>();
  const rulesetByTable = new Map<string, string>();
  const versionByTable = new Map<string, string>();

  for (const entry of cleaningEntries) {
    const hasExplicitSource = Boolean(normalizeIdentifier(entry.fields.sourceTable));
    // 没有独立来源表列时，不得把目标表先截断成库名再当来源；直接回退 target。
    const source = hasExplicitSource
      ? splitTableAndFields(
          entry.fields.sourceTable,
          entry.fields.targetTable ?? entry.fields.target,
          entry.fields.sourceFields,
          knownTables,
        )
      : { table: '', fields: [] };
    // target 保留规则实际作用的目标表/字段；没有独立目标表列时兼容旧文档，
    // 继续从“目标”列解析。规则集分组始终使用来源表，缺失时才回退目标表。
    const target = splitTableAndFields(
      entry.fields.targetTable,
      entry.fields.target,
      entry.fields.targetFields ?? entry.fields.sourceFields,
      knownTables,
    );
    const sourceTable = source.table || target.table;
    const targetTable = target.table || sourceTable;
    const fields = target.fields.length > 0 ? target.fields : source.fields;
    if (!sourceTable || !entry.fields.phase || !entry.fields.action) {
      errors.push(`第 6 章清洗规则 ${entry.code} 无法识别：必须提供阶段、动作和来源/目标表`);
      continue;
    }
    const explicitRuleset = clean(entry.fields.rulesetCode);
    const previousRuleset = rulesetByTable.get(sourceTable);
    if (explicitRuleset) {
      if (previousRuleset && previousRuleset !== explicitRuleset) {
        errors.push(`来源表 ${sourceTable} 同时出现 rulesetCode=${previousRuleset} 与 ${explicitRuleset}；同表必须共用一个规则集编码`);
        continue;
      }
      rulesetByTable.set(sourceTable, explicitRuleset);
    }
    const explicitVersion = clean(entry.fields.cleaningVersion);
    const previousVersion = versionByTable.get(sourceTable);
    if (explicitVersion) {
      if (previousVersion && previousVersion !== explicitVersion) {
        errors.push(`来源表 ${sourceTable} 同时出现 cleaningVersion=${previousVersion} 与 ${explicitVersion}`);
        continue;
      }
      versionByTable.set(sourceTable, explicitVersion);
    }
    const params = parseParams(entry.fields.params, entry.code, errors);
    const scope = scopeOf(entry, fields.length);
    const idempotency = idempotencyOf(entry.fields.idempotency);
    const materialization = materializationOf(entry.fields.materialization);
    // 先记录待生成规则；所有行扫描完、组级 ruleset/version 确定后统一生成。
    const pendingRule = { entry, table: targetTable, fields, params, scope, idempotency, materialization };
    if (!idempotency) warnings.push(`清洗规则 ${entry.code} 未提供幂等性，已省略该字段`);
    if (!materialization) warnings.push(`清洗规则 ${entry.code} 未提供物化方式，已省略该字段`);

    const groupKey = sourceTable;
    const group = groups.get(groupKey) ?? {
      sourceTable,
      rulesetCode: '',
      cleaningVersion: DEFAULT_CLEANING_VERSION,
      rules: []
    };
    group.rules.push(pendingRule as unknown as ProposalRecord);
    groups.set(groupKey, group);
  }

  const cleaningVersions = [...groups.values()].map(group => {
    const rulesetCode = rulesetByTable.get(group.sourceTable) ?? defaultRulesetCode(group.sourceTable);
    const cleaningVersion = versionByTable.get(group.sourceTable) ?? DEFAULT_CLEANING_VERSION;
    const rules = group.rules.map((raw) => {
      const pending = raw as unknown as {
        entry: Entry;
        table: string;
        fields: string[];
        params: ProposalRecord;
        scope: string;
        idempotency?: string;
        materialization?: string;
      };
      const entry = pending.entry;
      return {
        docRef: entry.docRef,
        ...(proposedIdOf(entry) ? { proposedId: proposedIdOf(entry) } : {}),
        ruleCode: entry.code,
        phase: entry.fields.phase,
        action: entry.fields.action,
        target: { table: pending.table, fields: pending.fields, assetIds: listOf(entry.fields.assetId) },
        scope: pending.scope,
        params: {
          ...pending.params,
          rulesetCode,
          cleaningVersion,
          ...(entry.fields.expression ? { expression: entry.fields.expression } : {}),
          ...(entry.fields.exception ? { exceptionHandling: entry.fields.exception } : {}),
          ...(entry.fields.priority ? { priority: entry.fields.priority } : {}),
          ...(entry.fields.effectiveVersion ? { effectiveVersion: entry.fields.effectiveVersion } : {})
        },
        ...(pending.idempotency ? { idempotency: pending.idempotency } : {}),
        ...(pending.materialization ? { materialization: pending.materialization } : {})
      };
    });
    return { ...group, rules, rulesetCode, cleaningVersion };
  });

  const qualityRules: ProposalRecord[] = [];
  for (const entry of qualityEntries) {
    if (!entry.fields.type || !entry.fields.target) {
      errors.push(`第 7 章质检规则 ${entry.code} 缺少规则类型或目标，无法构造完整提案`);
      continue;
    }
    const target = entry.fields.target;
    qualityRules.push({
      docRef: entry.docRef,
      ...(proposedIdOf(entry) ? { proposedId: proposedIdOf(entry) } : {}),
      ruleType: entry.fields.type,
      targets: [
        {
          kind: qualityKind(target, entry.fields.targetKind),
          ...(entry.fields.identity && /^(?:table|field|metric|quality):/i.test(entry.fields.identity)
            ? { assetId: entry.fields.identity }
            : { ref: target })
        }
      ],
      severity: severityOf(entry.fields.severity),
      ...(entry.fields.expression ? { expression: entry.fields.expression } : {}),
      ...(entry.fields.threshold ? { threshold: entry.fields.threshold } : {}),
      ...(entry.fields.remediation ? { remediation: entry.fields.remediation } : {}),
      ...(entry.fields.trigger ? { trigger: entry.fields.trigger } : {}),
      sourceOfTruth
    });
    if (!entry.fields.trigger) warnings.push(`质检规则 ${entry.code} 未提供触发方式，已省略该字段`);
  }

  const questionResult = parseQuestions(chapters.get(1));
  warnings.push(...questionResult.warnings);
  const proposals: RequirementProposals = {
    ...(metrics.length ? { metric: { metrics } } : {}),
    ...(cleaningVersions.length ? { cleaning: { cleaningVersions } } : {}),
    ...(qualityRules.length || questionResult.questions.length
      ? { governance: { qualityRules, openQuestions: questionResult.questions } }
      : {})
  };

  return {
    proposals,
    warnings: [...new Set(warnings)],
    errors: [...new Set(errors)],
    counts: {
      metrics: metrics.length,
      cleaningRules: cleaningVersions.reduce((sum, group) => sum + group.rules.length, 0),
      qualityRules: qualityRules.length,
      openQuestions: questionResult.questions.length
    },
    specHash: extractSpecHash(document),
    docVersion: extractDocVersion(document)
  };
}

/** 构造 agent 与宿主共用的创建需求请求体；不会用标题冒充 docName，也不会编造 docVersion。 */
export function buildRequirementSubmission<T extends RequirementSubmissionPayload>(
  input: T & { requireCleaning?: boolean }
): BuildSubmissionOutcome<T> {
  const {
    document,
    proposals: explicitProposals,
    source,
    projectName,
    docName,
    docVersion,
    docHash,
    specHash,
    requireCleaning,
    ...rest
  } = input;
  const parsed = parseRequirementProposals(document);
  const errors = [...parsed.errors];
  const warnings = [...parsed.warnings];
  if (requireCleaning && parsed?.counts.cleaningRules === 0) {
    errors.push('未解析到任何清洗规则，不能提交需求提案');
  }
  if (errors.length) {
    return {
      ok: false,
      code: 'E_REQUIREMENT_DOC_INVALID',
      message: errors.slice(0, 6).join('；'),
      errors,
      warnings
    };
  }

  const effectiveDocVersion = docVersion ?? parsed.docVersion;
  const effectiveSpecHash = specHash ?? parsed.specHash;
  if (!specHash && parsed.specHash) {
    warnings.push('specHash 取自文档头声明，当前纯文本路径无法重新计算规范 spec，需后端/定稿证据复核');
  }
  const missingIdempotency: string[] = [];
  if (!clean(projectName)) missingIdempotency.push('projectName');
  if (!clean(docName)) missingIdempotency.push('docName');
  if (!clean(effectiveDocVersion)) missingIdempotency.push('docVersion');
  if (missingIdempotency.length) {
    warnings.push(`缺少可用幂等元数据 ${missingIdempotency.join('、')}，对应字段已省略；未使用标题或 specVersion 冒充`);
  }

  const payload = {
    ...(rest as T),
    title: input.title,
    document,
    ...(explicitProposals !== undefined
      ? { proposals: explicitProposals }
      : Object.keys(parsed.proposals).length > 0
        ? { proposals: parsed.proposals }
        : {}),
    source: clean(source) || DEFAULT_REQUIREMENT_SOURCE,
    ...(clean(projectName) ? { projectName: clean(projectName) } : {}),
    ...(clean(docName) ? { docName: clean(docName) } : {}),
    ...(clean(effectiveDocVersion) ? { docVersion: clean(effectiveDocVersion) } : {}),
    ...(normalizeContentHash(docHash) ? { docHash: normalizeContentHash(docHash) } : {}),
    ...(normalizeContentHash(effectiveSpecHash) ? { specHash: normalizeContentHash(effectiveSpecHash) } : {})
  } as T;

  return { ok: true, payload, warnings: [...new Set(warnings)], parsed };
}

/** 无固定章节的旧调用仍按 title/document 透传；需求文档则自动生成 proposals。 */
export function prepareRequirementCreatePayload<T extends RequirementSubmissionPayload>(input: T): BuildSubmissionOutcome<T> {
  const recognizedDocument = /^##\s*[1-9]\./m.test(input.document);
  if (!input.document.trim() || recognizedDocument || input.proposals !== undefined || input.source) {
    return buildRequirementSubmission(input);
  }
  return { ok: true, payload: input, warnings: [] };
}

export interface RequirementOutcomeNotice {
  status: string;
  statusLabel: string;
  requirementId?: number;
  approvalIds: number[];
  rejected: string[];
  warnings: string[];
  approvalPending: boolean;
  published: boolean;
  message: string;
}

interface OutcomeRequirement {
  id?: number;
  title?: string;
  status?: string | null;
  artifactApprovals?: number[] | null;
  directOutcome?: {
    written?: string[];
    rejected?: string[];
    approvalIds?: number[];
    warnings?: unknown[];
    findings?: Array<{ channel?: string; code?: string; message?: string; severity?: string } | string>;
  } | null;
  generateNote?: string | null;
  errorMessage?: string | null;
}

export function requirementStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case 'generating':
      return '生成中';
    case 'generated':
      return '已生成待签核提案';
    case 'approval-pending':
      return '审批中（尚未发布）';
    case 'rejected':
      return '提案被拒绝';
    case 'failed':
      return '生成失败';
    case 'applied':
      return '已生效';
    case 'published':
      return '已发布';
    case 'closed':
      return '已关闭';
    default:
      return status?.trim() ? status : '未知状态';
  }
}

/** 只根据后端明确状态宣称发布；approval ids / written 均只代表受理或待审批。 */
export function inspectRequirementOutcome(
  requirement: OutcomeRequirement | null | undefined,
  parseWarnings: string[] = []
): RequirementOutcomeNotice {
  const status = String(requirement?.status ?? '');
  const outcome = requirement?.directOutcome;
  const approvalIds = [
    ...new Set([...(requirement?.artifactApprovals ?? []), ...(outcome?.approvalIds ?? [])].filter(id => Number.isFinite(id)))
  ];
  const findings = outcome?.findings ?? [];
  const findingMessages = findings
    .map(finding => {
      if (typeof finding === 'string') return finding;
      return [finding.channel, finding.code, finding.message].filter(Boolean).join(': ');
    })
    .filter(Boolean);
  const rejected = new Set((outcome?.rejected ?? []).filter(Boolean));
  for (const finding of findings) {
    if (typeof finding !== 'string' && finding.channel && /error|reject/i.test(String(finding.code ?? ''))) {
      rejected.add(finding.channel);
    }
  }
  const rejectedChannels = [...rejected];
  const directWarnings = (outcome?.warnings ?? [])
    .map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        return String(record.message ?? record.code ?? JSON.stringify(item));
      }
      return String(item);
    })
    .filter(Boolean);
  const warnings = [...new Set([...parseWarnings, ...directWarnings, ...findingMessages])];
  const approvalPending = status === 'approval-pending' || (approvalIds.length > 0 && !['published', 'applied'].includes(status));
  const published = status === 'published' || status === 'applied';
  const statusLabel = requirementStatusLabel(status);
  const parts = [`需求 #${requirement?.id ?? '?'}：${statusLabel}`];
  if (approvalPending) parts.push(`已有 ${approvalIds.length || '若干'} 个审批工件等待签核，尚未发布`);
  if (rejectedChannels.length) parts.push(`被拒通道：${rejectedChannels.join('、')}`);
  if (warnings.length) parts.push(`warnings：${warnings.join('；')}`);
  return {
    status,
    statusLabel,
    requirementId: requirement?.id,
    approvalIds,
    rejected: rejectedChannels,
    warnings,
    approvalPending,
    published,
    message: parts.join('；')
  };
}
