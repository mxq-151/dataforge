/**
 * 浏览器/Node 共用的最小 Markdown 解析器。
 * 仅识别旧版 9 章文档使用的 `## N.` 章节与 GFM 表格，不依赖任何运行时 API。
 */
import type {
  ChapterModel,
  MarkdownCell,
  MarkdownTable,
  MarkdownTableRow,
  ParsedDocument,
} from './types';

export function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  return trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map(cell => cell.trim().replace(/^`|`$/g, '').trim());
}

export function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every(cell =>
    cell === '' || /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')),
  );
}

export function findColumn(header: string[] | null | undefined, aliases: string[]): number {
  if (!header) return -1;
  for (const alias of aliases) {
    const exact = header.findIndex(cell =>
      cell.replace(/\s+/g, '') === alias.replace(/\s+/g, ''),
    );
    if (exact >= 0) return exact;
  }
  for (const alias of aliases) {
    const fuzzy = header.findIndex(cell => cell.includes(alias));
    if (fuzzy >= 0) return fuzzy;
  }
  return -1;
}

export function normalizeCode(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .replace(/^`|`$/g, '')
    .replace(/[，。；,;]+$/, '');
}

export function looksLikeCode(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(value);
}

/** 占位值不能作为已填写的必填业务内容。 */
export function isPlaceholder(value: string): boolean {
  const text = value.trim();
  if (!text || /^[-—–/]+$/.test(text)) return true;
  return /^(?:N\/?A|TBD|TODO|待|未填|待定|待确认|未确认)(?:[\s:：(（].*)?$/i.test(text);
}

function parseTables(text: string, lineOffset = 0): MarkdownTable[] {
  const lines = text.split(/\r?\n/);
  const tables: MarkdownTable[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!lines[index].trim().startsWith('|')) {
      index += 1;
      continue;
    }
    const header = splitMarkdownRow(lines[index]);
    const headerLine = lineOffset + index + 1;
    if (index + 1 >= lines.length || !lines[index + 1].trim().startsWith('|')) {
      index += 1;
      continue;
    }
    const separator = splitMarkdownRow(lines[index + 1]);
    if (!isSeparatorRow(separator)) {
      index += 1;
      continue;
    }
    const separatorLine = lineOffset + index + 2;
    const rows: MarkdownTableRow[] = [];
    index += 2;
    while (index < lines.length && lines[index].trim().startsWith('|')) {
      // 相邻表格没有空行时，遇到下一组“表头 + 分隔行”先结束当前表。
      if (index + 1 < lines.length && lines[index + 1].trim().startsWith('|')) {
        const possibleHeader = splitMarkdownRow(lines[index]);
        const possibleSeparator = splitMarkdownRow(lines[index + 1]);
        if (possibleHeader.some(cell => cell.length > 0) && isSeparatorRow(possibleSeparator)) break;
      }
      const line = lineOffset + index + 1;
      const values = splitMarkdownRow(lines[index]);
      const cells: MarkdownCell[] = values.map((value, cellIndex) => ({
        value,
        index: cellIndex,
        line,
      }));
      rows.push({ cells, header, line });
      index += 1;
    }
    tables.push({ header, headerLine, separatorLine, rows });
  }
  return tables;
}

/** 保留所有同号章节；`## 8.1` 不会被当作第 8 章之外的新数字章。 */
export function parseChapters(text: string): ChapterModel[] {
  const lines = text.split(/\r?\n/);
  const marks: Array<{ no: number; title: string; line: number }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /^##[ \t]*(\d+)\.(?!\d)[ \t]*([^\n]*)$/.exec(line);
    if (match) {
      marks.push({
        no: Number(match[1]),
        title: match[2].trim(),
        line: index + 1,
      });
    }
  }

  return marks.map((mark, index) => {
    const next = marks[index + 1];
    const startLine = mark.line - 1;
    const endLine = next ? next.line - 1 : lines.length;
    const chapterLines = lines.slice(startLine, endLine);
    const chapterText = chapterLines.join('\n');
    const tables = parseTables(chapterText, mark.line - 1);
    return {
      no: mark.no,
      title: mark.title,
      line: mark.line,
      text: chapterText,
      tables,
    };
  });
}

export function parseMarkdownTables(text: string | undefined): MarkdownTable[] {
  return text ? parseTables(text) : [];
}

export function parseDocument(text: string): ParsedDocument {
  const chapters = parseChapters(text);
  for (const chapter of chapters) {
    for (const table of chapter.tables) table.chapter = chapter.no as MarkdownTable['chapter'];
  }
  const chaptersByNo = new Map<number, ChapterModel>();
  for (const chapter of chapters) {
    if (!chaptersByNo.has(chapter.no)) chaptersByNo.set(chapter.no, chapter);
  }
  return { text, chapters, chaptersByNo };
}

/** 同号章节只保留第一份用于内容投影；结构校验仍可使用 chapters 全量列表。 */
export function sliceChapters(text: string): Map<number, string> {
  const parsed = parseDocument(text);
  return new Map([...parsed.chaptersByNo.entries()].map(([no, chapter]) => [no, chapter.text]));
}

export function cellValue(row: MarkdownTableRow, column: number): string {
  return (row.cells[column]?.value ?? '').trim();
}

export function cellAt(row: MarkdownTableRow, aliases: string[]): string {
  const index = findColumn(row.header, aliases);
  return index >= 0 ? cellValue(row, index) : '';
}

export interface LabeledItem {
  code: string;
  fields: Record<string, string>;
  start: number;
}

/**
 * 解析 `指标编码：M001` 形式的历史列表写法。
 * 每个编码到下一个编码之间的 `字段：值` 归入当前条目。
 */
export function parseLabeledItems(
  chapter: string,
  codePattern: RegExp,
  fieldAliases: Record<string, string[]>,
): LabeledItem[] {
  const matches = [...chapter.matchAll(codePattern)];
  const items: LabeledItem[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const code = normalizeCode(match[1]);
    if (!code) continue;
    const start = match.index ?? 0;
    const end = index + 1 < matches.length ? matches[index + 1].index ?? chapter.length : chapter.length;
    const body = chapter.slice(start, end);
    const fields: Record<string, string> = {};
    for (const line of body.split(/\r?\n/).slice(1)) {
      const field = line.match(/^\s*[-*]?\s*([^：:|]{2,24})\s*[：:]\s*(.+?)\s*$/);
      if (!field) continue;
      const label = field[1].replace(/^#+\s*/, '').trim();
      let matchedName: string | undefined;
      let matchedScore = -1;
      for (const [name, aliases] of Object.entries(fieldAliases)) {
        for (const alias of aliases) {
          const score = label === alias ? 10_000 + alias.length : label.includes(alias) ? alias.length : -1;
          if (score > matchedScore) {
            matchedScore = score;
            matchedName = name;
          }
        }
      }
      if (matchedName) fields[matchedName] = field[2].trim();
    }
    items.push({ code, fields, start });
  }
  return items;
}
