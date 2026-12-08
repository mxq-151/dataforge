/**
 * 需求模型 → Markdown 受控章节投影（纯函数）。
 *
 * 第 5/6/7 章整体由模型托管；第 9 章只替换验收/交付标记区块，保留其他
 * 交付计划叙述。投影是幂等的：同模型重复生成得到完全相同的文本。
 */
import { DOC_CHAPTERS } from '../requirement-document/outline';
import { fieldsForKind, type RequirementFieldDefinition } from '../requirement-document/dictionary';
import type { RequirementKind } from '../requirement-document/types';
import type { RequirementModel, RequirementModelItem } from './types';

export const MODEL_BLOCK_START = '<!-- DATAFORGE_REQUIREMENT_MODEL_START -->';
export const MODEL_BLOCK_END = '<!-- DATAFORGE_REQUIREMENT_MODEL_END -->';

const CHAPTER_BY_COLLECTION = {
  indicators: 5,
  cleaningRules: 6,
  qualityRules: 7,
  acceptanceItems: 9,
  deliveryObjects: 9,
} as const;

function escapeCell(value: string): string {
  return String(value ?? '')
    .replace(/\r?\n/g, '<br>')
    .replace(/\|/g, '\\|')
    .trim();
}

function itemLabel(item: RequirementModelItem): string {
  return item.name || item.fields.name || item.code;
}

interface ProjectedColumn {
  key: string;
  label: string;
}

const IDENTITY_COLUMNS: ProjectedColumn[] = [
  { key: 'proposedId', label: 'proposedId' },
  { key: 'assetId', label: '资产/提议 ID' },
  { key: 'status', label: '状态' },
]

const EXTRA_COLUMNS: Record<RequirementKind, ProjectedColumn[]> = {
  metric: [
    { key: 'sourceFields', label: '来源字段' },
    { key: 'refresh', label: '更新频率' },
    { key: 'additivity', label: '可加性' },
  ],
  cleaning: [
    { key: 'targetLevel', label: '目标层级' },
    { key: 'params', label: 'params' },
    { key: 'scope', label: '范围' },
    { key: 'idempotency', label: '幂等性' },
    { key: 'materialization', label: '物化方式' },
  ],
  quality: [
    { key: 'trigger', label: '触发方式' },
    { key: 'targetKind', label: '目标类型' },
    { key: 'threshold', label: '阈值' },
  ],
  design: [],
}

function columnsFor(kind: RequirementKind): ProjectedColumn[] {
  const fields = fieldsForKind(kind)
  const preferred = kind === 'metric'
    ? ['code', 'name', 'meaning', 'domain', 'caliber', 'grain', 'time', 'drill', 'filter', 'source', 'unit', 'precision', 'owner']
    : kind === 'cleaning'
      ? ['code', 'name', 'phase', 'action', 'sourceTable', 'targetTable', 'sourceFields', 'targetFields', 'target', 'expression', 'exception', 'priority', 'version', 'rulesetCode', 'cleaningVersion']
      : ['code', 'name', 'type', 'target', 'severity', 'expression', 'handling', 'owner'];
  const primary = preferred.map((key) => fields.find((field) => field.key === key))
    .filter((field): field is RequirementFieldDefinition => Boolean(field))
    .map((field) => ({ key: field.key, label: field.label }))
  const included = new Set(primary.map((column) => column.key))
  const missingRequired = fields
    .filter((field) => field.requiredInDefinition && field.key !== 'code' && !included.has(field.key))
    .map((field) => ({ key: field.key, label: field.label }))
  return [...primary, ...missingRequired, ...IDENTITY_COLUMNS, ...EXTRA_COLUMNS[kind]]
}

function valueFor(item: RequirementModelItem, key: string): string {
  if (key === 'code') return item.code;
  if (key === 'name') return item.name ?? item.fields.name ?? '';
  if (key === 'assetId') return item.assetId ?? '';
  if (key === 'proposedId') return item.proposedId ?? '';
  if (key === 'status') return item.fields.status ?? (item.proposedId ? '拟新增' : item.assetId ? '已存在' : '');
  return item.fields[key] ?? '';
}

function tableFor(items: RequirementModelItem[], kind: RequirementKind): string {
  const columns = columnsFor(kind);
  const lines = [
    `| ${columns.map((column) => column.label).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const item of items) {
    lines.push(`| ${columns.map((column) => escapeCell(valueFor(item, column.key))).join(' | ')} |`);
  }
  return lines.join('\n');
}

function questionsBlock(model: RequirementModel): string {
  if (model.openQuestions.length === 0) return '';
  return [
    '### 待确认问题索引',
    '| 问题编号 | 待确认问题 | 分类 | 是否阻断 | 影响 | 状态 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...model.openQuestions.map((question) =>
      `| ${escapeCell(question.code)} | ${escapeCell(question.question)} | ${escapeCell(question.category ?? 'other')} | ${question.blocking ? '是' : '否'} | ${escapeCell((question.affects ?? []).join('、'))} | ${escapeCell(question.status ?? 'open')} |`,
    ),
  ].join('\n');
}

function chapterBody(model: RequirementModel, no: number): string {
  if (no === 5) return tableFor(model.indicators, 'metric');
  if (no === 6) return tableFor(model.cleaningRules, 'cleaning');
  if (no === 7) return tableFor(model.qualityRules, 'quality');
  return '';
}

function splitChapters(document: string): Array<{ no: number; start: number; end: number; heading: string; body: string }> {
  const marks = [...document.matchAll(/^##[ \t]*(\d+)\.(?!\d)[ \t]*([^\n]*)$/gm)];
  return marks.map((match, index) => {
    const start = match.index ?? 0;
    const end = index + 1 < marks.length ? marks[index + 1].index ?? document.length : document.length;
    const heading = match[0];
    const full = document.slice(start, end);
    const bodyStart = heading.length;
    return { no: Number(match[1]), start, end, heading, body: full.slice(bodyStart) };
  });
}

function deliveryBlock(model: RequirementModel): string {
  const acceptance = model.acceptanceItems.map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.criteria ? `；验收标准=${item.fields.criteria}` : ''}`,
  );
  const objects = model.deliveryObjects.map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.path ? `；路径=${item.fields.path}` : ''}`,
  );
  return [
    MODEL_BLOCK_START,
    '### 验收项（结构化模型投影）',
    ...(acceptance.length ? acceptance : ['- 暂无']),
    '',
    '### 交付对象（结构化模型投影）',
    ...(objects.length ? objects : ['- 暂无']),
    MODEL_BLOCK_END,
  ].join('\n');
}

function replaceDeliveryBlock(chapter: string, block: string): string {
  const start = chapter.indexOf(MODEL_BLOCK_START);
  const endMarker = chapter.indexOf(MODEL_BLOCK_END);
  if (start >= 0 && endMarker >= start) {
    const end = endMarker + MODEL_BLOCK_END.length;
    return `${chapter.slice(0, start)}${block}${chapter.slice(end)}`;
  }
  return `${chapter.trimEnd()}\n\n${block}\n`;
}

/** 以现有文档为底，替换模型托管章节；缺少固定章节时只返回原文档，由校验器报错。 */
export function projectRequirementModel(model: RequirementModel, baseDocument: string): string {
  const chapters = splitChapters(baseDocument);
  if (chapters.length === 0) return baseDocument;
  let output = baseDocument;
  // 从后向前替换，避免前面的长度变化影响后续偏移。
  for (const chapter of [...chapters].reverse()) {
    const expected = DOC_CHAPTERS.find((item) => item.no === chapter.no);
    if (!expected) continue;
    if ([5, 6, 7].includes(chapter.no)) {
      const body = `\n\n${chapterBody(model, chapter.no)}\n`;
      output = `${output.slice(0, chapter.start)}${chapter.heading}${body}${output.slice(chapter.end)}`;
    } else if (chapter.no === 9) {
      const body = replaceDeliveryBlock(chapter.body, deliveryBlock(model));
      output = `${output.slice(0, chapter.start)}${chapter.heading}${body}${output.slice(chapter.end)}`;
    } else if (chapter.no === 1) {
      const start = chapter.body.indexOf('### 待确认问题索引');
      let prefix = chapter.body;
      let suffix = '';
      if (start >= 0) {
        const nextHeading = /^###\s+/m.exec(chapter.body.slice(start + '### 待确认问题索引'.length));
        const end = nextHeading
          ? start + '### 待确认问题索引'.length + (nextHeading.index ?? 0)
          : chapter.body.length;
        prefix = chapter.body.slice(0, start);
        suffix = chapter.body.slice(end);
      }
      const questions = questionsBlock(model);
      const body = `${prefix.trimEnd()}${questions ? `\n\n${questions}` : ''}${suffix ? `\n\n${suffix.trimStart()}` : ''}\n`;
      output = `${output.slice(0, chapter.start)}${chapter.heading}${body}${output.slice(chapter.end)}`;
    }
  }
  return output.replace(/\n{4,}/g, '\n\n\n').trimEnd() + '\n';
}

/** 首次从固定大纲创建文档；第 1～4、8 章保留占位说明，后续由写作工具完善。 */
export function createDocumentFromRequirementModel(model: RequirementModel, domain: string): string {
  const base = DOC_CHAPTERS.map((chapter) => chapter.no === 1
    ? `## 1. 文档信息\n\n业务域：${domain}`
    : `## ${chapter.no}. ${chapter.title}\n\n（待补充）`,
  ).join('\n\n');
  return projectRequirementModel(model, base);
}

export function collectionForChapter(no: number): keyof RequirementModel | null {
  if (no === 5) return 'indicators';
  if (no === 6) return 'cleaningRules';
  if (no === 7) return 'qualityRules';
  return null;
}

export { CHAPTER_BY_COLLECTION };
