/**
 * 需求文档的唯一只读投影：章节 → 表格 → 表分类 → 条目行。
 * 本模块不判断“能否定稿”，只保留事实和可定位的解析问题。
 */
import {
  cellValue,
  findColumn,
  looksLikeCode,
  normalizeCode,
  parseDocument,
  parseLabeledItems,
} from './markdown';
import {
  REFERENCE_COLUMN_ALIASES,
  REQUIREMENT_FIELDS,
  fieldsForKind,
  kindForChapter,
} from './dictionary';
import type {
  DocumentParseIssue,
  EntryRow,
  FieldDefinition,
  LabeledEntry,
  MarkdownTable,
  RequirementChapterNo,
  RequirementDocumentModel,
  RequirementKind,
  SourcePosition,
  TableClassification,
} from './types';

function classifyTable(
  table: MarkdownTable,
  kind: RequirementKind | undefined,
): TableClassification {
  const columns: Record<string, number> = {};
  const matched: FieldDefinition[] = [];
  for (const definition of kind ? fieldsForKind(kind) : REQUIREMENT_FIELDS) {
    const index = findColumn(table.header, definition.aliases);
    if (index < 0 || Object.prototype.hasOwnProperty.call(columns, definition.key)) continue;
    columns[definition.key] = index;
    matched.push(definition);
  }
  const hasItemIdentity = columns.code !== undefined || columns.name !== undefined;
  const definitionFields = matched.filter(field =>
    field.key !== 'code' &&
    field.key !== 'name' &&
    field.key !== 'status',
  );
  const hasDefinitionFields = definitionFields.length > 0;
  const referenceOnly = !hasDefinitionFields && table.header.every(header =>
    REFERENCE_COLUMN_ALIASES.some(alias => header.includes(alias)) ||
    (kind && fieldsForKind(kind).some(field =>
      ['code', 'name'].includes(field.key) && field.aliases.some(alias => header.includes(alias)),
    )),
  );
  const landingOnly = !hasDefinitionFields && table.header.some(header =>
    /落位|实现文件|代码文件|交付路径|验收/.test(header),
  );

  if (!kind) {
    return { role: 'unknown', columns, hasItemIdentity, hasDefinitionFields, reason: 'chapter-without-requirement-kind' };
  }
  if (hasDefinitionFields) {
    return {
      role: 'definition', kind, columns, hasItemIdentity, hasDefinitionFields,
      reason: `matched-definition-fields:${definitionFields.map(field => field.key).join(',')}`,
    };
  }
  if (landingOnly) {
    return { role: 'landing', kind, columns, hasItemIdentity, hasDefinitionFields, reason: 'landing-columns-only' };
  }
  if (referenceOnly || hasItemIdentity) {
    return { role: 'reference', kind, columns, hasItemIdentity, hasDefinitionFields, reason: 'identity-and-reference-columns-only' };
  }
  return { role: 'unknown', kind, columns, hasItemIdentity, hasDefinitionFields, reason: 'no-recognizable-item-fields' };
}

function sourceOf(
  chapterNo: number,
  chapterLine: number,
  table: MarkdownTable,
  line: number,
  column?: number,
): SourcePosition {
  return {
    chapter: chapterNo as RequirementChapterNo,
    chapterLine,
    tableLine: table.headerLine,
    line,
    ...(column === undefined ? {} : { column }),
  };
}

const LABELED_CODE_PATTERNS: Record<number, RegExp> = {
  5: /指标编码\s*[：:]\s*`?([A-Za-z0-9][A-Za-z0-9_.:-]*)`?/g,
  6: /(?:清洗规则编码|规则编码|编码)\s*[：:]\s*`?([A-Za-z0-9][A-Za-z0-9_.:-]*)`?/g,
  7: /(?:质检规则编码|质量规则编码|规则编码|编码)\s*[：:]\s*`?([A-Za-z0-9][A-Za-z0-9_.:-]*)`?/g,
  8: /(?:设计编码|实体编码|模型编码|编码)\s*[：:]\s*`?([A-Za-z0-9][A-Za-z0-9_.:-]*)`?/g,
};

export function parseRequirementDocument(text: string): RequirementDocumentModel {
  const parsed = parseDocument(text);
  const classifications: RequirementDocumentModel['classifications'] = [];
  const entries: EntryRow[] = [];
  const labeledEntries: LabeledEntry[] = [];
  const issues: DocumentParseIssue[] = [];

  for (const chapter of parsed.chapters) {
    const kind = kindForChapter(chapter.no);
    if (!kind) continue;
    for (const table of chapter.tables) {
      const classification = classifyTable(table, kind);
      table.chapter = chapter.no as RequirementChapterNo;
      classifications.push({ table, classification });
      if (classification.role === 'unknown' && !classification.hasItemIdentity) continue;

      for (const row of table.rows) {
        const codeColumn = classification.columns.code;
        const nameColumn = classification.columns.name;
        const rawCode = codeColumn === undefined ? '' : cellValue(row, codeColumn);
        const code = normalizeCode(rawCode);
        const name = nameColumn === undefined ? undefined : cellValue(row, nameColumn) || undefined;
        const targetTable = kind === 'design' && classification.columns.table !== undefined
          ? cellValue(row, classification.columns.table)
          : '';
        if (!code && !name && !targetTable) {
          // 引用/落位表允许只有说明或空单元格；只有业务定义表缺编码才是解析问题。
          if (classification.role === 'definition') {
            issues.push({
              code: 'E_TABLE_CODE_MISSING',
              message: `第 ${chapter.no} 章条目行缺少有效稳定编码`,
              source: sourceOf(chapter.no, chapter.line, table, row.line),
            });
          }
          continue;
        }
        if (code && !looksLikeCode(code) && classification.role === 'definition') {
          issues.push({
            code: 'E_TABLE_CODE_INVALID',
            message: `第 ${chapter.no} 章存在无效编码「${code}」`,
            rawCode: code,
            source: sourceOf(chapter.no, chapter.line, table, row.line, codeColumn),
          });
          continue;
        }

        const fields: Record<string, string> = {};
        for (const [key, column] of Object.entries(classification.columns)) {
          const value = cellValue(row, column);
          if (value) fields[key] = value;
        }
        const extraFields: Record<string, string> = {};
        table.header.forEach((header, column) => {
          if (!header || Object.values(classification.columns).includes(column)) return;
          const value = cellValue(row, column);
          if (value) extraFields[header] = value;
        });
        entries.push({
          kind,
          chapter: chapter.no as RequirementChapterNo,
          table,
          row,
          classification,
          code,
          name,
          fields,
          extraFields,
          source: sourceOf(chapter.no, chapter.line, table, row.line, codeColumn),
        });
      }
    }

    const pattern = LABELED_CODE_PATTERNS[chapter.no];
    if (!pattern) continue;
    const aliases = Object.fromEntries(
      fieldsForKind(kind)
        .filter(field => field.key !== 'code')
        .map(field => [field.key, field.aliases]),
    );
    for (const item of parseLabeledItems(chapter.text, pattern, aliases)) {
      const line = chapter.line + chapter.text.slice(0, item.start).split(/\r?\n/).length - 1;
      labeledEntries.push({
        kind,
        chapter: chapter.no as RequirementChapterNo,
        code: item.code,
        fields: item.fields,
        source: { chapter: chapter.no as RequirementChapterNo, chapterLine: chapter.line, line },
      });
    }
  }

  return { parsed, classifications, entries, labeledEntries, issues };
}

export function entriesOfKind(model: RequirementDocumentModel, kind: RequirementKind): EntryRow[] {
  return model.entries.filter(entry => entry.kind === kind);
}

export function definitionRowsOfKind(model: RequirementDocumentModel, kind: RequirementKind): EntryRow[] {
  return entriesOfKind(model, kind).filter(entry => entry.classification.role === 'definition');
}
