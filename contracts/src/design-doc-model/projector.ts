/**
 * 需求模型 → Markdown 受控章节投影（纯函数）。
 *
 * 单文档两部分（merged-v2，对齐后端 DesignDocContractParser）：
 * - 「分析需求」（第 1 部分）：业务叙述与交付/验收/待确认清单，不再重复指标/清洗/质检表格；
 * - 「数仓设计」（第 2 部分）：2.1~2.7 全部由模型 design 段托管，其中 2.2~2.7 每节唯一一张表，
 *   列头与单元格格式严格按后端语料解析要求输出（可选单元格留空，禁止「—」）。
 *
 * 兼容旧 9 章格式与旧 merged-v1 两部分文档：设计轮/写入时自动迁移到 merged-v2。
 * 投影是幂等的：同模型重复生成得到完全相同的文本。
 */
import { DOC_CHAPTERS } from '../document-domain/outline';
import type { DocItemKind } from '../document-domain/types';
import type { DesignDocModel, DesignDocItem } from './types';
import { defaultLayerPurpose, WAREHOUSE_DESIGN_PRINCIPLES, WAREHOUSE_LAYER_DEFINITIONS, WAREHOUSE_LAYER_ORDER } from './layers';
import {
  DESIGN_BACKEND_EMPTY_CELL,
  DESIGN_EMPTY_CELL,
  DESIGN_LIST_SEPARATOR,
  WAREHOUSE_DESIGN_TABLE_SPECS,
  buildTableDatabaseIndex,
  buildTableLayerIndex,
  canonicalTableRef,
  formatFieldAliases,
  formatMetricAliases,
  formatMetricSourceTable,
  formatMetricTimeBinding,
  formatMetricWindowSpec,
  formatSliceableBy,
  formatValueDomainUsedBy,
  formatValueDomainValues,
  displayFieldReference,
  isCanonicalTableReference,
  isDerivedCleaningRule,
  mergeMetricDefinition,
  metricIndicatorUsesExtendedColumns,
  normalizeDesignTableName,
  normalizeMetricFreshness,
  normalizeTableReferenceList,
  parseDesignCellList,
  parseTableReference,
  resolveCleaningTargetLevel,
  resolveMetricDerivation,
  resolveMetricSourceSpec,
  resolveQualityAcceptance,
  resolveQualityDesignFields,
} from './design-spec';
import { normalizeCleaningAction, normalizeQualityRuleType, normalizeQualitySeverity } from './record-gate';
import {
  LEGACY_MERGED_DOCUMENT_MARKER,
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

interface AnalysisColumn {
  label: string;
  value: (item: DesignDocItem) => string;
}

function naturalCell(value: string | undefined): string {
  const text = String(value ?? '').trim();
  return text || DESIGN_EMPTY_CELL;
}

/** 2.2~2.7 参与后端语料解析的单元格：未声明/占位符一律留空（后端只把空白视为空）。 */
function backendCell(value: string | undefined): string {
  const text = String(value ?? '').trim();
  return text && !/^[-—–]+$/.test(text) ? text : DESIGN_BACKEND_EMPTY_CELL;
}

const QUALITY_TYPE_LABELS: Record<string, string> = {
  NOT_NULL: '非空校验',
  PRIMARY_KEY_UNIQUE: '唯一性校验',
  VALUE_RANGE: '取值范围校验',
  ROW_COUNT_FLUCTUATION: '行数波动校验',
  ROW_COUNT_MOM: '行数环比校验',
  UPSTREAM_DOWNSTREAM_RECON: '上下游对账',
  METRIC_CONSISTENCY: '指标一致性校验',
  VALUE_DOMAIN_CONFORM: '值域一致性校验',
  UNIQUE_KEY: '唯一键校验',
  FOREIGN_KEY: '外键校验',
  REGEX_FORMAT: '正则格式校验',
};

/**
 * 第 1 部分「分析需求」的表格列：面向业务评审，以自然语言描述为主。
 * 物理表、引擎、SQL 实现、动作/类型词表等工程细节留给第 2 部分「数仓设计」，
 * 这里只保留与第 2 部分对齐所需的编码/名称以及业务语义。
 */
const ANALYSIS_COLUMNS: Record<DocItemKind, AnalysisColumn[]> = {
  metric: [
    { label: '指标名称', value: item => itemLabel(item) },
    { label: '业务含义', value: item => naturalCell(itemValue(item, 'meaning', 'businessMeaning', 'definition')) },
    { label: '所属业务域', value: item => naturalCell(itemValue(item, 'domain', 'domainCode')) },
    { label: '计算口径', value: item => naturalCell(itemValue(item, 'caliber', 'expression')) },
    { label: '分析维度', value: item => naturalCell(itemValue(item, 'drill', 'dimensions')) },
    { label: '过滤条件', value: item => naturalCell(itemValue(item, 'filter')) },
    {
      label: '数据时效',
      value: (item) => {
        const raw = itemValue(item, 'refresh', 'updateFrequency', 'freshness', 'dataFreshness');
        return naturalCell(normalizeMetricFreshness(raw) || raw);
      },
    },
    {
      label: '单位与精度',
      value: (item) => {
        const unit = itemValue(item, 'unit');
        const precision = itemValue(item, 'precision');
        if (unit && precision) return `${unit}（${precision}）`;
        return naturalCell(unit || precision);
      },
    },
    { label: '负责人', value: item => naturalCell(itemValue(item, 'owner')) },
  ],
  cleaning: [
    { label: '规则名称', value: item => itemLabel(item) },
    { label: '业务含义', value: item => naturalCell(itemValue(item, 'meaning', 'businessMeaning', 'description')) },
    { label: '清洗对象', value: item => naturalCell(itemValue(item, 'target', 'targetTable', 'sourceTable')) },
    { label: '清洗规则说明', value: item => naturalCell(itemValue(item, 'expression')) },
    { label: '执行时机', value: item => naturalCell(itemValue(item, 'phase')) },
    { label: '优先级', value: item => naturalCell(itemValue(item, 'priority')) },
    { label: '生效版本', value: item => naturalCell(itemValue(item, 'version')) },
  ],
  quality: [
    { label: '规则名称', value: item => itemLabel(item) },
    { label: '业务含义', value: item => naturalCell(itemValue(item, 'meaning', 'businessMeaning', 'description')) },
    { label: '质检对象', value: item => naturalCell(itemValue(item, 'target')) },
    {
      label: '检查方式',
      value: (item) => {
        const raw = itemValue(item, 'type', 'ruleType');
        if (!raw) return DESIGN_EMPTY_CELL;
        const canonical = normalizeQualityRuleType(raw) || raw.toUpperCase();
        return QUALITY_TYPE_LABELS[canonical] ?? raw;
      },
    },
    { label: '检查说明', value: item => naturalCell(itemValue(item, 'expression')) },
    {
      label: '严重级别',
      value: (item) => {
        const raw = itemValue(item, 'severity');
        return raw ? (normalizeQualitySeverity(raw) || raw) : DESIGN_EMPTY_CELL;
      },
    },
    { label: '负责人', value: item => naturalCell(itemValue(item, 'owner')) },
  ],
  design: [],
};

function tableFor(items: DesignDocItem[], kind: DocItemKind): string {
  const columns = ANALYSIS_COLUMNS[kind];
  const lines = [
    `| ${columns.map((column) => column.label).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const item of items) {
    lines.push(`| ${columns.map((column) => escapeCell(column.value(item))).join(' | ')} |`);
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

/** 旧 9 章兼容：分析需求只呈现业务清洗规则，派生字段类清洗属于技术实现，仅在 2.3 数仓设计呈现。 */
function analysisCleaningItems(items: DesignDocItem[]): DesignDocItem[] {
  return items.filter(item => !isDerivedCleaningRule(item));
}

function legacyChapterBody(model: DesignDocModel, no: number): string {
  if (no === 5) return tableFor(model.indicators, 'metric');
  if (no === 6) return tableFor(analysisCleaningItems(model.cleaningRules), 'cleaning');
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
  const acceptance = model.acceptanceItems.map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.criteria ? `；验收标准=${item.fields.criteria}` : ''}`,
  );
  const objects = model.deliveryObjects.map((item) => {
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
  const objects = model.deliveryObjects.map((item) => {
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
  const items = model.acceptanceItems.map((item) =>
    `- ${item.code}：${itemLabel(item)}${item.fields.criteria ? `；验收标准=${item.fields.criteria}` : ''}`,
  );
  return ['#### 验收项', '', ...(items.length ? items : ['- 暂无'])].join('\n');
}

function renderAnalysisSection(model: DesignDocModel, no: string): string {
  if (no === '1.4') return usageBlock(model);
  if (no === '1.5') return acceptanceBlock(model);
  if (no === '1.7') return questionsBlock(model) || '暂无待确认问题。';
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

function specHeaders(id: string, includeExtensions = false): string[] {
  const spec = WAREHOUSE_DESIGN_TABLE_SPECS.find(item => item.id === id);
  if (!spec) return [];
  const columns = [...spec.columns, ...(includeExtensions ? (spec.extensionColumns ?? []) : [])];
  return columns.map(column => column.label);
}

/** 2.2 来源表单元格：优先按 sourceSpec / 多来源语法规范化（保留 branchFilter/timeField/drillableFields 元数据），单表保持既有库名补全逻辑。 */
function metricSourceTableCell(fields: Record<string, string> | undefined, databaseIndex: Map<string, string>): string {
  const source = fields ?? {};
  const resolution = resolveMetricSourceSpec(source);
  if (resolution.spec) {
    const canonicalSources = resolution.spec.sources.map((ref) => {
      const table = isCanonicalTableReference(ref.table)
        ? ref.table
        : (() => {
            const bare = normalizeDesignTableName(ref.table);
            return bare && databaseIndex.get(bare) ? `${databaseIndex.get(bare)}.${bare}` : ref.table;
          })();
      return { ...ref, table };
    });
    return formatMetricSourceTable({ ...resolution.spec, sources: canonicalSources });
  }
  const rawSourceTable = String(source.sourceTable ?? '').trim();
  if (!rawSourceTable) return '';
  const sourceBare = normalizeDesignTableName(rawSourceTable);
  return isCanonicalTableReference(rawSourceTable)
    ? rawSourceTable
    : (sourceBare && databaseIndex.get(sourceBare) ? `${databaseIndex.get(sourceBare)}.${sourceBare}` : rawSourceTable);
}

function compareDesignMappings(
  left: { layer: string; table: string },
  right: { layer: string; table: string },
): number {
  const ia = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(left.layer);
  const ib = (WAREHOUSE_LAYER_ORDER as readonly string[]).indexOf(right.layer);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || left.table.localeCompare(right.table);
}

function renderDesignSection(model: DesignDocModel, no: string): string {
  const mappings = model.design?.tableMappings ?? [];
  if (no === '2.1') {
    const layers = designLayers(model);
    if (layers.length === 0) {
      return '（待设计轮定义：调用 docs_designDoc operation=design 提交 layers 与 tableMappings。）';
    }
    const rows = layers.map((layer) => {
      const definition = WAREHOUSE_LAYER_DEFINITIONS[layer.code];
      const tables = mappings
        .filter(mapping => mapping.layer === layer.code)
        .map(mapping => canonicalTableRef(mapping.database || mapping.layer, mapping.table))
        .filter(Boolean)
        .sort();
      return [
        layer.code,
        definition?.name ?? DESIGN_EMPTY_CELL,
        layer.purpose?.trim() || defaultLayerPurpose(layer.code) || DESIGN_EMPTY_CELL,
        definition?.criteria.length ? definition.criteria.join('；') : DESIGN_EMPTY_CELL,
        String(tables.length),
        tables.length ? tables.join(DESIGN_LIST_SEPARATOR) : DESIGN_EMPTY_CELL,
      ];
    });
    const lines = [tableText(specHeaders('layers'), rows)];
    const grainEntities = model.design?.grainVocabulary?.entities ?? [];
    const grainRollups = model.design?.grainVocabulary?.rollups ?? [];
    if (grainEntities.length > 0 || grainRollups.length > 0) {
      const vocabulary = {
        ...(grainEntities.length > 0 ? { entities: grainEntities } : {}),
        ...(grainRollups.length > 0 ? { rollups: grainRollups } : {}),
      };
      lines.push('', '#### 粒度词典', '', '```json', JSON.stringify(vocabulary, null, 2), '```');
    }
    lines.push('', '#### 物理表映射', '');
    const mappingRows = [...mappings].sort(compareDesignMappings).map(mapping => [
      mapping.code,
      mapping.deliveryCode ?? '',
      mapping.layer,
      canonicalTableRef(mapping.database || mapping.layer, mapping.table),
      mapping.grain ?? '',
      mapping.engine ?? '',
      (mapping.materializes ?? []).join(DESIGN_LIST_SEPARATOR),
      (mapping.sources ?? []).join(DESIGN_LIST_SEPARATOR),
    ]);
    lines.push(mappingRows.length ? tableText(specHeaders('physicalTableMappings'), mappingRows) : '（暂无物理表映射）');
    lines.push('', '#### 表间关联', '');
    const relations = [...(model.design?.tableRelations ?? [])].sort((left, right) => String(left.code ?? '').localeCompare(String(right.code ?? '')));
    const relationRows = relations.map(relation => [
      relation.code ?? '',
      relation.leftTable ?? '',
      (relation.leftFields ?? []).join(DESIGN_LIST_SEPARATOR),
      relation.rightTable ?? '',
      (relation.rightFields ?? []).join(DESIGN_LIST_SEPARATOR),
      relation.cardinality ?? '',
      relation.remark ?? '',
    ]);
    lines.push(relationRows.length ? tableText(specHeaders('tableRelations'), relationRows) : '（暂无表间关联）');
    lines.push('', '通用设计与覆盖原则：', '', ...WAREHOUSE_DESIGN_PRINCIPLES.map((principle, index) => `${index + 1}. ${principle}`));
    return lines.join('\n');
  }

  if (no === '2.2') {
    const metrics = model.indicators;
    if (metrics.length === 0) return '（暂无指标定义）';
    const layerIndex = buildTableLayerIndex(model);
    const databaseIndex = buildTableDatabaseIndex(model);
    const drillByMetric = new Map((model.design?.metricDrills ?? []).map(drill => [drill.metricCode, drill]));
    // 全部指标为单来源 SINGLE_AGG 时保持旧 16 列；存在多来源 sourceSpec 或窗口派生时扩展为 18 列（与后端兼容）。
    const extended = metrics.some(metricIndicatorUsesExtendedColumns);
    const rows = metrics.map((indicator) => {
      const drill = drillByMetric.get(indicator.code);
      const cellSliceable = parseDesignCellList(indicator.fields?.sliceableBy);
      const sliceableBy = drill?.sliceableBy?.length ? drill.sliceableBy : cellSliceable;
      const sourceTable = metricSourceTableCell(indicator.fields, databaseIndex);
      const rawTargets = itemValue(indicator, 'targetTable', 'targetTables');
      const targetTables = normalizeTableReferenceList(rawTargets, layerIndex, '', databaseIndex);
      const row = [
        backendCell(indicator.code),
        backendCell(itemLabel(indicator)),
        formatMetricAliases(indicator.fields?.aliases),
        backendCell(itemValue(indicator, 'domain', 'domainCode', 'theme', 'businessDomain')),
        backendCell(mergeMetricDefinition(indicator.fields)),
        backendCell(itemValue(indicator, 'unit')),
        backendCell(itemValue(indicator, 'metricGrain')),
        backendCell(sourceTable),
        targetTables.length ? backendCell(targetTables.join(DESIGN_LIST_SEPARATOR)) : DESIGN_BACKEND_EMPTY_CELL,
        backendCell(itemValue(indicator, 'additivity')),
        backendCell(itemValue(indicator, 'direction')),
        backendCell(itemValue(indicator, 'rounding', 'precision')),
        formatSliceableBy(sliceableBy, layerIndex),
        backendCell(itemValue(indicator, 'drillPaths')),
        backendCell(itemValue(indicator, 'owner')),
        backendCell(itemValue(indicator, 'remark')),
      ];
      if (extended) {
        const derivation = resolveMetricDerivation(indicator.fields);
        const derivationCell = derivation.rawInvalid
          ? derivation.rawInvalid.toUpperCase()
          : derivation.derivation;
        const windowCell = derivation.derivation === 'WINDOW'
          ? (derivation.windowSpec
              ? formatMetricWindowSpec(derivation.windowSpec)
              : String(indicator.fields?.windowSpec ?? '').trim())
          : '';
        row.push(backendCell(derivationCell), backendCell(windowCell));
      }
      return row;
    });
    return tableText(specHeaders('metrics', extended), rows);
  }

  if (no === '2.3') {
    // 2.3 清洗规则条目是业务字段唯一权威；mapping 仅承载物理落点，不再回退。
    const items = model.cleaningRules;
    if (items.length === 0) return '（暂无清洗规则）';
    const rows = items.map((item) => [
      backendCell(item.code),
      backendCell(itemLabel(item)),
      backendCell(itemValue(item, 'meaning', 'businessMeaning', 'description')),
      backendCell(itemValue(item, 'exception', 'exceptionHandling', 'onError')),
      backendCell(itemValue(item, 'owner')),
      backendCell(itemValue(item, 'remark')),
    ]);
    return tableText(specHeaders('cleaning'), rows);
  }

  if (no === '2.4') {
    // 2.4 质检规则条目是业务字段唯一权威；ruleType 不在 2.4 输出。
    const items = model.qualityRules;
    if (items.length === 0) return '（暂无质检规则）';
    const rows = items.map((item) => {
      const resolved = resolveQualityDesignFields(item);
      return [
        backendCell(item.code),
        backendCell(itemLabel(item)),
        backendCell(itemValue(item, 'meaning', 'businessMeaning', 'description')),
        backendCell(resolved.severity),
        backendCell(resolved.handling),
        backendCell(resolved.trigger),
        backendCell(resolveQualityAcceptance(item)),
        backendCell(itemValue(item, 'metricRef')),
        backendCell(itemValue(item, 'owner')),
        backendCell(itemValue(item, 'remark')),
      ];
    });
    return tableText(specHeaders('quality'), rows);
  }

  if (no === '2.5') {
    const items = model.design?.valueDomains ?? [];
    if (items.length === 0) return '（暂无值域定义）';
    const rows = [...items]
      .sort((left, right) => String(left.name ?? '').localeCompare(String(right.name ?? '')))
      .map((valueDomain) => {
        const source = String(valueDomain.source ?? '').trim()
          || (String(valueDomain.sourceTable ?? '').trim() ? '引用表' : (valueDomain.values?.length ? '内嵌枚举' : ''));
        const isReference = source === '引用表';
        return [
          backendCell(valueDomain.name),
          backendCell(valueDomain.label),
          backendCell(valueDomain.valueType),
          backendCell(source),
          isReference ? DESIGN_BACKEND_EMPTY_CELL : formatValueDomainValues(valueDomain.values ?? []),
          isReference ? backendCell(valueDomain.sourceTable) : DESIGN_BACKEND_EMPTY_CELL,
          formatValueDomainUsedBy(valueDomain.usedBy),
          backendCell(valueDomain.remark),
        ];
      });
    return tableText(specHeaders('valueDomains'), rows);
  }

  if (no === '2.6') {
    const items = model.design?.fieldHierarchies ?? [];
    if (items.length === 0) return '（暂无字段层级）';
    const rows = items.map(hierarchy => ([
      backendCell(displayFieldReference(hierarchy.child)),
      backendCell(displayFieldReference(hierarchy.parent)),
      backendCell(hierarchy.remark),
    ]));
    return tableText(specHeaders('fieldHierarchies'), rows);
  }

  if (no === '2.7') {
    const items = model.design?.fieldAliases ?? [];
    if (items.length === 0) return '（暂无字段别名）';
    const rows = [...items]
      .sort((left, right) => displayFieldReference(left.field).localeCompare(displayFieldReference(right.field)))
      .map(alias => ([
        backendCell(displayFieldReference(alias.field)),
        formatFieldAliases(alias.aliases),
        backendCell(alias.remark),
      ]));
    return tableText(specHeaders('fieldAliases'), rows);
  }

  if (no === '2.8') {
    const cleaningMappings = model.design?.cleaningMappings ?? [];
    const cleaningRows = cleaningMappings.map(mapping => ([
      mapping.ruleCode || '',
      mapping.sourceTable ?? '',
      mapping.targetTable ?? '',
      mapping.action ?? '',
      mapping.target ?? '',
      mapping.version ?? '',
      mapping.params ?? '',
    ]));
    const cleaningText = cleaningRows.length
      ? tableText(specHeaders('cleaningPhysicalMappings'), cleaningRows)
      : '（暂无清洗物理映射）';
    const qualityMappings = model.design?.qualityMappings ?? [];
    const qualityRuleByCode = new Map(model.qualityRules.map(item => [item.code, item]));
    const qualityRows = qualityMappings.map((mapping) => {
      const rule = qualityRuleByCode.get(mapping.ruleCode);
      const ruleType = (rule ? resolveQualityDesignFields(rule, mapping).ruleType : '') || mapping.ruleType || '';
      return [
        mapping.ruleCode || '',
        ruleType,
        mapping.targetTable ?? '',
        mapping.targetField ?? '',
        mapping.params ?? '',
      ];
    });
    const qualityText = qualityRows.length
      ? tableText(specHeaders('qualityPhysicalMappings'), qualityRows)
      : '（暂无质检物理映射）';
    const timeBindings = model.design?.metricTimeBindings ?? [];
    const timeRows = timeBindings.map(binding => ([
      binding.metricCode ?? '',
      binding.field ?? '',
      binding.grain ?? '',
      binding.role ?? '',
      binding.timezone ?? '',
      binding.alignment ?? '',
      binding.requiredFilter ? 'true' : 'false',
      binding.remark ?? '',
    ]));
    const timeText = timeRows.length
      ? tableText(specHeaders('metricTimeBindings'), timeRows)
      : '（暂无指标时间绑定）';
    return [
      '#### 2.8.1 清洗物理映射',
      '',
      cleaningText,
      '',
      '#### 2.8.2 质检物理映射',
      '',
      qualityText,
      '',
      '#### 2.8.3 指标时间绑定',
      '',
      timeText,
    ].join('\n');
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
    || document.includes(LEGACY_MERGED_DOCUMENT_MARKER)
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

/** 已从文档大纲移除的受控章节：旧文档重新投影时一并清理，不再保留陈旧内容。 */
const REMOVED_MERGED_SECTIONS = new Set<string>();

function projectMergedPart(model: DesignDocModel, partText: string, part: MergedDocumentPart): string {
  const marks = [...partText.matchAll(/^###[ \t]+(\d+)\.(\d+)[ \t]*([^\n]*)$/gm)];
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  marks.forEach((match, index) => {
    const key = `${match[1]}.${match[2]}`;
    const section = part.sections.find(item => item.no === key);
    const start = match.index ?? 0;
    const end = index + 1 < marks.length ? marks[index + 1].index ?? partText.length : partText.length;
    if (!section) {
      if (REMOVED_MERGED_SECTIONS.has(key)) replacements.push({ start, end, text: '' });
      return;
    }
    if (!section.managed) return;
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

function extractSectionBodies(partText: string): Map<string, string> {
  const bodies = new Map<string, string>();
  const marks = [...partText.matchAll(/^###[ \t]+(\d+)\.(\d+)[ \t]*[^\n]*$/gm)];
  marks.forEach((match, index) => {
    const key = `${match[1]}.${match[2]}`;
    const start = (match.index ?? 0) + match[0].length;
    const end = index + 1 < marks.length ? marks[index + 1].index ?? partText.length : partText.length;
    bodies.set(key, partText.slice(start, end).trim());
  });
  return bodies;
}

/** 旧 merged-v1 布局：Part 1 曾包含 1.4 指标定义/1.5 数据清洗/1.6 质检规则 表格与 1.10 待确认问题索引。 */
export function isLegacyMergedLayoutDocument(document: string): boolean {
  return /^###[ \t]+1\.4[ \t]+指标定义[ \t]*$/m.test(document)
    || /^###[ \t]+1\.10[ \t]+待确认问题索引[ \t]*$/m.test(document);
}

/** merged-v1 → merged-v2：Part 1 只保留自由叙述与交付/验收/待确认清单，搬运原自由章节正文。 */
function migrateLegacyMergedPart1(model: DesignDocModel, document: string): string {
  const match = /^##[ \t]+1\.[ \t]*分析需求[ \t]*$/m.exec(document);
  if (!match) return document;
  const start = match.index;
  const headingEnd = start + match[0].length;
  const nextPart = /^##[ \t]+/m.exec(document.slice(headingEnd));
  const end = nextPart ? headingEnd + (nextPart.index ?? 0) : document.length;
  const bodies = extractSectionBodies(document.slice(start, end));
  const carried = (key: string): string => bodies.get(key) || '（待补充）';
  const part = MERGED_DOCUMENT_PARTS[0]!;
  const sections = part.sections.map((section) => {
    const body = section.no === '1.1' ? carried('1.1')
      : section.no === '1.2' ? carried('1.2')
        : section.no === '1.3' ? carried('1.3')
          : section.no === '1.6' ? carried('1.9')
            : section.managed ? renderManagedSection(model, section.no) : section.placeholder;
    return `### ${section.no} ${section.title}\n\n${body}`;
  });
  const newPart = [`## ${part.no}. ${part.title}`, '', ...sections.flatMap(section => [section, ''])].join('\n').trimEnd();
  const tail = document.slice(end);
  return `${document.slice(0, start)}${newPart}${tail ? `\n\n${tail.trimStart()}` : '\n'}`;
}

function projectMergedDocument(model: DesignDocModel, document: string): string {
  let output = document.replaceAll(LEGACY_MERGED_DOCUMENT_MARKER, MERGED_DOCUMENT_MARKER);
  if (isLegacyMergedLayoutDocument(output)) output = migrateLegacyMergedPart1(model, output);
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
    '1.6': carried(8),
  }));
}


export { CHAPTER_BY_COLLECTION };
