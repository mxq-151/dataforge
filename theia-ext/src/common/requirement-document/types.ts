/**
 * 需求文档的浏览器/Node 共用领域模型。
 *
 * 这里只描述 Markdown 解析结果，不包含文件 IO、历史版本、状态机或后端 DTO。
 * 所有行列位置均从 1 开始，方便校验问题直接定位到原文。
 */

export type RequirementChapterNo = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type RequirementKind = 'metric' | 'cleaning' | 'quality' | 'design';
export type TableRole = 'definition' | 'reference' | 'landing' | 'unknown';
export type FieldRole =
  | 'code'
  | 'name'
  | 'sourceTable'
  | 'targetTable'
  | 'sourceField'
  | 'targetField'
  | 'target'
  | 'expression'
  | 'other';

export interface SourcePosition {
  chapter: RequirementChapterNo;
  /** 章节标题在整篇文档中的行号。 */
  chapterLine: number;
  /** 数据行在整篇文档中的行号；章节级问题可省略。 */
  line?: number;
  tableLine?: number;
  column?: number;
}

export interface MarkdownCell {
  value: string;
  /** 0 基列下标。 */
  index: number;
  /** 整篇文档行号。 */
  line: number;
}

export interface MarkdownTableRow {
  cells: MarkdownCell[];
  /** 原始表头文本，保留用于未知字段和调试。 */
  header: string[];
  line: number;
}

export interface MarkdownTable {
  header: string[];
  headerLine: number;
  separatorLine: number;
  rows: MarkdownTableRow[];
  /** 表格所在章节；独立解析整份文本时可能为空。 */
  chapter?: RequirementChapterNo;
}

export interface ChapterModel {
  no: number;
  title: string;
  /** 从 1 开始；重复章节也保留，结构校验可发现。 */
  line: number;
  /** 含标题行，截止到下一个 `## N.` 前。 */
  text: string;
  tables: MarkdownTable[];
}

export interface ParsedDocument {
  text: string;
  chapters: ChapterModel[];
  /** 同号章节只保留第一份用于内容投影；结构问题由校验器另行报告。 */
  chaptersByNo: Map<number, ChapterModel>;
}

export interface FieldDefinition {
  key: string;
  label: string;
  aliases: string[];
  role: FieldRole;
  requiredInDefinition: boolean;
}

export interface TableClassification {
  role: TableRole;
  kind?: RequirementKind;
  /** 表头中实际识别出的字段 key → 0 基列号。 */
  columns: Record<string, number>;
  /** 含编码列或名称列。 */
  hasItemIdentity: boolean;
  /** 至少一个业务定义字段，而非只有编码/核验/落位说明。 */
  hasDefinitionFields: boolean;
  reason: string;
}

export interface EntryRow {
  kind: RequirementKind;
  chapter: RequirementChapterNo;
  table: MarkdownTable;
  row: MarkdownTableRow;
  classification: TableClassification;
  code: string;
  name?: string;
  /** 已识别字段的原始文本；未知列保留在 extraFields。 */
  fields: Record<string, string>;
  extraFields: Record<string, string>;
  source: SourcePosition;
}

export interface DocumentParseIssue {
  code: 'E_TABLE_CODE_MISSING' | 'E_TABLE_CODE_INVALID';
  message: string;
  source: SourcePosition;
  rawCode?: string;
}

export interface LabeledEntry {
  kind: RequirementKind;
  chapter: RequirementChapterNo;
  code: string;
  fields: Record<string, string>;
  source: SourcePosition;
}

export interface RequirementDocumentModel {
  parsed: ParsedDocument;
  classifications: Array<{ table: MarkdownTable; classification: TableClassification }>;
  entries: EntryRow[];
  labeledEntries: LabeledEntry[];
  issues: DocumentParseIssue[];
}
