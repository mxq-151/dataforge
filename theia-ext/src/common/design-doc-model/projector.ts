/**
 * 需求模型 → Markdown 受控章节投影（纯函数）。
 *
 * 单文档两部分：
 * - 「分析需求」（第 1 部分）：业务语义，第 1.4/1.5/1.6/1.7/1.8/1.10 节由模型托管；
 * - 「数仓设计」（第 2 部分）：工程语义，2.1~2.5 全部由模型 design 段托管。
 *
 * 兼容旧 9 章格式：旧文档仍按原逻辑投影，设计轮可一次性升级为两部分结构。
 * 投影是幂等的：同模型重复生成得到完全相同的文本。
 */
import { DOC_CHAPTERS } from '../document-domain/outline';
import { fieldsForKind, type DocFieldDefinition } from '../document-domain/dictionary';
import type { DocItemKind } from '../document-domain/types';
import type { DesignDocModel, DesignDocItem } from './types';
import { defaultLayerPurpose, WAREHOUSE_DESIGN_PRINCIPLES, WAREHOUSE_LAYER_DEFINITIONS, WAREHOUSE_LAYER_ORDER } from './layers';
import {
  MERGED_DOCUMENT_INTRO,
  MERGED_DOCUMENT_MARKER,
  MERGED_DOCUMENT_PARTS,
  type MergedDocumentPart,
  type MergedDocumentSection,
} from './outline';

export const MODEL_BLOCK_START = '<!-- DATAFORGE_DESIGN_DOC_START -->';
export const MODEL_BLOCK_END = '<!-- DATAFORGE_DESIGN_DOC_END -->';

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

function itemLabel(item: DesignDocItem): string {
  return item.name || item.fields.name || item.code;
}

function activeItems(items: DesignDocItem[]): DesignDocItem[] {
  return items.filter(item => item.changeStatus !== 'removed');
}

function itemValue(item: DesignDocItem, ...keys: string[]): string {
  for (const key of keys) {
    const value = item.fields?.[key];
    if (value) return value;
  }
  return '';
}

function tableText(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(row => `| ${row.map(escapeCell).join(' | ')} |`),
  ].join('\n');
}

interface ProjectedColumn {
  key: string;
  label: string;
}

const IDENTITY_COLUMNS: ProjectedColumn[] = [
  { key: 'proposedId', label: 'proposedId' },
  { key: 'assetId', label: '资产/提议 ID' },
  { key: 'status', label: '状态' },
];

const EXTRA_COLUMNS: Record<DocItemKind, ProjectedColumn[]> = {
  metric: [
    { key: 'sourceFields', label: '来源字段' },
    { key: 'refresh', label: '更新频率' },
    { key: 'additivity', label: '可加性' },
    { key: 'caliberVersion', label: '口径版本' },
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
};

function columnsFor(kind: DocItemKind): ProjectedColumn[] {
  const fields = fieldsForKind(kind);
  const preferred = kind === 'metric'
    ? ['code', 'name', 'meaning', 'domain', 'caliber', 'grain', 'time', 'drill', 'filter', 'source', 'unit', 'precision', 'owner']
    : kind === 'cleaning'
      ? ['code', 'name', 'phase', 'action', 'sourceTable', 'targetTable', 'sourceFields', 'targetFields', 'target', 'expression', 'exception', 'priority', 'version', 'rulesetCode', 'cleaningVersion']
      : ['code', 'name', 'type', 'target', 'severity', 'expression', 'handling', 'owner'];
  const primary = preferred.map((key) => fields.find((field) => field.key === key))
    .filter((field): field is DocFieldDefinition => Boolean(field))
    .map((field) => ({ key: field.key, label: field.label }));
  const included = new Set(primary.map((column) => column.key));
  const missingRequired = fields
    .filter((field) => field.requiredInDefinition && field.key !== 'code' && !included.has(field.key))
    .map((field) => ({ key: field.key, label: field.label }));
  return [...primary, ...missingRequired, ...IDENTITY_COLUMNS, ...EXTRA_COLUMNS[kind]];
}

function valueFor(item: DesignDocItem, key: string): string {
  if (key === 'code') return item.code;
  if (key === 'name') return item.name ?? item.fields.name ?? '';
  if (key === 'assetId') return item.assetId ?? '';
  if (key === 'proposedId') return item.proposedId ?? '';
  if (key === 'status') return item.fields.status ?? (item.proposedId ? '拟新增' : item.assetId ? '已存在' : '');
  return item.fields[key] ?? '';
}

function tableFor(items: DesignDocItem[], kind: DocItemKind): string {
  const columns = columnsFor(kind);
  const lines = [
    `| ${columns.map((column) => column.label).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const item of items) {
    // removed 是保留身份/审计的墓碑，不应继续出现在可评审的正式表格中。
    if (item.changeStatus === 'removed') continue;
    lines.push(`| ${columns.map((column) => escapeCell(valueFor(item, column.key))).join(' | ')} |`);
  }
  return lines.join('\n');
}

function questionsBlock(model: DesignDocModel): string {
  if (model.openQuestions.length === 0) return '';
  return tableText(
    ['问题编号', '待确认问题', '分类', '是否阻断', '影响', '状态'],
    model.openQuestions.map((question) => [
      question.code,
      question.question,
      question.category ?? 'other',
      question.blocking ? '是' : '否',
      (question.affects ?? []).join('、'),
      question.status ?? 'open',
    ]),
  );
}

function legacyChapterBody(model: DesignDocModel, no: number): string {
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

function deliveryBlock(model: DesignDocModel): string {
  const acceptance = model.acceptanceItems.filter(item => item.changeStatus !== 'removed').map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.criteria ? `；验收标准=${item.fields.criteria}` : ''}`,
  );
  const objects = model.deliveryObjects.filter(item => item.changeStatus !== 'removed').map((item) => {
    // 物理表/分层属数仓设计侧（design.tableMappings）；需求部分只保留业务语义。
    const parts = [
      item.fields.grain ? `粒度=${item.fields.grain}` : '',
      item.fields.materializes ? `物化=${item.fields.materializes}` : '',
    ].filter(Boolean);
    return `- ${item.code}：${itemLabel(item)}${parts.length ? `（${parts.join('；')}）` : ''}`;
  });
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

// ── 合并文档：第 1 部分（分析需求）────────────────────────────────

function usageBlock(model: DesignDocModel): string {
  const objects = activeItems(model.deliveryObjects).map((item) => {
    // 粒度/承载指标/面向对象/场景都走结构化字段：写进 name 的自由文本无法被
    // 1.7 ↔ 2.5 范围校验读取，也会和表格里的字段打架。
    const parts = [
      itemValue(item, 'grain', 'granularity') ? `粒度=${itemValue(item, 'grain', 'granularity')}` : '',
      item.fields.materializes ? `承载指标=${item.fields.materializes}` : '',
      itemValue(item, 'audience', 'consumer') ? `面向=${itemValue(item, 'audience', 'consumer')}` : '',
      itemValue(item, 'scene', 'usage') ? `场景=${itemValue(item, 'scene', 'usage')}` : '',
    ].filter(Boolean);
    return `- ${item.code}：${itemLabel(item)}${parts.length ? `（${parts.join('；')}）` : ''}`;
  });
  return ['#### 业务交付对象', '', ...(objects.length ? objects : ['- 暂无'])].join('\n');
}

function acceptanceBlock(model: DesignDocModel): string {
  const items = activeItems(model.acceptanceItems).map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.criteria ? `；验收标准=${item.fields.criteria}` : ''}`,
  );
  return ['#### 验收项', '', ...(items.length ? items : ['- 暂无'])].join('\n');
}

function renderAnalysisSection(model: DesignDocModel, no: string): string {
  if (no === '1.4') return tableFor(model.indicators, 'metric');
  if (no === '1.5') return tableFor(model.cleaningRules, 'cleaning');
  if (no === '1.6') return tableFor(model.qualityRules, 'quality');
  if (no === '1.7') return usageBlock(model);
  if (no === '1.8') return acceptanceBlock(model);
  if (no === '1.10') return questionsBlock(model) || '暂无待确认问题。';
  return '';
}

// ── 合并文档：第 2 部分（数仓设计）────────────────────────────────

function designLayers(model: DesignDocModel): Array<{ code: string; purpose?: string }> {
  const mappings = model.design?.tableMappings ?? [];
  const layers = [...(model.design?.layers ?? [])] as Array<{ code: string; purpose?: string }>;
  for (const mapping of mappings) {
    if (!layers.some(layer => layer.code === mapping.layer)) layers.push({ code: mapping.layer });
  }
  return layers.sort((a, b) => {
    const ia = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(a.code);
    const ib = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(b.code);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
}

function renderDesignSection(model: DesignDocModel, no: string): string {
  const mappings = model.design?.tableMappings ?? [];
  if (no === '2.1') {
    const layers = designLayers(model);
    if (layers.length === 0) {
      return '（待设计轮定义：调用 docs_designDoc operation=design 提交 layers 与 tableMappings。）';
    }
    const countByLayer = new Map<string, number>();
    for (const mapping of mappings) countByLayer.set(mapping.layer, (countByLayer.get(mapping.layer) ?? 0) + 1);
    const lines = [tableText(
      ['层', '名称', '职责定义', '本层表数'],
      layers.map(layer => [
        layer.code,
        WAREHOUSE_LAYER_DEFINITIONS[layer.code]?.name ?? '',
        layer.purpose ?? defaultLayerPurpose(layer.code),
        String(countByLayer.get(layer.code) ?? 0),
      ]),
    )];
    const criteria = layers
      .filter(layer => (WAREHOUSE_LAYER_DEFINITIONS[layer.code]?.criteria.length ?? 0) > 0)
      .map(layer => `- **${layer.code}**：${WAREHOUSE_LAYER_DEFINITIONS[layer.code]!.criteria.join('；')}`);
    if (criteria.length) lines.push('', '选层判据（判据不满足不应建该层）：', '', ...criteria);
    lines.push('', '通用设计与覆盖原则：', '', ...WAREHOUSE_DESIGN_PRINCIPLES.map((principle, index) => `${index + 1}. ${principle}`));
    return lines.join('\n');
  }

  if (no === '2.2') {
    const metrics = activeItems(model.indicators);
    if (metrics.length === 0) return '（暂无指标）';
    if (mappings.length === 0) return '（待设计轮定义）';
    // 指标编码是本节的行主键：一个指标可能由多张物理表物化，
    // 必须聚合成唯一一行；否则同一编码重复出现，读者无法区分
    // 「口径被重复定义」与「一指标多表物化」。
    const uniqueJoin = (values: Array<string | undefined>): string =>
      [...new Set(values.map(value => String(value ?? '').trim()).filter(Boolean))].join('、');
    const rows = metrics.map((item) => {
      const matched = mappings.filter(mapping => mapping.materializes.includes(item.code));
      if (matched.length === 0) {
        return [item.code, itemLabel(item), '—', '未物化（待设计轮补充）', '—', '—', '—', '—'];
      }
      // 物化表达式是表级 SQL：单表直接渲染，多表按物理表逐条渲染一次，不重复指标定义。
      const expression = matched.length === 1
        ? matched[0].expression || '—'
        : matched
          .map(mapping => `【${mapping.layer}.${mapping.table}】${mapping.expression || '—'}`)
          .join('\n');
      return [
        item.code,
        itemLabel(item),
        uniqueJoin(matched.map(mapping => mapping.layer)) || '—',
        uniqueJoin(matched.map(mapping => `${mapping.layer}.${mapping.table}`)) || '—',
        uniqueJoin(matched.map(mapping => mapping.engine)) || '—',
        uniqueJoin(matched.map(mapping => mapping.grain || itemValue(item, 'grain', 'granularity'))) || '—',
        expression,
        uniqueJoin(matched.flatMap(mapping => mapping.sources ?? [])) || '—',
      ];
    });
    return tableText(['指标编码', '指标名称', '层', '物理表', '引擎', '粒度', '物化表达式', '上游来源表'], rows);
  }

  if (no === '2.3') {
    const items = activeItems(model.cleaningRules);
    if (items.length === 0) return '（暂无清洗规则）';
    // 设计轮提供 cleaningMappings 时按物理实现渲染；否则回退需求侧字段（旧文档兼容）。
    const mappings = model.design?.cleaningMappings ?? [];
    if (mappings.length === 0) {
      return tableText(
        ['编码', '名称', '阶段/动作', '源表', '目标表', '目标层级', '表达式', '异常处理'],
        items.map(item => [
          item.code,
          itemLabel(item),
          `${itemValue(item, 'phase')} / ${itemValue(item, 'action')}`,
          itemValue(item, 'sourceTable', 'source'),
          itemValue(item, 'targetTable'),
          itemValue(item, 'targetLevel', 'targetLayer'),
          itemValue(item, 'expression'),
          itemValue(item, 'exception', 'exceptionHandling', 'onError'),
        ]),
      );
    }
    const byRule = new Map(mappings.map(mapping => [mapping.ruleCode, mapping]));
    return tableText(
      ['编码', '名称', '源表', '目标表', '引擎', '实现表达式', '异常处理'],
      items.map((item) => {
        const mapping = byRule.get(item.code);
        if (!mapping) return [item.code, itemLabel(item), '—', '未映射（待设计轮补充）', '—', '—', '—'];
        const target = mapping.targetTable
          ? [mapping.targetLayer, mapping.targetTable].filter(Boolean).join('.')
          : '';
        return [
          item.code,
          itemLabel(item),
          mapping.sourceTable || '—',
          target || '—',
          mapping.engine || '—',
          mapping.expression || '—',
          mapping.exception || '—',
        ];
      }),
    );
  }

  if (no === '2.4') {
    const items = activeItems(model.qualityRules);
    if (items.length === 0) return '（暂无质检规则）';
    // 设计轮提供 qualityMappings 时按物理检测目标渲染；否则回退需求侧字段（旧文档兼容）。
    const mappings = model.design?.qualityMappings ?? [];
    if (mappings.length === 0) {
      return tableText(
        ['编码', '名称', '类型', '检测目标', '表达式', '严重级别', '处置'],
        items.map(item => [
          item.code,
          itemLabel(item),
          itemValue(item, 'type', 'ruleType'),
          itemValue(item, 'target'),
          itemValue(item, 'expression'),
          itemValue(item, 'severity'),
          itemValue(item, 'handling', 'remediation'),
        ]),
      );
    }
    const byRule = new Map(mappings.map(mapping => [mapping.ruleCode, mapping]));
    return tableText(
      ['编码', '名称', '类型', '检测目标', '表达式', '阈值', '严重级别', '处置', '触发'],
      items.map((item) => {
        const mapping = byRule.get(item.code);
        if (!mapping) {
          return [
            item.code,
            itemLabel(item),
            itemValue(item, 'type', 'ruleType'),
            '未映射（待设计轮补充）',
            itemValue(item, 'expression'),
            itemValue(item, 'threshold'),
            itemValue(item, 'severity'),
            itemValue(item, 'handling', 'remediation'),
            itemValue(item, 'trigger'),
          ];
        }
        const target = [mapping.targetTable, mapping.targetField].filter(Boolean).join('.');
        return [
          item.code,
          itemLabel(item),
          mapping.ruleType || itemValue(item, 'type', 'ruleType'),
          target || '—',
          mapping.expression || itemValue(item, 'expression'),
          mapping.threshold || itemValue(item, 'threshold'),
          mapping.severity || itemValue(item, 'severity'),
          mapping.handling || itemValue(item, 'handling', 'remediation'),
          mapping.trigger || itemValue(item, 'trigger'),
        ];
      }),
    );
  }

  if (no === '2.5') {
    const deliveries = activeItems(model.deliveryObjects);
    if (deliveries.length === 0) return '（暂无交付对象）';
    const rows = deliveries.map((item) => {
      const matched = mappings.filter(mapping => mapping.deliveryCode === item.code);
      const tables = matched.map(mapping => `${mapping.layer}.${mapping.table}`);
      const sources = [...new Set(matched.flatMap(mapping => mapping.sources ?? []))];
      const materializes = [...new Set(matched.flatMap(mapping => mapping.materializes ?? []))];
      return [
        item.code,
        itemLabel(item),
        itemValue(item, 'grain') || '—',
        tables.length ? tables.join('<br>') : '—',
        sources.length ? sources.join(', ') : '—',
        materializes.length ? materializes.join(', ') : '—',
      ];
    });
    const blocks = [tableText(['交付对象', '名称', '业务粒度', '物理表', '上游来源', '物化指标'], rows)];
    // 中间层物理表（ods/dim/dwd/dws）不绑定业务交付对象，单独成表，避免只能靠伪造交付对象表达。
    const intermediate = mappings
      .filter(mapping => !mapping.deliveryCode)
      .sort((left, right) => {
        const ia = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(left.layer);
        const ib = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(right.layer);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || left.table.localeCompare(right.table);
      });
    if (intermediate.length > 0) {
      blocks.push('', '#### 中间层物理表（非交付对象）', '', tableText(
        ['层', '物理表', '粒度', '上游来源', '物化指标'],
        intermediate.map(mapping => [
          mapping.layer,
          `${mapping.layer}.${mapping.table}`,
          mapping.grain || '—',
          (mapping.sources ?? []).length ? (mapping.sources ?? []).join(', ') : '—',
          (mapping.materializes ?? []).length ? (mapping.materializes ?? []).join(', ') : '—',
        ]),
      ));
    }
    return blocks.join('\n');
  }

  return '';
}

function renderManagedSection(model: DesignDocModel, no: string): string {
  return no.startsWith('2.') ? renderDesignSection(model, no) : renderAnalysisSection(model, no);
}

function sectionText(model: DesignDocModel, section: MergedDocumentSection): string {
  return `### ${section.no} ${section.title}\n\n${renderManagedSection(model, section.no)}`;
}

// ── 合并文档：投影 ───────────────────────────────────────────────

/** 当前文档是否采用合并两部分结构。 */
export function isMergedDesignDoc(document: string): boolean {
  return document.includes(MERGED_DOCUMENT_MARKER)
    || (/^##[ \t]+1\.[ \t]*分析需求[ \t]*$/m.test(document) && /^##[ \t]+2\.[ \t]*数仓设计[ \t]*$/m.test(document));
}

function splitParts(document: string): Array<{ no: number; title: string; start: number; end: number; text: string }> {
  const marks = [...document.matchAll(/^##[ \t]+(\d+)\.[ \t]*([^\n]*)$/gm)];
  return marks.map((match, index) => {
    const start = match.index ?? 0;
    const end = index + 1 < marks.length ? marks[index + 1].index ?? document.length : document.length;
    return { no: Number(match[1]), title: match[2].trim(), start, end, text: document.slice(start, end) };
  });
}

function projectMergedPart(model: DesignDocModel, partText: string, part: MergedDocumentPart): string {
  const marks = [...partText.matchAll(/^###[ \t]+(\d+)\.(\d+)[ \t]*([^\n]*)$/gm)];
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  marks.forEach((match, index) => {
    const key = `${match[1]}.${match[2]}`;
    const section = part.sections.find(item => item.no === key);
    if (!section?.managed) return;
    const start = match.index ?? 0;
    const end = index + 1 < marks.length ? marks[index + 1].index ?? partText.length : partText.length;
    replacements.push({ start, end, text: `${sectionText(model, section)}\n\n` });
  });
  let text = partText;
  // 从后向前替换，避免前面的长度变化影响后续偏移。
  for (const replacement of replacements.reverse()) {
    text = `${text.slice(0, replacement.start)}${replacement.text}${text.slice(replacement.end)}`;
  }
  for (const section of part.sections) {
    if (!section.managed) continue;
    const heading = new RegExp(`^###[ \\t]+${section.no.replace('.', '\\.')}(?:[ \\t]|$)`, 'm');
    if (!heading.test(text)) {
      text = `${text.trimEnd()}\n\n${sectionText(model, section)}\n`;
    }
  }
  return text;
}

function renderPart(model: DesignDocModel, part: MergedDocumentPart): string {
  const lines = [`## ${part.no}. ${part.title}`, ''];
  for (const section of part.sections) {
    lines.push(`### ${section.no} ${section.title}`, '', section.managed ? renderManagedSection(model, section.no) : section.placeholder, '');
  }
  return lines.join('\n').trimEnd();
}

function tidyDocument(output: string): string {
  return `${output.replace(/\n{4,}/g, '\n\n\n').trimEnd()}\n`;
}

function projectMergedDocument(model: DesignDocModel, document: string): string {
  let output = document;
  const parts = splitParts(output);
  for (const part of [...parts].reverse()) {
    const definition = MERGED_DOCUMENT_PARTS.find(item => item.no === part.no);
    if (!definition) continue;
    output = `${output.slice(0, part.start)}${projectMergedPart(model, part.text, definition)}${output.slice(part.end)}`;
  }
  for (const definition of MERGED_DOCUMENT_PARTS) {
    if (!parts.some(part => part.no === definition.no)) {
      output = `${output.trimEnd()}\n\n${renderPart(model, definition)}\n`;
    }
  }
  return tidyDocument(output);
}

// ── 旧 9 章格式：兼容投影 ────────────────────────────────────────

function projectLegacyDocument(model: DesignDocModel, baseDocument: string): string {
  const chapters = splitChapters(baseDocument);
  if (chapters.length === 0) return baseDocument;
  let output = baseDocument;
  // 从后向前替换，避免前面的长度变化影响后续偏移。
  for (const chapter of [...chapters].reverse()) {
    const expected = DOC_CHAPTERS.find((item) => item.no === chapter.no);
    if (!expected) continue;
    if ([5, 6, 7].includes(chapter.no)) {
      const body = `\n\n${legacyChapterBody(model, chapter.no)}\n`;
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

/** 以现有文档为底，替换模型托管章节；缺少固定章节时只返回原文档，由校验器报错。 */
export function projectDesignDocModel(model: DesignDocModel, baseDocument: string): string {
  if (isMergedDesignDoc(baseDocument)) return projectMergedDocument(model, baseDocument);
  return projectLegacyDocument(model, baseDocument);
}

// ── 文档骨架 ────────────────────────────────────────────────────

function buildMergedBase(domain: string, overrides: Record<string, string> = {}): string {
  const lines = [
    `# ${domain} 需求与数仓设计文档`,
    '',
    MERGED_DOCUMENT_MARKER,
    '',
    MERGED_DOCUMENT_INTRO,
    '',
  ];
  for (const part of MERGED_DOCUMENT_PARTS) {
    lines.push(`## ${part.no}. ${part.title}`, '');
    for (const section of part.sections) {
      lines.push(`### ${section.no} ${section.title}`, '', overrides[section.no] ?? section.placeholder, '');
    }
  }
  return lines.join('\n');
}

/** 首次从固定大纲创建合并文档；自由章节保留占位说明，后续由写作工具完善。 */
export function createDocumentFromDesignDocModel(model: DesignDocModel, domain: string): string {
  return projectDesignDocModel(model, buildMergedBase(domain));
}

/** 旧 9 章文档 → 合并两部分结构：搬运自由章节正文，托管章节由模型重新投影。 */
export function upgradeDesignDocument(model: DesignDocModel, legacyDocument: string, domain: string): string {
  const chapters = splitChapters(legacyDocument);
  const carried = (no: number): string => {
    const body = chapters.find(chapter => chapter.no === no)?.body.trim();
    return body || '（待补充）';
  };
  return projectDesignDocModel(model, buildMergedBase(domain, {
    '1.1': carried(2),
    '1.2': carried(3),
    '1.3': carried(4),
    '1.9': carried(8),
  }));
}

export function collectionForChapter(no: number): keyof DesignDocModel | null {
  if (no === 5) return 'indicators';
  if (no === 6) return 'cleaningRules';
  if (no === 7) return 'qualityRules';
  return null;
}

export { CHAPTER_BY_COLLECTION };
