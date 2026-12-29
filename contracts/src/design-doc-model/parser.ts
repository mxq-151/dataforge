/**
 * 设计文档 Markdown 反解析器：merged-v2 文档 → DesignDocModel 内存视图（纯函数，无 Node API）。
 *
 * 与 projector.ts 互为镜像：规范投影文档满足 projectDesignDocModel(parse(doc).model, doc) === doc。
 * 除精确空占位符外，任何无法解析的内容都产出带 section/line 的解析诊断（不静默丢弃、不抛异常）。
 *
 * 2.8 物理实现映射只解析文档持久字段（2.8.1 清洗：ruleCode / sourceTable / targetTable /
 * action / target / version / params；2.8.2 质检：ruleCode / ruleType / targetTable / targetField /
 * params；2.8.3 指标时间绑定：metricCode / field / grain / role / timezone / alignment /
 * requiredFilter / remark），业务与层信息由 `hydrateDesignMappingDerivations` 从 2.1/2.3/2.4
 * 回填为内存派生字段（不落文档）。
 */
import type {
  DesignDocItem,
  DesignDocModel,
  DesignDocOpenQuestion,
  WarehouseDesignCleaningMapping,
  WarehouseDesignFieldAlias,
  WarehouseDesignFieldHierarchy,
  WarehouseDesignGrainVocabulary,
  WarehouseDesignLayer,
  WarehouseDesignMetricDrill,
  WarehouseDesignMetricTimeBinding,
  WarehouseDesignQualityMapping,
  WarehouseDesignTableMapping,
  WarehouseDesignTableRelation,
  WarehouseDesignValueDomain,
  WarehouseDesignValueDomainValue,
} from './types';
import { DESIGN_DOC_SCHEMA_VERSION } from './types';
import { WAREHOUSE_LAYER_ORDER } from './layers';
import {
  LEGACY_MERGED_DOCUMENT_MARKER,
  MERGED_DOCUMENT_PARTS,
  type MergedDocumentSection,
} from './outline';
import { isLegacyMergedLayoutDocument, isMergedDesignDoc } from './projector';
import {
  WAREHOUSE_DESIGN_TABLE_SPECS,
  displayFieldReference,
  formatMetricWindowSpec,
  isCanonicalSourceFieldId,
  isThreePartFieldReference,
  normalizeDesignTableName,
  normalizeMetricDerivation,
  normalizeValueDomainName,
  parseDesignCellList,
  parseMetricWindowSpecField,
  parseSourceFieldId,
  parseTableReference,
  resolveMetricSourceSpec,
  toCanonicalSourceFieldId,
  validateMetricSourceTable,
} from './design-spec';
import { normalizeCleaningAction, normalizeQualityRuleType } from './record-gate';
import { warehouseDesignGrainVocabularySchema } from './schema';

// ── 解析诊断码 ──────────────────────────────────────────────────────

export const E_DESIGN_DOC_LAYOUT_LEGACY = 'E_DESIGN_DOC_LAYOUT_LEGACY';
export const E_DESIGN_DOC_LAYOUT_UNKNOWN = 'E_DESIGN_DOC_LAYOUT_UNKNOWN';
export const E_DESIGN_DOC_SECTION_MISSING = 'E_DESIGN_DOC_SECTION_MISSING';
export const E_DESIGN_DOC_SECTION_UNKNOWN = 'E_DESIGN_DOC_SECTION_UNKNOWN';
export const E_DESIGN_DOC_SECTION_TITLE_MISMATCH = 'E_DESIGN_DOC_SECTION_TITLE_MISMATCH';
export const E_DESIGN_DOC_TABLE_HEADER_INVALID = 'E_DESIGN_DOC_TABLE_HEADER_INVALID';
export const E_DESIGN_DOC_TABLE_ROW_INVALID = 'E_DESIGN_DOC_TABLE_ROW_INVALID';
export const E_DESIGN_DOC_CELL_INVALID = 'E_DESIGN_DOC_CELL_INVALID';
export const E_DESIGN_DOC_ENTRY_INVALID = 'E_DESIGN_DOC_ENTRY_INVALID';
export const E_DESIGN_DOC_DUPLICATE = 'E_DESIGN_DOC_DUPLICATE';
export const E_DESIGN_DOC_MAPPING_DUPLICATE = 'E_DESIGN_DOC_MAPPING_DUPLICATE';
export const E_DESIGN_DOC_MAPPING_UNKNOWN_RULE = 'E_DESIGN_DOC_MAPPING_UNKNOWN_RULE';
export const E_DESIGN_DOC_GRAIN_VOCAB_INVALID = 'E_DESIGN_DOC_GRAIN_VOCAB_INVALID';

export interface DesignDocParseIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  section?: string;
  line?: number;
  field?: string;
}

export interface ParsedDesignDoc {
  layout: 'merged-v2' | 'legacy' | 'unknown';
  model: DesignDocModel;
  issues: DesignDocParseIssue[];
}

interface LineInfo {
  text: string;
  /** 1 基行号。 */
  no: number;
}

interface RawSection {
  no: string;
  title: string;
  line: number;
  body: LineInfo[];
}

interface HeadingBlock {
  title: string;
  line: number;
  lines: LineInfo[];
}

interface RawTable {
  header: string[];
  headerLine: number;
  rows: Array<{ cells: string[]; line: number }>;
}

interface RowEntry {
  get: (key: string) => string;
  line: number;
  extended?: boolean;
}

interface IssueLocation {
  section?: string;
  line?: number;
  field?: string;
}

function pushIssue(
  issues: DesignDocParseIssue[],
  code: string,
  severity: 'error' | 'warning',
  message: string,
  location: IssueLocation = {},
): void {
  issues.push({
    code,
    severity,
    message,
    ...(location.section !== undefined ? { section: location.section } : {}),
    ...(location.line !== undefined ? { line: location.line } : {}),
    ...(location.field !== undefined ? { field: location.field } : {}),
  });
}

function emptyDesignDocModel(): DesignDocModel {
  return {
    schemaVersion: DESIGN_DOC_SCHEMA_VERSION,
    indicators: [],
    cleaningRules: [],
    qualityRules: [],
    acceptanceItems: [],
    deliveryObjects: [],
    openQuestions: [],
    design: {
      layers: [],
      tableMappings: [],
      cleaningMappings: [],
      qualityMappings: [],
      valueDomains: [],
      metricDrills: [],
      fieldHierarchies: [],
      fieldAliases: [],
    },
  };
}

// ── 文档布局识别 ────────────────────────────────────────────────────

function lineOfMatch(document: string, regex: RegExp): number | undefined {
  const match = regex.exec(document);
  if (!match || match.index === undefined) return undefined;
  return document.slice(0, match.index).split(/\r?\n/).length;
}

function detectLegacyLayout(document: string): { line?: number } | null {
  if (document.includes(LEGACY_MERGED_DOCUMENT_MARKER)) {
    const line = lineOfMatch(document, /^.*DATAFORGE_DOC_FORMAT:\s*merged-v1.*$/m) ?? 1;
    return { line };
  }
  const legacyHeading = /^###[ \t]+1\.(?:4[ \t]+指标定义|10[ \t]+待确认问题索引)[ \t]*$/m;
  if (legacyHeading.test(document) || isLegacyMergedLayoutDocument(document)) {
    return { line: lineOfMatch(document, legacyHeading) ?? 1 };
  }
  const nineChapter = /^##[ \t]+5\.[ \t]*指标定义[ \t]*$/m;
  if (nineChapter.test(document)) {
    return { line: lineOfMatch(document, nineChapter) ?? 1 };
  }
  const nineInfo = /^##[ \t]+1\.[ \t]*文档信息[ \t]*$/m;
  if (nineInfo.test(document) && /^##[ \t]+9\./m.test(document)) {
    return { line: lineOfMatch(document, nineInfo) ?? 1 };
  }
  return null;
}

// ── 行 / 章节 / 表格切分 ────────────────────────────────────────────

function splitDocumentSections(lines: LineInfo[]): RawSection[] {
  const marks: Array<{ index: number; no: string; title: string }> = [];
  const partMarks: number[] = [];
  lines.forEach((line, index) => {
    if (/^##[ \t]/.test(line.text)) partMarks.push(index);
    const match = /^###[ \t]+(\d+)\.(\d+)[ \t]*(.*)$/.exec(line.text);
    if (match) {
      marks.push({ index, no: `${match[1]}.${match[2]}`, title: (match[3] ?? '').trim() });
    }
  });
  return marks.map((mark, index) => {
    const nextSection = index + 1 < marks.length ? marks[index + 1]!.index : lines.length;
    const nextPart = partMarks.find(partIndex => partIndex > mark.index) ?? lines.length;
    const end = Math.min(nextSection, nextPart);
    return {
      no: mark.no,
      title: mark.title,
      line: lines[mark.index]!.no,
      body: lines.slice(mark.index + 1, end),
    };
  });
}

function splitH4Blocks(lines: LineInfo[]): { intro: LineInfo[]; blocks: HeadingBlock[] } {
  const marks: Array<{ index: number; title: string }> = [];
  lines.forEach((line, index) => {
    const match = /^####[ \t]+(.+?)[ \t]*$/.exec(line.text);
    if (match) marks.push({ index, title: match[1]!.trim() });
  });
  if (marks.length === 0) return { intro: lines, blocks: [] };
  return {
    intro: lines.slice(0, marks[0]!.index),
    blocks: marks.map((mark, index) => ({
      title: mark.title,
      line: lines[mark.index]!.no,
      lines: lines.slice(mark.index + 1, index + 1 < marks.length ? marks[index + 1]!.index : lines.length),
    })),
  };
}

function normalizeCellText(raw: string): string {
  return raw.trim().replace(/<br\s*\/?>/gi, '\n');
}

/** 表格行切分：转义 `\|` 不切分（还原为 `|`），`<br>` 还原为换行，单元格去首尾空白。 */
function splitRowCells(rawLine: string): string[] {
  let line = rawLine.trim();
  if (line.startsWith('|')) line = line.slice(1);
  if (line.endsWith('|')) {
    let backslashes = 0;
    for (let index = line.length - 2; index >= 0 && line[index] === '\\'; index -= 1) backslashes += 1;
    if (backslashes % 2 === 0) line = line.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index]!;
    if (ch === '\\' && line[index + 1] === '|') {
      current += '|';
      index += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(normalizeCellText(current));
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(normalizeCellText(current));
  return cells;
}

function isSeparatorRow(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('|')) return false;
  const cells = splitRowCells(trimmed);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

function extractTables(lines: LineInfo[]): { tables: RawTable[]; consumed: Set<number> } {
  const tables: RawTable[] = [];
  const consumed = new Set<number>();
  let index = 0;
  while (index < lines.length - 1) {
    if (lines[index]!.text.trim().startsWith('|') && isSeparatorRow(lines[index + 1]!.text)) {
      const header = splitRowCells(lines[index]!.text);
      const headerLine = lines[index]!.no;
      const rows: RawTable['rows'] = [];
      consumed.add(index);
      consumed.add(index + 1);
      let cursor = index + 2;
      while (cursor < lines.length && lines[cursor]!.text.trim().startsWith('|')) {
        rows.push({ cells: splitRowCells(lines[cursor]!.text), line: lines[cursor]!.no });
        consumed.add(cursor);
        cursor += 1;
      }
      tables.push({ header, headerLine, rows });
      index = cursor;
      continue;
    }
    index += 1;
  }
  return { tables, consumed };
}

function reportUnexpectedLines(
  lines: LineInfo[],
  consumed: Set<number>,
  section: string,
  issues: DesignDocParseIssue[],
): void {
  lines.forEach((line, index) => {
    if (consumed.has(index)) return;
    const text = line.text.trim();
    if (!text) return;
    pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `${section} 存在无法解析的文本行：${text}`, {
      section,
      line: line.no,
    });
  });
}

// ── 表格规范 ────────────────────────────────────────────────────────

function specOf(id: string) {
  return WAREHOUSE_DESIGN_TABLE_SPECS.find(item => item.id === id);
}

function specLabels(id: string, includeExtension = false): string[] {
  const spec = specOf(id);
  if (!spec) return [];
  const columns = [...spec.columns, ...(includeExtension ? (spec.extensionColumns ?? []) : [])];
  return columns.map(column => column.label);
}

function columnIndex(id: string): Map<string, number> {
  const spec = specOf(id);
  const map = new Map<string, number>();
  if (!spec) return map;
  [...spec.columns, ...(spec.extensionColumns ?? [])].forEach((column, index) => {
    if (!map.has(column.key)) map.set(column.key, index);
  });
  return map;
}

function sameLabels(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((label, index) => label === right[index]);
}

function rowGetter(cells: string[], index: Map<string, number>): (key: string) => string {
  return (key: string): string => {
    const position = index.get(key);
    return position === undefined ? '' : String(cells[position] ?? '');
  };
}

function bodyTrimmed(raw: RawSection): string {
  return raw.body.map(line => line.text).join('\n').trim();
}

/** 单表托管章节（2.2~2.7）：空占位符返回空；否则按 spec 校验列头/列数并返回行。 */
function collectSpecRows(
  raw: RawSection,
  specId: string,
  options: { allowExtension?: boolean; placeholder: string },
  issues: DesignDocParseIssue[],
): RowEntry[] {
  if (bodyTrimmed(raw) === options.placeholder) return [];
  const { tables, consumed } = extractTables(raw.body);
  if (tables.length === 0) {
    pushIssue(issues, E_DESIGN_DOC_TABLE_HEADER_INVALID, 'error', `${raw.no} 缺少规范表格（或空占位 ${options.placeholder}）`, {
      section: raw.no,
      line: raw.body.find(line => line.text.trim())?.no ?? raw.line,
    });
    return [];
  }
  reportUnexpectedLines(raw.body, consumed, raw.no, issues);
  const base = specLabels(specId, false);
  const extended = options.allowExtension ? specLabels(specId, true) : base;
  const index = columnIndex(specId);
  const entries: RowEntry[] = [];
  for (const table of tables) {
    const isBase = sameLabels(table.header, base);
    const isExtended = Boolean(options.allowExtension) && !isBase && sameLabels(table.header, extended);
    if (!isBase && !isExtended) {
      const extra = options.allowExtension
        ? `（或扩展列 ${extended.slice(base.length).join(' | ')}）`
        : '';
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        `${raw.no} 表格列头不符合规范：期望 ${base.join(' | ')}${extra}；实际 ${table.header.join(' | ')}`,
        { section: raw.no, line: table.headerLine },
      );
      continue;
    }
    const columnCount = isExtended ? extended.length : base.length;
    for (const row of table.rows) {
      if (row.cells.length !== columnCount) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_ROW_INVALID,
          'error',
          `${raw.no} 表格行列数不符：期望 ${columnCount} 列，实际 ${row.cells.length} 列`,
          { section: raw.no, line: row.line },
        );
        continue;
      }
      entries.push({ get: rowGetter(row.cells, index), line: row.line, extended: isExtended });
    }
  }
  return entries;
}

// ── 1.4 / 1.5 条目块 ────────────────────────────────────────────────

const USAGE_ATTRIBUTE_KEYS = ['粒度', '承载指标', '面向', '场景'] as const;
const USAGE_ATTRIBUTE_FIELD_KEYS: Record<string, string> = {
  粒度: 'grain',
  承载指标: 'materializes',
  面向: 'audience',
  场景: 'scene',
};

function fullWidthParensBalanced(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '（') depth += 1;
    else if (ch === '）') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function parseUsageRemainder(
  remainder: string,
  line: number,
  issues: DesignDocParseIssue[],
): { name: string; fields: Record<string, string> } | null {
  if (!fullWidthParensBalanced(remainder)) {
    pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.4 业务交付对象条目括号无法配对：${remainder}`, { section: '1.4', line });
    return null;
  }
  const treatAllAsName = (): { name: string; fields: Record<string, string> } => ({ name: remainder.trim(), fields: {} });
  if (!remainder.endsWith('）')) return treatAllAsName();
  const openIndex = remainder.lastIndexOf('（');
  if (openIndex < 0) return treatAllAsName();
  const inner = remainder.slice(openIndex + 1, -1).trim();
  const prefix = remainder.slice(0, openIndex).trim();
  const segments = inner.split('；').map(segment => segment.trim()).filter(Boolean);
  if (segments.length === 0) {
    // 空括号（如名称自带「（）」）：整段视为名称，保证 round-trip。
    return treatAllAsName();
  }
  const fields: Record<string, string> = {};
  let allWhitelisted = true;
  let looksLikeKeyValue = false;
  for (const segment of segments) {
    const match = /^([^=]+)=([\s\S]*)$/.exec(segment);
    if (!match) {
      allWhitelisted = false;
      continue;
    }
    const key = match[1]!.trim();
    looksLikeKeyValue = true;
    if (!(USAGE_ATTRIBUTE_KEYS as readonly string[]).includes(key)) {
      allWhitelisted = false;
      continue;
    }
    const value = match[2]!.trim();
    if (value) fields[USAGE_ATTRIBUTE_FIELD_KEYS[key]!] = value;
  }
  if (!allWhitelisted) {
    if (looksLikeKeyValue) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.4 业务交付对象条目属性键非法（仅允许 粒度/承载指标/面向/场景）：${inner}`, { section: '1.4', line });
      return null;
    }
    // 不含 k=v 形态的括号视为名称的一部分。
    return treatAllAsName();
  }
  return { name: prefix, fields };
}

function parseUsageSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const { intro, blocks } = splitH4Blocks(raw.body);
  const block = blocks.find(item => item.title === '业务交付对象' || item.title.includes('业务交付对象'));
  const entryLines = block ? block.lines : [...intro, ...blocks.flatMap(item => item.lines)];
  const seen = new Set<string>();
  for (const line of entryLines) {
    const text = line.text.trim();
    if (!text || text === '- 暂无') continue;
    if (!text.startsWith('- ')) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.4 交付对象条目格式非法（应以「- 」开头）：${text}`, { section: '1.4', line: line.no });
      continue;
    }
    const rest = text.slice(2).trim();
    const colon = rest.indexOf('：');
    if (colon <= 0) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.4 交付对象条目缺少「- <code>：<名称>」格式：${text}`, { section: '1.4', line: line.no });
      continue;
    }
    const code = rest.slice(0, colon).trim();
    if (!code) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.4 交付对象编码不能为空：${text}`, { section: '1.4', line: line.no });
      continue;
    }
    if (seen.has(code.toUpperCase())) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `1.4 交付对象编码重复：${code}`, { section: '1.4', line: line.no, field: 'code' });
      continue;
    }
    const parsed = parseUsageRemainder(rest.slice(colon + 1).trim(), line.no, issues);
    if (!parsed) continue;
    seen.add(code.toUpperCase());
    const item: DesignDocItem = {
      code,
      ...(parsed.name ? { name: parsed.name } : {}),
      fields: parsed.fields,
    };
    model.deliveryObjects.push(item);
  }
}

const ACCEPTANCE_CRITERIA_MARKER = '；验收标准=';

function parseAcceptanceSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const { intro, blocks } = splitH4Blocks(raw.body);
  const block = blocks.find(item => item.title === '验收项' || item.title.includes('验收项'));
  const entryLines = block ? block.lines : [...intro, ...blocks.flatMap(item => item.lines)];
  const seen = new Set<string>();
  for (const line of entryLines) {
    const text = line.text.trim();
    if (!text || text === '- 暂无') continue;
    if (!text.startsWith('- ')) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.5 验收项条目格式非法（应以「- 」开头）：${text}`, { section: '1.5', line: line.no });
      continue;
    }
    const rest = text.slice(2).trim();
    const colon = rest.indexOf('：');
    if (colon <= 0) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.5 验收项条目缺少「- <code>：<名称>；验收标准=…」格式：${text}`, { section: '1.5', line: line.no });
      continue;
    }
    const code = rest.slice(0, colon).trim();
    if (!code) {
      pushIssue(issues, E_DESIGN_DOC_ENTRY_INVALID, 'error', `1.5 验收项编码不能为空：${text}`, { section: '1.5', line: line.no });
      continue;
    }
    if (seen.has(code.toUpperCase())) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `1.5 验收项编码重复：${code}`, { section: '1.5', line: line.no, field: 'code' });
      continue;
    }
    const remainder = rest.slice(colon + 1);
    const markerIndex = remainder.indexOf(ACCEPTANCE_CRITERIA_MARKER);
    const name = (markerIndex >= 0 ? remainder.slice(0, markerIndex) : remainder).trim();
    const criteria = markerIndex >= 0 ? remainder.slice(markerIndex + ACCEPTANCE_CRITERIA_MARKER.length).trim() : '';
    seen.add(code.toUpperCase());
    const item: DesignDocItem = {
      code,
      ...(name ? { name } : {}),
      fields: criteria ? { criteria } : {},
    };
    model.acceptanceItems.push(item);
  }
}

// ── 1.7 待确认问题 ──────────────────────────────────────────────────

const QUESTION_HEADERS = ['问题编号', '待确认问题', '分类', '是否阻断', '影响', '状态'];
const NO_OPEN_QUESTIONS_PLACEHOLDER = '暂无待确认问题。';

function parseBlockingCell(
  cell: string,
  line: number,
  issues: DesignDocParseIssue[],
): boolean | undefined {
  const value = cell.trim();
  if (!value) return undefined;
  if (/^(?:是|true|yes|y|1)$/i.test(value)) return true;
  if (/^(?:否|false|no|n|0)$/i.test(value)) return false;
  pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `1.7 「是否阻断」单元格非法：${value}（应为 是/否）`, {
    section: '1.7',
    line,
    field: 'blocking',
  });
  return undefined;
}

function parseQuestionsSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const trimmed = bodyTrimmed(raw);
  if (trimmed === NO_OPEN_QUESTIONS_PLACEHOLDER) return;
  const { tables, consumed } = extractTables(raw.body);
  if (tables.length === 0) {
    pushIssue(
      issues,
      E_DESIGN_DOC_TABLE_HEADER_INVALID,
      'error',
      `1.7 缺少待确认问题表格（或占位「${NO_OPEN_QUESTIONS_PLACEHOLDER}」）`,
      { section: '1.7', line: raw.body.find(line => line.text.trim())?.no ?? raw.line },
    );
    return;
  }
  reportUnexpectedLines(raw.body, consumed, '1.7', issues);
  const seen = new Set<string>();
  for (const table of tables) {
    if (!sameLabels(table.header, QUESTION_HEADERS)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        `1.7 待确认问题表列头不符合规范：期望 ${QUESTION_HEADERS.join(' | ')}；实际 ${table.header.join(' | ')}`,
        { section: '1.7', line: table.headerLine },
      );
      continue;
    }
    for (const row of table.rows) {
      if (row.cells.length !== QUESTION_HEADERS.length) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_ROW_INVALID,
          'error',
          `1.7 待确认问题表行数不符：期望 ${QUESTION_HEADERS.length} 列，实际 ${row.cells.length} 列`,
          { section: '1.7', line: row.line },
        );
        continue;
      }
      const [codeCell, questionCell, categoryCell, blockingCell, affectsCell, statusCell] = row.cells as [
        string, string, string, string, string, string,
      ];
      const code = codeCell.trim();
      const question = questionCell.trim();
      if (!code) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '1.7 问题编号不能为空', { section: '1.7', line: row.line, field: 'code' });
        continue;
      }
      if (!question) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `1.7 问题 ${code} 的待确认问题不能为空`, { section: '1.7', line: row.line, field: 'question' });
        continue;
      }
      if (seen.has(code.toUpperCase())) {
        pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `1.7 问题编号重复：${code}`, { section: '1.7', line: row.line, field: 'code' });
        continue;
      }
      seen.add(code.toUpperCase());
      const blocking = parseBlockingCell(blockingCell, row.line, issues);
      const affects = parseDesignCellList(affectsCell);
      const item: DesignDocOpenQuestion = {
        code,
        question,
        category: categoryCell.trim() || 'other',
        ...(blocking !== undefined ? { blocking } : {}),
        status: statusCell.trim() || 'open',
        ...(affects.length ? { affects } : {}),
      };
      model.openQuestions.push(item);
    }
  }
}

// ── 2.1 数仓分层 + 粒度词典 + 物理表映射 ────────────────────────────

function compareLayerCodes(left: string, right: string): number {
  const ia = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(left);
  const ib = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(right);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || left.localeCompare(right);
}

function compareTableMappings(left: WarehouseDesignTableMapping, right: WarehouseDesignTableMapping): number {
  return compareLayerCodes(String(left.layer ?? ''), String(right.layer ?? ''))
    || String(left.table ?? '').localeCompare(String(right.table ?? ''));
}

function parseGrainVocabularyBlock(
  block: HeadingBlock,
  model: DesignDocModel,
  issues: DesignDocParseIssue[],
): void {
  const lines = block.lines;
  let fenceStart = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.text.trim().startsWith('```')) {
      fenceStart = index;
      break;
    }
  }
  if (fenceStart < 0) {
    pushIssue(issues, E_DESIGN_DOC_GRAIN_VOCAB_INVALID, 'error', '粒度词典块缺少 json 代码围栏', { section: '2.1', line: block.line });
    return;
  }
  const contentLines: LineInfo[] = [];
  let fenceEnd = -1;
  for (let index = fenceStart + 1; index < lines.length; index += 1) {
    if (/^```\s*$/.test(lines[index]!.text.trim())) {
      fenceEnd = index;
      break;
    }
    contentLines.push(lines[index]!);
  }
  if (fenceEnd < 0) {
    pushIssue(issues, E_DESIGN_DOC_GRAIN_VOCAB_INVALID, 'error', '粒度词典 json 代码围栏未闭合', {
      section: '2.1',
      line: lines[fenceStart]!.no,
    });
    return;
  }
  const jsonLine = contentLines[0]?.no ?? lines[fenceStart]!.no;
  const content = contentLines.map(line => line.text).join('\n').trim();
  if (!content) {
    pushIssue(issues, E_DESIGN_DOC_GRAIN_VOCAB_INVALID, 'error', '粒度词典 json 代码围栏内容为空', { section: '2.1', line: jsonLine });
    return;
  }
  let rawValue: unknown;
  try {
    rawValue = JSON.parse(content) as unknown;
  } catch (error) {
    pushIssue(
      issues,
      E_DESIGN_DOC_GRAIN_VOCAB_INVALID,
      'error',
      `粒度词典 JSON 无法解析：${error instanceof Error ? error.message : String(error)}`,
      { section: '2.1', line: jsonLine },
    );
    return;
  }
  const parsed = warehouseDesignGrainVocabularySchema.safeParse(rawValue);
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 5)
      .map(item => `${item.path.join('.') || '<root>'}: ${item.message}`)
      .join('；');
    pushIssue(issues, E_DESIGN_DOC_GRAIN_VOCAB_INVALID, 'error', `粒度词典 JSON 结构非法：${detail}`, {
      section: '2.1',
      line: jsonLine,
    });
    return;
  }
  const entities = (parsed.data.entities ?? []).map(entity => ({ atom: entity.atom, columns: [...entity.columns] }));
  const rollups = (parsed.data.rollups ?? []).map(rollup => ({ from: rollup.from, to: rollup.to, keyColumns: [...rollup.keyColumns] }));
  const vocabulary: WarehouseDesignGrainVocabulary = {};
  if (entities.length > 0) vocabulary.entities = entities;
  if (rollups.length > 0) vocabulary.rollups = rollups;
  if (entities.length > 0 || rollups.length > 0) {
    model.design!.grainVocabulary = vocabulary;
  }
}

function parseLayersSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const design = model.design!;
  const trimmed = bodyTrimmed(raw);
  const { intro, blocks } = splitH4Blocks(raw.body);
  const placeholder = trimmed.startsWith('（待设计轮定义');
  const layers: WarehouseDesignLayer[] = [];

  if (!placeholder) {
    const { tables } = extractTables(intro);
    if (tables.length === 0) {
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        '2.1 缺少数仓分层表（或占位「（待设计轮定义…）」）',
        { section: '2.1', line: intro.find(line => line.text.trim())?.no ?? raw.line },
      );
    } else {
      const base = specLabels('layers');
      const index = columnIndex('layers');
      const seen = new Set<string>();
      for (const table of tables) {
        if (!sameLabels(table.header, base)) {
          pushIssue(
            issues,
            E_DESIGN_DOC_TABLE_HEADER_INVALID,
            'error',
            `2.1 数仓分层表列头不符合规范：期望 ${base.join(' | ')}；实际 ${table.header.join(' | ')}`,
            { section: '2.1', line: table.headerLine },
          );
          continue;
        }
        for (const row of table.rows) {
          if (row.cells.length !== base.length) {
            pushIssue(
              issues,
              E_DESIGN_DOC_TABLE_ROW_INVALID,
              'error',
              `2.1 数仓分层表行列数不符：期望 ${base.length} 列，实际 ${row.cells.length} 列`,
              { section: '2.1', line: row.line },
            );
            continue;
          }
          const get = rowGetter(row.cells, index);
          const code = get('layer').trim().toLowerCase();
          if (!code) {
            pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.1 数仓分层表 层编码 不能为空', { section: '2.1', line: row.line, field: 'layer' });
            continue;
          }
          if (seen.has(code)) {
            pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.1 分层重复声明：${code}`, { section: '2.1', line: row.line, field: 'layer' });
            continue;
          }
          seen.add(code);
          const purpose = get('purpose').trim();
          layers.push({ code, ...(purpose ? { purpose } : {}) });
        }
      }
    }
  }
  layers.sort((left, right) => compareLayerCodes(left.code, right.code));
  design.layers = layers;

  const vocabularyBlock = blocks.find(block => block.title.includes('粒度词典'));
  if (vocabularyBlock) parseGrainVocabularyBlock(vocabularyBlock, model, issues);

  const mappingBlock = blocks.find(block => block.title.includes('物理表映射'));
  const relationBlock = blocks.find(block => block.title.includes('表间关联'));
  if (!mappingBlock) {
    design.tableMappings = [];
    parseTableRelationsBlock(relationBlock, design, issues);
    return;
  }
  const { tables } = extractTables(mappingBlock.lines);
  if (tables.length === 0) {
    // 无映射时块内输出「（暂无物理表映射）」，其后紧跟「通用设计与覆盖原则」列表。
    const hasPlaceholder = mappingBlock.lines.some(line => {
      const text = line.text.trim();
      return text === '（暂无物理表映射）' || text === '（待设计轮定义）';
    });
    if (!hasPlaceholder) {
      const firstText = mappingBlock.lines.find(line => line.text.trim());
      if (firstText) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_HEADER_INVALID,
          'error',
          '2.1 物理表映射块缺少规范表格（或占位「（暂无物理表映射）」）',
          { section: '2.1', line: firstText.no },
        );
      }
    }
    design.tableMappings = [];
    parseTableRelationsBlock(relationBlock, design, issues);
    return;
  }
  const base = specLabels('physicalTableMappings');
  const index = columnIndex('physicalTableMappings');
  const mappings: WarehouseDesignTableMapping[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    if (!sameLabels(table.header, base)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        `2.1 物理表映射表列头不符合规范：期望 ${base.join(' | ')}；实际 ${table.header.join(' | ')}`,
        { section: '2.1', line: table.headerLine },
      );
      continue;
    }
    for (const row of table.rows) {
      if (row.cells.length !== base.length) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_ROW_INVALID,
          'error',
          `2.1 物理表映射表行列数不符：期望 ${base.length} 列，实际 ${row.cells.length} 列`,
          { section: '2.1', line: row.line },
        );
        continue;
      }
      const get = rowGetter(row.cells, index);
      const code = get('code').trim();
      if (!code) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.1 物理表映射 映射编码 不能为空', { section: '2.1', line: row.line, field: 'code' });
        continue;
      }
      if (seen.has(code.toUpperCase())) {
        pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.1 物理表映射编码重复：${code}`, { section: '2.1', line: row.line, field: 'code' });
        continue;
      }
      const physicalCell = get('physicalTable').trim();
      if (!physicalCell) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 物理表映射 ${code} 缺少物理表（库.表）`, { section: '2.1', line: row.line, field: 'physicalTable' });
        continue;
      }
      const layerCell = get('layer').trim().toLowerCase();
      const parsedTable = parseTableReference(physicalCell, undefined, layerCell);
      if (!parsedTable || !parsedTable.table) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 物理表映射 ${code} 的物理表 "${physicalCell}" 无法解析`, { section: '2.1', line: row.line, field: 'physicalTable' });
        continue;
      }
      seen.add(code.toUpperCase());
      const deliveryCode = get('deliveryCode').trim();
      const grain = get('grain').trim();
      const engine = get('engine').trim();
      const materializes = parseDesignCellList(get('materializes'));
      const sources = parseDesignCellList(get('sources'));
      mappings.push({
        code,
        ...(deliveryCode ? { deliveryCode } : {}),
        layer: layerCell || parsedTable.layer || '',
        ...(parsedTable.database ? { database: parsedTable.database } : {}),
        table: parsedTable.table,
        ...(grain ? { grain } : {}),
        ...(engine ? { engine } : {}),
        materializes,
        ...(sources.length ? { sources } : {}),
      });
    }
  }
  mappings.sort(compareTableMappings);
  design.tableMappings = mappings;
  parseTableRelationsBlock(relationBlock, design, issues);
}

/** 2.1 表间关联块（可选）：缺失视为空；存在时必须为规范表格或空占位。 */
function parseTableRelationsBlock(
  block: HeadingBlock | undefined,
  design: NonNullable<DesignDocModel['design']>,
  issues: DesignDocParseIssue[],
): void {
  if (!block) {
    design.tableRelations = [];
    return;
  }
  const { tables } = extractTables(block.lines);
  if (tables.length === 0) {
    const hasPlaceholder = block.lines.some(line => {
      const text = line.text.trim();
      return text === '（暂无表间关联）' || text === '（待设计轮定义）';
    });
    if (!hasPlaceholder) {
      const firstText = block.lines.find(line => line.text.trim());
      if (firstText) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_HEADER_INVALID,
          'error',
          '2.1 表间关联块缺少规范表格（或占位「（暂无表间关联）」）',
          { section: '2.1', line: firstText.no },
        );
      }
    }
    design.tableRelations = [];
    return;
  }
  const databaseByTable = new Map<string, string>();
  for (const mapping of design.tableMappings ?? []) {
    const bare = normalizeDesignTableName(mapping.table);
    const database = String(mapping.database ?? '').trim().toLowerCase();
    if (bare && database && !databaseByTable.has(bare)) databaseByTable.set(bare, database);
  }
  const resolveRelationTable = (raw: string): string => {
    const parsed = parseTableReference(raw);
    if (!parsed?.table) return '';
    const database = parsed.database || databaseByTable.get(parsed.table) || '';
    return database ? `${database}.${parsed.table}` : '';
  };
  const base = specLabels('tableRelations');
  const index = columnIndex('tableRelations');
  const relations: WarehouseDesignTableRelation[] = [];
  const seen = new Set<string>();
  for (const table of tables) {
    if (!sameLabels(table.header, base)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        `2.1 表间关联表列头不符合规范：期望 ${base.join(' | ')}；实际 ${table.header.join(' | ')}`,
        { section: '2.1', line: table.headerLine },
      );
      continue;
    }
    for (const row of table.rows) {
      if (row.cells.length !== base.length) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_ROW_INVALID,
          'error',
          `2.1 表间关联表行列数不符：期望 ${base.length} 列，实际 ${row.cells.length} 列`,
          { section: '2.1', line: row.line },
        );
        continue;
      }
      const get = rowGetter(row.cells, index);
      const code = get('code').trim();
      if (!code) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.1 表间关联 关联编码 不能为空', { section: '2.1', line: row.line, field: 'code' });
        continue;
      }
      if (seen.has(code.toUpperCase())) {
        pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.1 表间关联编码重复：${code}`, { section: '2.1', line: row.line, field: 'code' });
        continue;
      }
      const leftRaw = get('leftTable').trim();
      const rightRaw = get('rightTable').trim();
      const leftTable = resolveRelationTable(leftRaw);
      if (!leftTable) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 表间关联 ${code} 的左表 "${leftRaw || '<空>'}" 必须是「库.表」`, { section: '2.1', line: row.line, field: 'leftTable' });
        continue;
      }
      const rightTable = resolveRelationTable(rightRaw);
      if (!rightTable) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 表间关联 ${code} 的右表 "${rightRaw || '<空>'}" 必须是「库.表」`, { section: '2.1', line: row.line, field: 'rightTable' });
        continue;
      }
      const leftFields = parseDesignCellList(get('leftFields'));
      const rightFields = parseDesignCellList(get('rightFields'));
      if (leftFields.length === 0 || rightFields.length === 0) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 表间关联 ${code} 的左字段/右字段不能为空`, { section: '2.1', line: row.line, field: 'leftFields' });
        continue;
      }
      const cardinality = get('cardinality').trim().toUpperCase();
      if (!cardinality) {
        pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.1 表间关联 ${code} 缺少基数 cardinality`, { section: '2.1', line: row.line, field: 'cardinality' });
        continue;
      }
      seen.add(code.toUpperCase());
      const remark = get('remark').trim();
      relations.push({
        code,
        leftTable,
        leftFields,
        rightTable,
        rightFields,
        cardinality,
        ...(remark ? { remark } : {}),
      });
    }
  }
  relations.sort((left, right) => left.code.localeCompare(right.code));
  design.tableRelations = relations;
}

// ── 字段引用 canonical 化 ────────────────────────────────────────────

function resolveFieldEngine(ref: string, mappings: WarehouseDesignTableMapping[]): string {
  let db = '';
  let table = '';
  if (isCanonicalSourceFieldId(ref)) {
    const parsed = parseSourceFieldId(ref);
    if (!parsed) return 'hive';
    db = parsed.db;
    table = parsed.table;
  } else if (isThreePartFieldReference(ref)) {
    const [dbPart = '', tablePart = ''] = ref.split('.');
    db = dbPart;
    table = tablePart;
  } else {
    return 'hive';
  }
  const tableKey = table.toLowerCase();
  const dbKey = db.toLowerCase();
  const exact = mappings.find(mapping => normalizeDesignTableName(mapping.table) === tableKey
    && String(mapping.database ?? '').trim().toLowerCase() === dbKey);
  const matched = exact ?? mappings.find(mapping => normalizeDesignTableName(mapping.table) === tableKey);
  return String(matched?.engine ?? '').trim() || 'hive';
}

function canonicalizeFieldRef(
  rawValue: string,
  section: string,
  line: number,
  field: string,
  mappings: WarehouseDesignTableMapping[],
  issues: DesignDocParseIssue[],
): string {
  const raw = rawValue.trim();
  if (!raw) return '';
  if (isCanonicalSourceFieldId(raw)) return raw;
  if (isThreePartFieldReference(raw)) {
    const canonical = toCanonicalSourceFieldId(raw, resolveFieldEngine(raw, mappings));
    if (canonical) return canonical;
  }
  pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `${section} 的 ${field} 字段引用 "${raw}" 不是「库.表.列」三段式或 canonical SourceField ID`, {
    section,
    line,
    field,
  });
  return raw;
}

// ── 2.2 指标定义 ────────────────────────────────────────────────────

function parseMetricSourceCell(
  cell: string,
  line: number,
  issues: DesignDocParseIssue[],
): { sourceTable?: string; sourceSpec?: string } {
  const parsed = validateMetricSourceTable(cell);
  if (parsed.errors.length > 0 || !parsed.spec) {
    pushIssue(
      issues,
      E_DESIGN_DOC_CELL_INVALID,
      'error',
      `2.2 来源表 "${cell}" 无法解析：${parsed.errors.join('；') || '格式非法'}`,
      { section: '2.2', line, field: 'sourceTable' },
    );
    return { sourceTable: cell };
  }
  const spec = parsed.spec;
  const single = spec.combine === 'SINGLE' && spec.sources.length === 1;
  const first = spec.sources[0];
  const hasMetadata = Boolean(first && (first.branchFilter || first.timeField || first.drillableFields?.length));
  if (single && !hasMetadata) {
    return { sourceTable: cell };
  }
  const sourceTable = cell;
  const sourceSpec = JSON.stringify(spec);
  const resolution = resolveMetricSourceSpec({ sourceTable, sourceSpec });
  if (resolution.consistencyErrors.length > 0) {
    pushIssue(
      issues,
      E_DESIGN_DOC_CELL_INVALID,
      'error',
      `2.2 来源表 "${cell}" 与结构化 sourceSpec 不一致：${resolution.consistencyErrors.join('；')}`,
      { section: '2.2', line, field: 'sourceTable' },
    );
  }
  return { sourceTable, sourceSpec };
}

function parseMetricsSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'metrics', { allowExtension: true, placeholder: '（暂无指标定义）' }, issues);
  const mappings = model.design!.tableMappings ?? [];
  const seen = new Set<string>();
  const drills: WarehouseDesignMetricDrill[] = [];
  for (const entry of entries) {
    const { get, line, extended } = entry;
    const code = get('metricCode').trim();
    if (!code) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.2 指标编码不能为空', { section: '2.2', line, field: 'metricCode' });
      continue;
    }
    const duplicateKey = code.toUpperCase();
    if (seen.has(duplicateKey)) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.2 指标编码重复：${code}`, { section: '2.2', line, field: 'metricCode' });
      continue;
    }
    seen.add(duplicateKey);
    const fields: Record<string, string> = {};
    const assign = (fieldKey: string, columnKey: string): void => {
      const value = get(columnKey).trim();
      if (value) fields[fieldKey] = value;
    };
    const name = get('metricName').trim();
    const aliases = parseDesignCellList(get('aliases'));
    if (aliases.length > 0) fields.aliases = JSON.stringify(aliases);
    assign('domain', 'domain');
    assign('definition', 'definition');
    assign('unit', 'unit');
    assign('metricGrain', 'metricGrain');
    assign('additivity', 'additivity');
    assign('direction', 'direction');
    assign('rounding', 'rounding');
    assign('drillPaths', 'drillPaths');
    assign('owner', 'owner');
    assign('remark', 'remark');
    const sourceCell = get('sourceTable').trim();
    if (sourceCell) Object.assign(fields, parseMetricSourceCell(sourceCell, line, issues));
    assign('targetTable', 'targetTable');
    const sliceableRaw = parseDesignCellList(get('sliceableBy'));
    if (sliceableRaw.length > 0) {
      const sliceableBy: string[] = [];
      for (const ref of sliceableRaw) {
        const canonical = canonicalizeFieldRef(ref, '2.2', line, 'sliceableBy', mappings, issues);
        if (canonical && !sliceableBy.includes(canonical)) sliceableBy.push(canonical);
      }
      if (sliceableBy.length > 0) drills.push({ metricCode: code, sliceableBy });
    }
    if (extended) {
      const derivationCell = get('derivation').trim();
      if (derivationCell) {
        if (!normalizeMetricDerivation(derivationCell)) {
          pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.2 指标 ${code} 的派生方式 "${derivationCell}" 非法（只允许 SINGLE_AGG / WINDOW）`, {
            section: '2.2', line, field: 'derivation',
          });
        }
        fields.derivation = derivationCell;
      }
      const windowCell = get('windowSpec').trim();
      if (windowCell) {
        const parsedWindow = parseMetricWindowSpecField(windowCell);
        if (parsedWindow.errors.length > 0 || !parsedWindow.spec) {
          pushIssue(
            issues,
            E_DESIGN_DOC_CELL_INVALID,
            'error',
            `2.2 指标 ${code} 的窗口规格非法：${parsedWindow.errors.join('；') || '格式非法'}`,
            { section: '2.2', line, field: 'windowSpec' },
          );
          fields.windowSpec = windowCell;
        } else {
          fields.windowSpec = formatMetricWindowSpec(parsedWindow.spec) || windowCell;
        }
      }
    }
    const indicator: DesignDocItem = {
      code,
      ...(name ? { name } : {}),
      fields,
    };
    model.indicators.push(indicator);
  }
  model.design!.metricDrills = drills;
}

// ── 2.3 / 2.4 规则元数据 ────────────────────────────────────────────

function collectNamedFields(get: (key: string) => string, keys: readonly string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of keys) {
    const value = get(key).trim();
    if (value) fields[key] = value;
  }
  return fields;
}

function parseCleaningRulesSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'cleaning', { placeholder: '（暂无清洗规则）' }, issues);
  const seen = new Set<string>();
  for (const { get, line } of entries) {
    const code = get('ruleCode').trim();
    if (!code) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.3 规则编码不能为空', { section: '2.3', line, field: 'ruleCode' });
      continue;
    }
    if (seen.has(code.toUpperCase())) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.3 清洗规则编码重复：${code}`, { section: '2.3', line, field: 'ruleCode' });
      continue;
    }
    seen.add(code.toUpperCase());
    const name = get('ruleName').trim();
    const item: DesignDocItem = {
      code,
      ...(name ? { name } : {}),
      fields: collectNamedFields(get, ['meaning', 'exception', 'owner', 'remark']),
    };
    model.cleaningRules.push(item);
  }
}

function parseQualityRulesSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'quality', { placeholder: '（暂无质检规则）' }, issues);
  const seen = new Set<string>();
  for (const { get, line } of entries) {
    const code = get('ruleCode').trim();
    if (!code) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.4 规则编码不能为空', { section: '2.4', line, field: 'ruleCode' });
      continue;
    }
    if (seen.has(code.toUpperCase())) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.4 质检规则编码重复：${code}`, { section: '2.4', line, field: 'ruleCode' });
      continue;
    }
    seen.add(code.toUpperCase());
    const name = get('ruleName').trim();
    const item: DesignDocItem = {
      code,
      ...(name ? { name } : {}),
      fields: collectNamedFields(get, ['meaning', 'severity', 'handling', 'trigger', 'acceptance', 'metricRef', 'owner', 'remark']),
    };
    model.qualityRules.push(item);
  }
}

// ── 2.5 值域定义 ────────────────────────────────────────────────────

function parseValueDomainValueToken(
  token: string,
  line: number,
  issues: DesignDocParseIssue[],
): WarehouseDesignValueDomainValue | null {
  const raw = token.trim();
  if (!raw) return null;
  const eq = raw.indexOf('=');
  if (eq <= 0) {
    pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 枚举值条目 "${raw}" 格式非法（需 code=label（序号:n））`, {
      section: '2.5', line, field: 'values',
    });
    return null;
  }
  const code = raw.slice(0, eq).trim();
  let labelText = raw.slice(eq + 1).trim();
  if (!code) {
    pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 枚举值条目 "${raw}" 缺少 code`, { section: '2.5', line, field: 'values' });
    return null;
  }
  let ordinal: number | undefined;
  const ordinalMatch = /[（(]序号\s*[:：]\s*(-?\d+)[）)]\s*$/.exec(labelText);
  if (ordinalMatch) {
    const parsedOrdinal = Number(ordinalMatch[1]);
    if (!Number.isInteger(parsedOrdinal)) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 枚举值 ${code} 的序号非法：${ordinalMatch[1]}`, { section: '2.5', line, field: 'values' });
      return null;
    }
    ordinal = parsedOrdinal;
    labelText = labelText.slice(0, ordinalMatch.index).trim();
  } else if (/[（(]序号\s*[:：]/.test(labelText)) {
    pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 枚举值 ${code} 的序号格式非法：${raw}`, { section: '2.5', line, field: 'values' });
    return null;
  }
  const value: WarehouseDesignValueDomainValue = { code };
  if (labelText) value.label = labelText;
  if (ordinal !== undefined) value.ordinal = ordinal;
  return value;
}

function parseValueDomainsSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'valueDomains', { placeholder: '（暂无值域定义）' }, issues);
  const mappings = model.design!.tableMappings ?? [];
  const seen = new Set<string>();
  const domains: WarehouseDesignValueDomain[] = [];
  for (const { get, line } of entries) {
    const name = get('name').trim();
    if (!name) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.5 值域编码不能为空', { section: '2.5', line, field: 'name' });
      continue;
    }
    const nameKey = normalizeValueDomainName(name);
    if (seen.has(nameKey)) {
      pushIssue(issues, E_DESIGN_DOC_DUPLICATE, 'error', `2.5 值域编码重复：${name}`, { section: '2.5', line, field: 'name' });
      continue;
    }
    seen.add(nameKey);
    const label = get('label').trim();
    const valueType = get('valueType').trim();
    const source = get('source').trim();
    const valuesCell = get('values').trim();
    const sourceTableCell = get('sourceTable').trim();
    const remark = get('remark').trim();
    if (source === '引用表' && valuesCell) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 值域 ${name} 为引用表模式，枚举值列必须留空`, {
        section: '2.5', line, field: 'values',
      });
    }
    if (source === '内嵌枚举' && sourceTableCell) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.5 值域 ${name} 为内嵌枚举，引用表列必须留空`, {
        section: '2.5', line, field: 'sourceTable',
      });
    }
    const values: WarehouseDesignValueDomainValue[] = [];
    if (valuesCell) {
      for (const token of valuesCell.split(/[；;]/).map(part => part.trim()).filter(Boolean)) {
        const parsedValue = parseValueDomainValueToken(token, line, issues);
        if (parsedValue) values.push(parsedValue);
      }
    }
    const usedBy: string[] = [];
    for (const ref of parseDesignCellList(get('usedBy'))) {
      const canonical = canonicalizeFieldRef(ref, '2.5', line, 'usedBy', mappings, issues);
      if (canonical && !usedBy.includes(canonical)) usedBy.push(canonical);
    }
    const domain: WarehouseDesignValueDomain = {
      name,
      ...(label ? { label } : {}),
      valueType,
      ...(source ? { source } : {}),
      ...(sourceTableCell ? { sourceTable: sourceTableCell } : {}),
      values,
      ...(usedBy.length ? { usedBy } : {}),
      ...(remark ? { remark } : {}),
    };
    domains.push(domain);
  }
  domains.sort((left, right) => String(left.name ?? '').localeCompare(String(right.name ?? '')));
  model.design!.valueDomains = domains;
}

// ── 2.6 字段层级 / 2.7 字段别名 ─────────────────────────────────────

function parseFieldHierarchiesSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'fieldHierarchies', { placeholder: '（暂无字段层级）' }, issues);
  const mappings = model.design!.tableMappings ?? [];
  const items: WarehouseDesignFieldHierarchy[] = [];
  for (const { get, line } of entries) {
    const childRaw = get('child').trim();
    const parentRaw = get('parent').trim();
    const remark = get('remark').trim();
    if (!childRaw || !parentRaw) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.6 字段层级 ${childRaw || '<空>'} 缺少子字段或父字段`, {
        section: '2.6', line, field: childRaw ? 'parent' : 'child',
      });
      continue;
    }
    const child = canonicalizeFieldRef(childRaw, '2.6', line, 'child', mappings, issues);
    const parent = canonicalizeFieldRef(parentRaw, '2.6', line, 'parent', mappings, issues);
    items.push({ child, parent, ...(remark ? { remark } : {}) });
  }
  model.design!.fieldHierarchies = items;
}

function parseFieldAliasesSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const entries = collectSpecRows(raw, 'fieldAliases', { placeholder: '（暂无字段别名）' }, issues);
  const mappings = model.design!.tableMappings ?? [];
  const items: WarehouseDesignFieldAlias[] = [];
  for (const { get, line } of entries) {
    const fieldRaw = get('field').trim();
    if (!fieldRaw) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.7 字段别名 字段 不能为空', { section: '2.7', line, field: 'field' });
      continue;
    }
    const field = canonicalizeFieldRef(fieldRaw, '2.7', line, 'field', mappings, issues);
    const aliases = parseDesignCellList(get('aliases'));
    const remark = get('remark').trim();
    items.push({ field, aliases, ...(remark ? { remark } : {}) });
  }
  items.sort((left, right) => displayFieldReference(left.field).localeCompare(displayFieldReference(right.field)));
  model.design!.fieldAliases = items;
}

// ── 2.8 物理实现映射 ────────────────────────────────────────────────

function collectBlockRows(
  block: HeadingBlock,
  specId: string,
  placeholder: string,
  issues: DesignDocParseIssue[],
): RowEntry[] {
  const trimmed = block.lines.map(line => line.text).join('\n').trim();
  if (trimmed === placeholder) return [];
  const { tables, consumed } = extractTables(block.lines);
  if (tables.length === 0) {
    pushIssue(issues, E_DESIGN_DOC_TABLE_HEADER_INVALID, 'error', `2.8 缺少规范表格（或空占位 ${placeholder}）`, {
      section: '2.8',
      line: block.lines.find(line => line.text.trim())?.no ?? block.line,
    });
    return [];
  }
  reportUnexpectedLines(block.lines, consumed, '2.8', issues);
  return rowsFromTables(tables, specId, issues);
}

function rowsFromTables(tables: RawTable[], specId: string, issues: DesignDocParseIssue[]): RowEntry[] {
  const base = specLabels(specId);
  const index = columnIndex(specId);
  const entries: RowEntry[] = [];
  for (const table of tables) {
    if (!sameLabels(table.header, base)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_TABLE_HEADER_INVALID,
        'error',
        `2.8 表格列头不符合规范：期望 ${base.join(' | ')}；实际 ${table.header.join(' | ')}`,
        { section: '2.8', line: table.headerLine },
      );
      continue;
    }
    for (const row of table.rows) {
      if (row.cells.length !== base.length) {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_ROW_INVALID,
          'error',
          `2.8 表格行列数不符：期望 ${base.length} 列，实际 ${row.cells.length} 列`,
          { section: '2.8', line: row.line },
        );
        continue;
      }
      entries.push({ get: rowGetter(row.cells, index), line: row.line });
    }
  }
  return entries;
}

function parseImplementationMappingsSection(raw: RawSection, model: DesignDocModel, issues: DesignDocParseIssue[]): void {
  const design = model.design!;
  const trimmed = bodyTrimmed(raw);
  if (!trimmed || trimmed === '（暂无物理实现映射）') {
    design.cleaningMappings = [];
    design.qualityMappings = [];
    design.metricTimeBindings = [];
    return;
  }
  const { blocks } = splitH4Blocks(raw.body);
  const cleaningBlock = blocks.find(block => /^2\.8\.1(?:\s|$)/.test(block.title) || block.title.includes('清洗物理映射'));
  const qualityBlock = blocks.find(block => /^2\.8\.2(?:\s|$)/.test(block.title) || block.title.includes('质检物理映射'));
  const timeBlock = blocks.find(block => /^2\.8\.3(?:\s|$)/.test(block.title) || block.title.includes('指标时间绑定'));
  let cleaningEntries: RowEntry[] = [];
  let qualityEntries: RowEntry[] = [];
  let timeEntries: RowEntry[] = [];
  if (cleaningBlock) cleaningEntries = collectBlockRows(cleaningBlock, 'cleaningPhysicalMappings', '（暂无清洗物理映射）', issues);
  if (qualityBlock) qualityEntries = collectBlockRows(qualityBlock, 'qualityPhysicalMappings', '（暂无质检物理映射）', issues);
  if (timeBlock) timeEntries = collectBlockRows(timeBlock, 'metricTimeBindings', '（暂无指标时间绑定）', issues);
  if (!cleaningBlock && !qualityBlock && !timeBlock) {
    // 列头匹配兜底：H4 标题缺失时按表头区分三张表。
    const cleaningSpec = specLabels('cleaningPhysicalMappings');
    const qualitySpec = specLabels('qualityPhysicalMappings');
    const timeSpec = specLabels('metricTimeBindings');
    for (const table of extractTables(raw.body).tables) {
      if (sameLabels(table.header, cleaningSpec)) {
        cleaningEntries.push(...rowsFromTables([table], 'cleaningPhysicalMappings', issues));
      } else if (sameLabels(table.header, qualitySpec)) {
        qualityEntries.push(...rowsFromTables([table], 'qualityPhysicalMappings', issues));
      } else if (sameLabels(table.header, timeSpec)) {
        timeEntries.push(...rowsFromTables([table], 'metricTimeBindings', issues));
      } else {
        pushIssue(
          issues,
          E_DESIGN_DOC_TABLE_HEADER_INVALID,
          'error',
          `2.8 表格列头不符合规范：期望 ${cleaningSpec.join(' | ')}（或 ${qualitySpec.join(' | ')} / ${timeSpec.join(' | ')}）；实际 ${table.header.join(' | ')}`,
          { section: '2.8', line: table.headerLine },
        );
      }
    }
  }

  const cleaningRuleByCode = new Map(model.cleaningRules.map(item => [item.code, item]));
  const qualityRuleByCode = new Map(model.qualityRules.map(item => [item.code, item]));

  const cleaningMappings: WarehouseDesignCleaningMapping[] = [];
  const seenCleaning = new Set<string>();
  for (const { get, line } of cleaningEntries) {
    const ruleCode = get('ruleCode').trim();
    if (!ruleCode) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.8.1 清洗物理映射 规则编码 不能为空', { section: '2.8', line, field: 'ruleCode' });
      continue;
    }
    const key = ruleCode.toLowerCase();
    if (seenCleaning.has(key)) {
      pushIssue(issues, E_DESIGN_DOC_MAPPING_DUPLICATE, 'error', `2.8.1 清洗物理映射 规则编码重复：${ruleCode}`, {
        section: '2.8', line, field: 'ruleCode',
      });
      continue;
    }
    seenCleaning.add(key);
    const sourceTable = get('sourceTable').trim();
    const targetTable = get('targetTable').trim();
    const actionRaw = get('action').trim();
    const action = actionRaw ? (normalizeCleaningAction(actionRaw) || actionRaw) : '';
    const target = get('target').trim();
    const version = get('version').trim();
    const params = get('params').trim();
    if (!cleaningRuleByCode.has(ruleCode)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_MAPPING_UNKNOWN_RULE,
        'error',
        `2.8.1 清洗物理映射 规则编码 ${ruleCode} 不在 2.3 清洗规则中`,
        { section: '2.8', line, field: 'ruleCode' },
      );
    }
    cleaningMappings.push({
      ruleCode,
      ...(sourceTable ? { sourceTable } : {}),
      ...(targetTable ? { targetTable } : {}),
      ...(action ? { action } : {}),
      ...(target ? { target } : {}),
      ...(version ? { version } : {}),
      ...(params ? { params } : {}),
    });
  }
  design.cleaningMappings = cleaningMappings;

  const qualityMappings: WarehouseDesignQualityMapping[] = [];
  const seenQuality = new Set<string>();
  for (const { get, line } of qualityEntries) {
    const ruleCode = get('ruleCode').trim();
    if (!ruleCode) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.8.2 质检物理映射 规则编码 不能为空', { section: '2.8', line, field: 'ruleCode' });
      continue;
    }
    const key = ruleCode.toLowerCase();
    if (seenQuality.has(key)) {
      pushIssue(issues, E_DESIGN_DOC_MAPPING_DUPLICATE, 'error', `2.8.2 质检物理映射 规则编码重复：${ruleCode}`, {
        section: '2.8', line, field: 'ruleCode',
      });
      continue;
    }
    seenQuality.add(key);
    const ruleTypeCell = get('ruleType').trim();
    const ruleType = normalizeQualityRuleType(ruleTypeCell) || ruleTypeCell;
    const targetTable = get('targetTable').trim();
    const targetField = get('targetField').trim();
    const params = get('params').trim();
    if (!qualityRuleByCode.has(ruleCode)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_MAPPING_UNKNOWN_RULE,
        'error',
        `2.8.2 质检物理映射 规则编码 ${ruleCode} 不在 2.4 质检规则中`,
        { section: '2.8', line, field: 'ruleCode' },
      );
    }
    qualityMappings.push({
      ruleCode,
      ...(ruleType ? { ruleType } : {}),
      ...(targetTable ? { targetTable } : {}),
      ...(targetField ? { targetField } : {}),
      ...(params ? { params } : {}),
    });
  }
  design.qualityMappings = qualityMappings;

  const indicatorCodes = new Set(model.indicators.map(item => item.code));
  const metricTimeBindings: WarehouseDesignMetricTimeBinding[] = [];
  const seenTimeMetrics = new Set<string>();
  for (const { get, line } of timeEntries) {
    const metricCode = get('metricCode').trim();
    if (!metricCode) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', '2.8.3 指标时间绑定 指标编码 不能为空', { section: '2.8', line, field: 'metricCode' });
      continue;
    }
    const key = metricCode.toLowerCase();
    if (seenTimeMetrics.has(key)) {
      pushIssue(issues, E_DESIGN_DOC_MAPPING_DUPLICATE, 'error', `2.8.3 指标时间绑定 指标编码重复：${metricCode}`, { section: '2.8', line, field: 'metricCode' });
      continue;
    }
    seenTimeMetrics.add(key);
    if (!indicatorCodes.has(metricCode)) {
      pushIssue(
        issues,
        E_DESIGN_DOC_MAPPING_UNKNOWN_RULE,
        'error',
        `2.8.3 指标时间绑定 指标编码 ${metricCode} 不在 2.2 指标定义中`,
        { section: '2.8', line, field: 'metricCode' },
      );
    }
    const field = get('field').trim();
    const grain = get('grain').trim().toLowerCase();
    const role = get('role').trim().toLowerCase();
    const timezone = get('timezone').trim();
    const alignment = get('alignment').trim();
    const requiredFilterRaw = get('requiredFilter').trim();
    if (requiredFilterRaw && !/^(?:true|false)$/i.test(requiredFilterRaw)) {
      pushIssue(issues, E_DESIGN_DOC_CELL_INVALID, 'error', `2.8.3 指标 ${metricCode} 的必选过滤 "${requiredFilterRaw}" 非法（只允许 true / false）`, { section: '2.8', line, field: 'requiredFilter' });
    }
    const remark = get('remark').trim();
    metricTimeBindings.push({
      metricCode,
      field,
      grain,
      role,
      timezone,
      alignment,
      requiredFilter: /^true$/i.test(requiredFilterRaw),
      ...(remark ? { remark } : {}),
    });
  }
  design.metricTimeBindings = metricTimeBindings;
}

/**
 * 从 2.1 物理表映射 / 2.3 清洗规则 / 2.4 质检规则回填 2.8 映射的内存派生字段（纯函数，返回新模型）。
 *
 * 回填字段（仅非空值，不写 code）：
 * - cleaningMappings: targetLayer（targetTable 在 tableMappings 中对应的层）、meaning / exception / owner（2.3 条目）
 * - qualityMappings: metricRef / severity / handling / trigger / acceptance / meaning / owner（2.4 条目）
 *
 * 文档持久字段保持原样（2.8.1 ruleCode / sourceTable / targetTable / action / target / version / params；
 * 2.8.2 ruleCode / ruleType / targetTable / targetField / params）。
 */
export function hydrateDesignMappingDerivations(model: DesignDocModel): DesignDocModel {
  const design = model.design;
  if (!design) return model;
  const text = (value: unknown): string => String(value ?? '').trim();

  const cleaningRuleByCode = new Map(model.cleaningRules.map(item => [item.code, item]));
  const qualityRuleByCode = new Map(model.qualityRules.map(item => [item.code, item]));
  const layerByBareTable = new Map<string, string>();
  for (const tableMapping of design.tableMappings ?? []) {
    const bare = normalizeDesignTableName(tableMapping.table);
    const layer = text(tableMapping.layer).toLowerCase();
    if (bare && !layerByBareTable.has(bare)) layerByBareTable.set(bare, layer);
  }

  const cleaningMappings = design.cleaningMappings
    ? design.cleaningMappings.map((mapping) => {
        const ruleCode = text(mapping.ruleCode);
        const fields = cleaningRuleByCode.get(ruleCode)?.fields ?? {};
        const targetLayer = mapping.targetTable
          ? (layerByBareTable.get(normalizeDesignTableName(mapping.targetTable)) ?? '')
          : '';
        const meaning = text(fields.meaning);
        const exception = text(fields.exception);
        const owner = text(fields.owner);
        return {
          ruleCode,
          ...(mapping.sourceTable ? { sourceTable: mapping.sourceTable } : {}),
          ...(mapping.targetTable ? { targetTable: mapping.targetTable } : {}),
          ...(mapping.action ? { action: mapping.action } : {}),
          ...(mapping.target ? { target: mapping.target } : {}),
          ...(mapping.version ? { version: mapping.version } : {}),
          ...(mapping.params ? { params: mapping.params } : {}),
          ...(targetLayer ? { targetLayer } : {}),
          ...(meaning ? { meaning } : {}),
          ...(exception ? { exception } : {}),
          ...(owner ? { owner } : {}),
        } satisfies WarehouseDesignCleaningMapping;
      })
    : undefined;

  const qualityMappings = design.qualityMappings
    ? design.qualityMappings.map((mapping) => {
        const ruleCode = text(mapping.ruleCode);
        const fields = qualityRuleByCode.get(ruleCode)?.fields ?? {};
        const derive = (key: string): string => text(fields[key]);
        const metricRef = derive('metricRef');
        const severity = derive('severity');
        const handling = derive('handling');
        const trigger = derive('trigger');
        const acceptance = derive('acceptance');
        const meaning = derive('meaning');
        const owner = derive('owner');
        return {
          ruleCode,
          ...(mapping.ruleType ? { ruleType: mapping.ruleType } : {}),
          ...(mapping.targetTable ? { targetTable: mapping.targetTable } : {}),
          ...(mapping.targetField ? { targetField: mapping.targetField } : {}),
          ...(mapping.params ? { params: mapping.params } : {}),
          ...(metricRef ? { metricRef } : {}),
          ...(severity ? { severity } : {}),
          ...(handling ? { handling } : {}),
          ...(trigger ? { trigger } : {}),
          ...(acceptance ? { acceptance } : {}),
          ...(meaning ? { meaning } : {}),
          ...(owner ? { owner } : {}),
        } satisfies WarehouseDesignQualityMapping;
      })
    : undefined;

  if (!cleaningMappings && !qualityMappings) return model;
  return {
    ...model,
    design: {
      ...design,
      ...(cleaningMappings ? { cleaningMappings } : {}),
      ...(qualityMappings ? { qualityMappings } : {}),
    },
  };
}

// ── 托管章节分派 ────────────────────────────────────────────────────

function parseManagedSection(
  section: MergedDocumentSection,
  raw: RawSection,
  model: DesignDocModel,
  issues: DesignDocParseIssue[],
): void {
  switch (section.no) {
    case '1.4': parseUsageSection(raw, model, issues); break;
    case '1.5': parseAcceptanceSection(raw, model, issues); break;
    case '1.7': parseQuestionsSection(raw, model, issues); break;
    case '2.1': parseLayersSection(raw, model, issues); break;
    case '2.2': parseMetricsSection(raw, model, issues); break;
    case '2.3': parseCleaningRulesSection(raw, model, issues); break;
    case '2.4': parseQualityRulesSection(raw, model, issues); break;
    case '2.5': parseValueDomainsSection(raw, model, issues); break;
    case '2.6': parseFieldHierarchiesSection(raw, model, issues); break;
    case '2.7': parseFieldAliasesSection(raw, model, issues); break;
    case '2.8': parseImplementationMappingsSection(raw, model, issues); break;
    default: break;
  }
}

// ── 入口 ────────────────────────────────────────────────────────────

export function parseDesignDocModel(document: string): ParsedDesignDoc {
  const issues: DesignDocParseIssue[] = [];
  const lines: LineInfo[] = String(document ?? '').split(/\r?\n/).map((text, index) => ({ text, no: index + 1 }));

  const legacy = detectLegacyLayout(document);
  if (legacy) {
    pushIssue(
      issues,
      E_DESIGN_DOC_LAYOUT_LEGACY,
      'error',
      '设计文档为旧布局（9 章或 merged-v1）：仅支持解析 merged-v2 文档，请先迁移到 merged-v2 布局',
      legacy.line !== undefined ? { line: legacy.line } : {},
    );
    return { layout: 'legacy', model: emptyDesignDocModel(), issues };
  }
  if (!isMergedDesignDoc(document)) {
    pushIssue(
      issues,
      E_DESIGN_DOC_LAYOUT_UNKNOWN,
      'error',
      '无法识别设计文档布局：缺少 merged-v2 标记与「## 1. 分析需求 / ## 2. 数仓设计」两部分章节',
      { line: 1 },
    );
    return { layout: 'unknown', model: emptyDesignDocModel(), issues };
  }

  const model = emptyDesignDocModel();
  const rawSections = splitDocumentSections(lines);
  const sectionByNo = new Map<string, RawSection>();
  for (const section of rawSections) {
    if (!sectionByNo.has(section.no)) sectionByNo.set(section.no, section);
  }
  const outlineSections = MERGED_DOCUMENT_PARTS.flatMap(part => part.sections);
  const outlineByNo = new Map(outlineSections.map(section => [section.no, section]));

  for (const raw of rawSections) {
    const expected = outlineByNo.get(raw.no);
    if (!expected) {
      pushIssue(issues, E_DESIGN_DOC_SECTION_UNKNOWN, 'warning', `未知章节 ### ${raw.no} ${raw.title}，已忽略`, {
        section: raw.no,
        line: raw.line,
      });
      continue;
    }
    if (raw.title !== expected.title) {
      pushIssue(
        issues,
        E_DESIGN_DOC_SECTION_TITLE_MISMATCH,
        'warning',
        `章节 ${raw.no} 标题「${raw.title}」与规范标题「${expected.title}」不一致`,
        { section: raw.no, line: raw.line },
      );
    }
  }

  for (const section of outlineSections) {
    const raw = sectionByNo.get(section.no);
    if (!raw) {
      pushIssue(issues, E_DESIGN_DOC_SECTION_MISSING, 'error', `缺少必需章节 ### ${section.no} ${section.title}`, {
        section: section.no,
      });
      continue;
    }
    if (!section.managed) continue;
    parseManagedSection(section, raw, model, issues);
  }

  return { layout: 'merged-v2', model: hydrateDesignMappingDerivations(model), issues };
}
