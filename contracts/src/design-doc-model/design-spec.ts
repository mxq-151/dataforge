/**
 * 数仓设计（第 2 部分「数仓设计」）受控表格规范。
 *
 * 本模块是第 2 部分各表格的唯一权威定义：
 * - 每个表格的列头、列顺序与每列书写规则（docs-agent 提示词、投影器共用）；
 * - 物理表/字段引用与封闭词表的归一化（设计轮入库、投影、预检共用）；
 * - 规范校验：产出与 preflight 同构的问题清单，供 validate/finalize/design 阻断。
 *
 * 统一书写约定：
 * - 物理表引用一律写「库.表」（如 dwd.dwd_olist_order_fact_d），不写 hive/db 路径或 table: IRI；
 * - 字段列表只写列名，用「、」分隔（所属表由独立「检测表」列表达）；
 * - 清单类单元格用「、」分隔，缺失用「—」；
 * - 枚举类字段归一为封闭词表值，非法值由校验阻断。
 */
import type {
  DesignDocItem,
  DesignDocModel,
  WarehouseDesignFieldHierarchy,
  WarehouseDesignMetricDrill,
  WarehouseDesignQualityMapping,
  WarehouseDesignTableMapping,
  WarehouseDesignValueDomain,
  WarehouseDesignValueDomainValue,
} from './types';
import { WAREHOUSE_LAYER_ORDER } from './layers';
import {
  normalizeCleaningAction,
  normalizeQualityHandling,
  normalizeQualityRuleType,
  normalizeQualitySeverity,
  normalizeQualityTrigger,
} from './record-gate';
import { parseRuleObject } from './rule-sql';

export interface DesignTableColumnSpec {
  key: string;
  label: string;
  /** 该列必须非空（或由规则回退得到有效值）。 */
  required: boolean;
  /** 书写规则（用于提示词与文档）。 */
  rule: string;
}

export interface DesignTableSpec {
  /** 规范标识，同时用作表的稳定锚点。 */
  id: string;
  section: string;
  title: string;
  columns: DesignTableColumnSpec[];
  /** 行级书写规则：一行代表什么、排序与占位。 */
  rowRule: string;
}

export const DESIGN_LIST_SEPARATOR = '、';
/** 人类可读表格的空占位符（仅用于不参与后端解析的 2.1 等章节）。 */
export const DESIGN_EMPTY_CELL = '—';
/**
 * 后端 DesignDocContractParser 只把空白视为空；2.2~2.7 参与语料解析的单元格
 * 未声明时必须留空，禁止写「—」（会被当作字面值或触发解析错误）。
 */
export const DESIGN_BACKEND_EMPTY_CELL = '';

export const VALUE_DOMAIN_VALUE_TYPES = ['string', 'integer', 'decimal', 'boolean', 'date'] as const;
export const VALUE_DOMAIN_LIMITS = {
  maxSharedValues: 5000,
  maxCodeLength: 128,
  maxLabelLength: 256,
  maxDescriptionLength: 1024,
  maxAliasesPerValue: 20,
} as const;

const col = (key: string, label: string, rule: string, required = true): DesignTableColumnSpec => ({
  key, label, rule, required,
});

export const WAREHOUSE_DESIGN_TABLE_SPECS: DesignTableSpec[] = [
  {
    id: 'layers',
    section: '2.1',
    title: '数仓分层',
    columns: [
      col('layer', '层编码', 'ods/dwd/dws/ads/dim/dqc/tmp 之一'),
      col('name', '层名称', '标准分层名称'),
      col('purpose', '职责定义', '该层职责一句话，缺省回填标准定义'),
      col('criteria', '选层判据', '标准选层判据，用「；」分隔'),
      col('tableCount', '本层表数', 'tableMappings 中属于该层的物理表数量'),
      col('tables', '本层物理表', '「库.表」列表，用「、」分隔；无表写「—」'),
    ],
    rowRule: '一层一行，按 ods→dwd→dws→ads→dim→dqc→tmp 排序；只列已声明分层。',
  },
  {
    id: 'metrics',
    section: '2.2',
    title: '指标定义',
    columns: [
      col('metricCode', '指标编码', '全局唯一，[a-zA-Z0-9_]+，如 olist_m05_valid_order_cnt；一个指标编码一行'),
      col('metricName', '指标名称', '与指标模型 name 完全一致（指标定义唯一表格）'),
      col('aliases', '指标别名', '业务别名/常用说法列表，用「、」分隔；未声明留空；对齐 R-A1：单条 2–64 个 Unicode 码点、≤20 条、非空、无换行/控制字符、归一（NFKC+trim+小写）后去重、不与自身 name 相同、不与同库其它 Metric 别名或其它 Metric name 冲突；禁止对象形式 alias/name；来源 indicator.fields.aliases', false),
      col('definition', '业务定义', '业务语言定义（合并 fields.meaning）；未声明留空', false),
      col('caliber', '计算口径', '指标口径说明（非公式本体）；未声明留空', false),
      col('unit', '单位', '取自 metricUnits 词表；未声明留空', false),
      col('metricGrain', '统计粒度', '业务统计粒度 Metric.grain，只能取 订单商品行/订单/自然人客户/评价/支付/卖家 之一（后端 metricGrains 词表）；不是交付对象的设计行粒度（「维度1 × 维度2」）；来源 indicator.fields.metricGrain'),
      col('additivity', '可加性', 'additive / semi_additive / non_additive'),
      col('direction', '指标方向', 'higher_better / lower_better / neutral / target_range；未声明留空', false),
      col('rounding', '舍入精度（可选）', '非负整数（0~10，如 2）；未声明留空', false),
      col('logicalExpression', '逻辑表达式', '简化表达式（只基于来源表物理列或派生字段）：如 SUM(t.price) + SUM(t.freight_value)、COUNT(DISTINCT t.order_id)、100.0 * SUM(...) / NULLIF(COUNT(DISTINCT ...), 0)；过滤条件用 CASE WHEN 表达，不写关联路径/过滤谓词列；不写 @metric 锚点、不写 INSERT、不写完整 SELECT；百分比指标返回 0~100'),
      col('sourceTable', '来源表', '指标主来源表裸表名（如 dwd_olist_order_item_sales_d，不带库前缀、不写 table: IRI 或 db.table）；优先使用设计好的 DWD/DWS/ADS 单表，多表关联在 DWD/DWS ETL SQL 中完成'),
      col('timeBinding', '时间绑定', '显式键值对（必须填全）：字段=<来源表物理列名>, grain=<minute|hour|day|week|month|quarter|year>, role=<order|pay|ship|refund|snapshot|other>, timezone=<IANA时区>, alignment=<start_inclusive_end_exclusive|start_inclusive_end_inclusive>, requiredFilter=<true|false>, source=explicit；不解析旧简写'),
      col('sliceableBy', '可下钻维度', '已发布 confirmed SourceField 的「库.表.列」三段式（如 olist_dim.dim_olist_customer.customer_state）或 table:{engine}/{db}/{table}/{column} 列表，用「、」分隔；当前按无序下钻；维度优先标准口径字段、不选辅助/保留筛选字段；时间字段允许进白名单（仅作 SQL GROUP BY）；未声明留空；分析需求声明了分析维度的指标必须提供', false),
      col('remark', '备注', '必填资源备注，写入 indicator.fields.remark 并回写语义规约 Metric.remark；不得留空或写「—」', true),
    ],
    rowRule: '一个指标编码一行，按分析需求指标顺序；2.2 只保留指标业务语义 + 后端必需的最小逻辑契约（逻辑表达式/来源表/时间绑定/统计粒度/可加性）；关联路径、过滤谓词、查询语义、下钻路径等 ETL SQL 细节不在设计文档重复，由 DWD/DWS ETL SQL 承接。2.2 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'cleaning',
    section: '2.3',
    title: '数据清洗',
    columns: [
      col('ruleCode', '规则编码', '与清洗规则模型 code 完全一致（数据清洗唯一表格）'),
      col('ruleName', '规则名称', '与清洗规则模型 name 一致'),
      col('action', '动作', '清洗动作封闭词表（normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom）'),
      col('cleaningVersion', '清洗版本', 'vN / vN.M（如 v4），决定 CleaningRule 资产版本'),
      col('executionOrder', '执行顺序', '非负整数；未声明留空（禁止写「—」，后端会按非负整数解析失败）', false),
      col('targetTable', '目标表', '「库.表」，库必须是目标表在 tableMappings.database 声明的真实数据库名（如 olist_dws），不能用层编码'),
      col('targetFieldLevel', '目标字段/层级', 'fields=<字段列表>; level=<field|row|table>；filter-rows/dedupe 为 row，字段级动作为 field'),
      col('params', '参数 params（可选）', 'JSON 对象或 key=value（如 mapRef / strategy / keys / keep 等）；未声明留空', false),
      col('exception', '异常处理说明', '异常/失败处置策略；未声明留空', false),
      col('remark', '备注', '必填资源备注，写入条目 fields.remark 并回写语义规约 CleaningRule.remark；不得留空或写「—」', true),
    ],
    rowRule: '一条清洗规则一行，按清洗规则模型顺序；仅保留规则元数据，不再包含实现表达式 SQL 列（实现由 ETL SQL 的 -- @cleaning: <ruleCode> [target=<字段>] 锚点与对应 SQL 校验链路承接）。2.3 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'quality',
    section: '2.4',
    title: '质检规则',
    columns: [
      col('ruleCode', '规则编码', '与质检规则模型 code 完全一致（质检规则唯一表格）'),
      col('ruleName', '规则名称', '与质检规则模型 name 一致'),
      col('ruleType', '规则类型 ruleType', 'NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY'),
      col('params', '参数 params（可选）', 'JSON 对象或 key=value（如 keyColumns / metricRef / min / max / enum）；未声明留空', false),
      col('threshold', '阈值/预期', '如「重复行数 = 0」「合规率 ≥ 99.9%」；未声明留空', false),
      col('severity', '严重级别', 'P0 / P1 / P2，不得低于需求侧声明'),
      col('handling', '处置动作', 'reject / quarantine / default-fill / standardize / mark-and-keep 等处置词表'),
      col('trigger', '触发方式', 'on-load / periodic'),
      col('remark', '业务含义/备注', '必填资源备注，写入条目 fields.remark 并回写语义规约 QualityRule.remark；不得留空或写「—」', true),
    ],
    rowRule: '一条质检规则一行，按质检规则模型顺序；仅保留规则元数据，不再包含检查 SQL 列（质检 SQL 落 sql/hive/quality/*.sql，由 -- @quality: <ruleCode> type=<ruleType> 锚点承接）。2.4 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'valueDomains',
    section: '2.5',
    title: '值域定义',
    columns: [
      col('name', '值域编码', '共享 ValueDomain 的 name（资产 ID 为 valuedomain:{name}）；小写字母/数字/下划线，规范化后唯一'),
      col('label', '值域名称', '中文/业务展示名；未声明留空', false),
      col('valueType', '值类型', 'string / integer / decimal / boolean / date 之一'),
      col('values', '枚举值', '非空枚举值列表，用「；」分隔：code=label（序号:n，可选）；code 始终为字符串，唯一且符合 valueType 格式；单元格内不得出现第二个「；」；后端语料解析只支持 code/label/序号，禁止写入别名/父值/说明（值内层级等扩展字段当前不进入 2.5 文档）；同一枚举的 code/label 归一后不得映射到不同 code；枚举 code/label/序号必须来自真实证据（已发布 ValueDomain、DDL/字段注释明确列出的枚举、用户明确提供的清单或真实数据画像/查询结果），禁止凭模型常识编造或自行编号'),
      col('usedBy', '引用字段', '通过 usesValueDomain 引用该值域的 SourceField canonical ID（table:{engine}/{db}/{table}/{column}）列表，用「、」分隔；共享值域必须至少被一个已发布 confirmed SourceField 引用（usedBy 不得为空）'),
      col('remark', '备注', '可选资源备注，回写语义规约 ValueDomain.remark；未填写留空', false),
    ],
    rowRule: '一个共享 ValueDomain 一行，按值域编码排序；2.5 只允许这一张表；仅约束共享码表资产自身，payload 只允许 name/label/valueType/values/remark，禁止 status/source/evidence；单字段私有枚举不得建共享值域；跨层同标准码集引用同一值域，ODS 原始码集与标准码集分别建模并由 map-code 清洗规则映射；枚举内容必须来自真实证据，无证据不得登记（落 OpenQuestion）；可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'fieldHierarchies',
    section: '2.6',
    title: '字段层级',
    columns: [
      col('child', '子字段', '子字段 SourceField canonical ID（table:{engine}/{db}/{table}/{column}）；后端按该 ID 直接定位已发布 SourceField，禁止写库.表.列'),
      col('parent', '父字段', '父字段 SourceField canonical ID；子字段单父、可跨表、不得自环或成环'),
      col('remark', '备注', '层级说明；未填写留空', false),
    ],
    rowRule: '一条 parentField 层级（子字段 → 父字段）一行；2.6 只允许这一张表；只表达字段级层级，值内层级由 ValueDomain.values[].parentCode 表达，派生/血缘由 LineageEdge 表达；当前用于语义规约字段层级声明与后续层级分析；可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'fieldAliases',
    section: '2.7',
    title: '字段别名',
    columns: [
      col('field', '字段', 'canonical SourceField ID（table:{engine}/{db}/{table}/{column}）；必须是已发布 confirmed SourceField；后端按该 ID 直接定位已发布 SourceField，禁止写库.表.列'),
      col('aliases', '字段别名', '字段业务别名/常用说法，用「、」分隔；未维护留空；对齐后端 R-A1：单条 2–64 个 Unicode 码点、≤20 条、非空、无换行/控制字符、归一（NFKC+trim+小写）后同表唯一；不得与同表字段 name 或其它字段别名冲突，跨表允许'),
      col('remark', '备注', '别名用途/口径说明；未填写留空', false),
    ],
    rowRule: '一个字段一行，按字段 canonical ID 排序；2.7 只允许这一张表；仅标准维度字段/度量字段补充业务别名（如 product_category_en → 商品品类、品类、类目；valid_item_qty → 有效订单商品件数、有效商品件数）；业务维度别名写入标准字段，通用对象同义词/查询词保留在 askdata YAML dimensions.terms，不写入字段别名；可选单元格未声明留空，禁止写「—」。',
  },
];

/** 生成注入 docs-agent 提示词的规范摘要（与投影器共用同一份定义）。 */
export function warehouseDesignTableSpecPrompt(): string {
  return WAREHOUSE_DESIGN_TABLE_SPECS.map(spec =>
    `      · ${spec.section}「${spec.title}」表头：${spec.columns.map(column => column.label).join(' | ')}；行写法：${spec.rowRule} 列格式：${spec.columns.map(column => `${column.label}=${column.rule}`).join('；')}`,
  ).join('\n');
}

// ── 引用与词表归一 ───────────────────────────────────────────────

const LAYER_CODES = new Set<string>(WAREHOUSE_LAYER_ORDER);

function cleanRefText(raw: unknown): string {
  return String(raw ?? '').trim().replace(/^[`"']+|[`"']+$/g, '');
}

export function isDesignLayerCode(value: unknown): boolean {
  return LAYER_CODES.has(String(value ?? '').trim().toLowerCase());
}

const CANONICAL_TABLE_REF_PATTERN = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/;

/** 是否为规范「库.表」引用：库为真实数据库名（小写字母/数字/下划线），表名为小写字母/数字/下划线。 */
export function isCanonicalTableReference(value: unknown): boolean {
  const text = cleanRefText(value);
  return CANONICAL_TABLE_REF_PATTERN.test(text);
}

// ── 语义规约 v1.29：SourceField / ValueDomain 引用与展示 ──────────────

const CANONICAL_SOURCE_FIELD_PATTERN = /^table:[^/\s%]+\/[^/\s%]+\/[^/\s%]+\/[^/\s%]+$/;
const CANONICAL_VALUE_DOMAIN_ID_PATTERN = /^valuedomain:[^/\s%]+$/;

/** 是否为合法 SourceField canonical ID（table:{engine}/{db}/{table}/{column}）。 */
export function isCanonicalSourceFieldId(value: unknown): boolean {
  const text = cleanRefText(value);
  return CANONICAL_SOURCE_FIELD_PATTERN.test(text);
}


export function parseSourceFieldId(value: unknown): { engine: string; db: string; table: string; column: string } | null {
  const text = cleanRefText(value);
  if (!CANONICAL_SOURCE_FIELD_PATTERN.test(text)) return null;
  const rest = text.slice('table:'.length);
  const segments = rest.split('/');
  if (segments.length !== 4) return null;
  const [engine, db, table, column] = segments as [string, string, string, string];
  return { engine, db, table, column };
}

/** 文档展示用字段引用：渲染 canonical id 中的真实「库.表.列」（不再用层编码冒充库名）。 */
export function displayFieldReference(value: unknown, _layerIndex?: Map<string, string>): string {
  const parsed = parseSourceFieldId(value);
  if (!parsed) return cleanRefText(value);
  return `${parsed.db}.${parsed.table}.${parsed.column}`;
}

/** ValueDomain name 归一（与后端 EntityIdentity 的 NFC + trim + lowercase 对齐）。 */
export function normalizeValueDomainName(raw: unknown): string {
  return String(raw ?? '').normalize('NFC').trim().toLowerCase();
}

export function valueDomainAssetId(name: string): string {
  return `valuedomain:${normalizeValueDomainName(name)}`;
}

/**
 * 2.5 枚举值列渲染（对齐后端 DesignDocContractParser）：
 * 条目用「；」分隔，单条仅支持 `code=label（序号:n）`；后端只解析 code/label/ordinal，
 * aliases/description/parentCode 不进入文档枚举值单元格，避免污染 label 或触发拆分错误。
 */
export function formatValueDomainValues(values: readonly WarehouseDesignValueDomainValue[]): string {
  const rows = (values ?? []).map((value) => {
    const code = String(value.code ?? '').trim();
    if (!code) return '';
    const label = String(value.label ?? '').trim() || code;
    let text = `${code}=${label}`;
    if (value.ordinal !== undefined && value.ordinal !== null) text += `（序号:${value.ordinal}）`;
    return text;
  }).filter(Boolean);
  return rows.join('；');
}

/** 2.5 引用字段：后端 writeFieldPatches 直接用该值作为 SourceField assetId，必须输出 canonical ID。 */
export function formatValueDomainUsedBy(usedBy: readonly string[] | undefined, _layerIndex?: Map<string, string>): string {
  const refs = (usedBy ?? []).map(ref => String(ref ?? '').trim()).filter(Boolean);
  return refs.length ? refs.join(DESIGN_LIST_SEPARATOR) : DESIGN_BACKEND_EMPTY_CELL;
}

export function formatSliceableBy(sliceableBy: readonly string[] | undefined, layerIndex?: Map<string, string>): string {
  const refs = (sliceableBy ?? []).map(ref => displayFieldReference(ref, layerIndex)).filter(Boolean);
  return refs.length ? refs.join(DESIGN_LIST_SEPARATOR) : DESIGN_BACKEND_EMPTY_CELL;
}

/** 条目展示名称：分析需求与数仓设计共用同一取值规则（name 优先，其次 fields.name，最后 code）。 */
export function designDocItemDisplayName(item: DesignDocItem): string {
  return String(item.name ?? '').trim()
    || String(item.fields?.name ?? '').trim()
    || String(item.code ?? '').trim();
}

export const METRIC_FRESHNESS_VALUES = ['实时', '分钟', '小时', '天', '周', '月', '年'] as const;

/** 指标数据时效归一：只接受 实时/分钟/小时/天/周/月/年；无法识别返回空串。 */
export function normalizeMetricFreshness(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if ((METRIC_FRESHNESS_VALUES as readonly string[]).includes(value)) return value;
  const lower = value.toLowerCase();
  if (/实时|real-?time|stream/.test(lower)) return '实时';
  if (/分钟|minute|\bmin\b/.test(lower)) return '分钟';
  if (/小时|hour|\bhr\b/.test(lower)) return '小时';
  if (/天|日|daily|\bday\b|t\+1/.test(lower)) return '天';
  if (/周|week/.test(lower)) return '周';
  if (/月|month/.test(lower)) return '月';
  if (/年|year|annual/.test(lower)) return '年';
  return '';
}

export interface ParsedTableReference {
  /** 不带库前缀的物理表名（小写）。 */
  table: string;
  layer: string;
  /** 显式解析出的数据库名（优先真实库，如 olist_dws；旧写法可能是层编码）。 */
  database?: string;
  /** 规范写法「库.表」；库未知时退化为表名。 */
  canonical: string;
  /** 原始文本是否已经是规范写法（用于校验非规范引用）。 */
  canonicalInput: boolean;
}

/**
 * 解析物理表引用：兼容 `库.表`、`hive/olist_dws/dws_x`、`table:cluster/db.dwd_x`、
 * `db.dwd_x`、纯表名等写法；归一为「库.表」，优先保留显式真实数据库名。
 * 层来源优先级：模型表映射（ground truth）→ 显式层编码 → 路径层名段 → 表名前缀 → 兜底层。
 */
export function parseTableReference(
  raw: unknown,
  layerIndex?: Map<string, string>,
  fallbackLayer = '',
): ParsedTableReference | null {
  const original = cleanRefText(raw);
  if (!original) return null;
  const value = original.replace(/^(?:table|sourceentity|sourcefield|field):/i, '').trim();
  let explicitDb = '';
  let explicitLayer = '';
  const segments = value.replace(/\\/g, '/').split('/').filter(Boolean);
  let tail = segments.at(-1) ?? value;
  tail = tail.replace(/\.(?:sql|ddl)$/i, '').trim().replace(/^[`"']+|[`"']+$/g, '');
  const dotParts = tail.split('.').filter(Boolean);
  if (dotParts.length >= 2) {
    explicitDb = (dotParts.at(-2) ?? '').toLowerCase();
    tail = dotParts.at(-1) ?? tail;
  } else if (segments.length >= 2) {
    explicitDb = (segments.at(-2) ?? '').toLowerCase();
  }
  if (explicitDb && LAYER_CODES.has(explicitDb)) explicitLayer = explicitDb;
  const table = tail.toLowerCase();
  if (!table) return null;
  let pathLayer = '';
  for (const segment of segments.slice(0, -1)) {
    const match = segment.toLowerCase().match(/(?:^|_)(ods|dwd|dws|ads|dim|dqc|tmp)$/);
    if (match) {
      pathLayer = match[1]!;
      break;
    }
  }
  const namePrefix = table.split('_')[0] ?? '';
  const layer = layerIndex?.get(table)
    || explicitLayer
    || pathLayer
    || (LAYER_CODES.has(namePrefix) ? namePrefix : '')
    || (LAYER_CODES.has(fallbackLayer) ? fallbackLayer : '');
  const dbPart = explicitDb || layer;
  const canonical = dbPart ? `${dbPart}.${table}` : table;
  return {
    table,
    layer,
    ...(explicitDb ? { database: explicitDb } : {}),
    canonical,
    canonicalInput: original === canonical,
  };
}

/** 提取不带库前缀的物理表名（设计轮入库前剥离路径/IRI/库前缀）。 */
export function normalizeDesignTableName(raw: unknown): string {
  const parsed = parseTableReference(raw);
  return parsed?.table ?? cleanRefText(raw).toLowerCase();
}

/** 物理表 → 层索引（以 tableMappings 为准）。 */
export function buildTableLayerIndex(model: DesignDocModel | undefined): Map<string, string> {
  const index = new Map<string, string>();
  for (const mapping of model?.design?.tableMappings ?? []) {
    const table = normalizeDesignTableName(mapping.table);
    const layer = String(mapping.layer ?? '').trim().toLowerCase();
    if (table && layer && !index.has(table)) index.set(table, layer);
  }
  return index;
}

/** 物理表 → 真实数据库索引（以 tableMappings.database 为准）。 */
export function buildTableDatabaseIndex(model: DesignDocModel | undefined): Map<string, string> {
  const index = new Map<string, string>();
  for (const mapping of model?.design?.tableMappings ?? []) {
    const table = normalizeDesignTableName(mapping.table);
    const database = String(mapping.database ?? '').trim().toLowerCase();
    if (table && database && !index.has(table)) index.set(table, database);
  }
  return index;
}

/** 规范物理表引用「库.表」；传入的应为真实数据库名，缺省兼容旧的层编码。 */
export function canonicalTableRef(databaseOrLayer: string | undefined, table: string | undefined): string {
  const bare = normalizeDesignTableName(table);
  if (!bare) return '';
  const normalizedDb = String(databaseOrLayer ?? '').trim().toLowerCase();
  return normalizedDb ? `${normalizedDb}.${bare}` : bare;
}


/** 物理表引用列表归一：支持数组或分隔字符串；去重保序；已知表库映射时补全真实库名。 */
export function normalizeTableReferenceList(
  raw: unknown,
  layerIndex?: Map<string, string>,
  fallbackLayer = '',
  tableDatabaseIndex?: Map<string, string>,
): string[] {
  if (raw === undefined || raw === null) return [];
  const tokens = Array.isArray(raw)
    ? raw.map(value => String(value ?? '').trim())
    : String(raw).split(/[,\uFF0C\u3001;\uFF1B\n]+/).map(value => value.trim());
  const out: string[] = [];
  for (const token of tokens) {
    if (!token || /^[-—–]+$/.test(token)) continue;
    const parsed = parseTableReference(token, layerIndex, fallbackLayer);
    if (!parsed) continue;
    const knownDb = tableDatabaseIndex?.get(parsed.table);
    const canonical = !parsed.database && knownDb ? `${knownDb}.${parsed.table}` : parsed.canonical;
    if (canonical && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}

/** 检测字段列归一：剥掉表/路径前缀，输出小写列名数组（去重保序）。 */
export function normalizeColumnNames(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (!text || /^[-—–]+$/.test(text)) return [];
  let tokens: string[];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      tokens = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      tokens = text.split(/[,\uFF0C\u3001;\uFF1B\s]+/);
    }
  } else {
    tokens = text.split(/[,\uFF0C\u3001;\uFF1B\s]+/);
  }
  const out: string[] = [];
  for (const token of tokens) {
    let value = String(token ?? '').trim().replace(/^[`"']+|[`"']+$/g, '');
    if (!value || /^[-—–]+$/.test(value)) continue;
    value = value.replace(/^(?:field|sourcefield):/i, '');
    value = value.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? value;
    if (value.includes('.')) value = value.split('.').filter(Boolean).at(-1) ?? value;
    value = value.replace(/^[`"']+|[`"']+$/g, '').toLowerCase();
    if (value && !/^[-—–]+$/.test(value) && !out.includes(value)) out.push(value);
  }
  return out;
}


const CLEANING_TARGET_LEVELS = new Set(['row', 'table', 'field']);
const FIELD_LEVEL_ACTIONS = new Set([
  'normalize-type', 'normalize-format', 'map-code', 'convert-unit', 'repair-key',
  'fill-missing', 'derive-field', 'derive-aggregate', 'derive-window',
]);

/** 派生字段类清洗动作：属于技术层面实现，不进入「分析需求」章节。 */
const DERIVED_CLEANING_ACTIONS = new Set(['derive-field', 'derive-aggregate', 'derive-window']);

export function isDerivedCleaningRule(item: DesignDocItem): boolean {
  const fields = item.fields ?? {};
  return DERIVED_CLEANING_ACTIONS.has(normalizeCleaningAction(fields.action ?? fields.phase));
}

/** 清洗规则的目标层级（row/table/field）：优先显式声明，其次按动作与目标字段推导。 */
export function resolveCleaningTargetLevel(item: DesignDocItem): string {
  const fields = item.fields ?? {};
  const explicit = String(fields.targetLevel ?? '').trim().toLowerCase();
  if (CLEANING_TARGET_LEVELS.has(explicit)) return explicit;
  const action = normalizeCleaningAction(fields.action ?? fields.phase);
  if (action === 'dedupe') return 'table';
  if (action === 'filter-rows') return 'row';
  if (normalizeColumnNames(fields.targetFields ?? fields.targetField).length > 0) return 'field';
  if (FIELD_LEVEL_ACTIONS.has(action)) return 'field';
  return 'row';
}

export interface ResolvedQualityDesignFields {
  ruleTypeRaw: string;
  ruleType: string;
  severityRaw: string;
  severity: string;
  handlingRaw: string;
  handling: string;
  triggerRaw: string;
  trigger: string;
}

/** 2.4 质检规则各列的有效值：mapping 覆盖需求侧声明，再归一为规范词表。 */
export function resolveQualityDesignFields(
  item: DesignDocItem,
  mapping?: WarehouseDesignQualityMapping,
): ResolvedQualityDesignFields {
  const fields = item.fields ?? {};
  const text = (value: unknown): string => String(value ?? '').trim();
  const ruleTypeRaw = text(mapping?.ruleType) || text(fields.type ?? fields.ruleType);
  const ruleType = normalizeQualityRuleType(ruleTypeRaw) || ruleTypeRaw;
  const severityRaw = text(mapping?.severity) || text(fields.severity);
  const normalizedSeverity = normalizeQualitySeverity(severityRaw);
  const severity = /^P[0-2]$/.test(normalizedSeverity) ? normalizedSeverity : severityRaw;
  const handlingRaw = text(mapping?.handling) || text(fields.handling ?? fields.remediation);
  const handling = normalizeQualityHandling(handlingRaw) || handlingRaw;
  const triggerRaw = text(mapping?.trigger) || text(fields.trigger);
  const trigger = normalizeQualityTrigger(triggerRaw) || triggerRaw || 'on-load';
  return { ruleTypeRaw, ruleType, severityRaw, severity, handlingRaw, handling, triggerRaw, trigger };
}

const SINGLE_FIELD_QUALITY_TYPES = new Set(['NOT_NULL', 'VALUE_RANGE']);
const METRIC_ADDITIVITIES = new Set(['additive', 'semi_additive', 'non_additive']);
const METRIC_DIRECTIONS = new Set(['higher_better', 'lower_better', 'neutral', 'target_range']);
const CLEANING_CLOSED_ACTIONS = new Set([
  'normalize-type', 'normalize-format', 'map-code', 'convert-unit', 'handle-outlier', 'filter-rows',
  'repair-key', 'fill-missing', 'dedupe', 'derive-field', 'derive-aggregate', 'derive-window', 'custom',
]);

// ── v1.29 值域 / 指标下钻约束 / 字段层级规范校验 ────────────────────

const VALUE_DOMAIN_NAME_PATTERN = /^[a-z][a-z0-9_-]*$/;
const DECIMAL_PATTERN = /^(0(\.\d+)?|[1-9]\d*(\.\d+)?|-([1-9]\d*(\.\d+)?|0\.\d*[1-9]\d*))$/;
const INTEGER_PATTERN = /^-?\d+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function normalizeMatchTerm(raw: unknown): string {
  return String(raw ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isValidDateString(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, (month ?? 1) - 1, day ?? 1));
  return date.getUTCFullYear() === year && date.getUTCMonth() === (month ?? 1) - 1 && date.getUTCDate() === day;
}

function validThemedCode(valueType: string, code: string): boolean {
  switch (valueType) {
    case 'string': return true;
    case 'integer': return INTEGER_PATTERN.test(code);
    case 'decimal': return DECIMAL_PATTERN.test(code);
    case 'boolean': return /^(?:true|false)$/i.test(code);
    case 'date': return isValidDateString(code);
    default: return false;
  }
}

/** 数值型 code 规范键（对齐后端 BigDecimal.stripTrailingZeros().toPlainString()）。 */
function normalizeNumericCode(raw: string): string | null {
  if (!DECIMAL_PATTERN.test(raw)) return null;
  const negative = raw.startsWith('-');
  const body = negative ? raw.slice(1) : raw;
  const [intPart, fracPart = ''] = body.split('.');
  const trimmedFrac = fracPart.replace(/0+$/, '');
  const normalized = trimmedFrac ? `${intPart || '0'}.${trimmedFrac}` : (intPart || '0');
  if (normalized === '0') return '0';
  return negative ? `-${normalized}` : normalized;
}

function splitDesignRefs(value: unknown): string[] {
  return String(value ?? '')
    .split(/[,，;；、\n]+/)
    .map(part => part.trim())
    .filter(part => part && !/^[-—–]+$/.test(part));
}

// ── 语义规约 v1.30：Metric 契约词表与辅助函数 ────────────────────────────

/** 与后端 semspec/release/v1.30/vocabulary.json 同源，变更需同步。 */
export const METRIC_GRAIN_VALUES = ['订单商品行', '订单', '自然人客户', '评价', '支付', '卖家'] as const;
export const METRIC_TIME_GRAINS = ['minute', 'hour', 'day', 'week', 'month', 'quarter', 'year'] as const;
export const EVENT_TIME_ROLES = ['order', 'pay', 'ship', 'refund', 'snapshot', 'other'] as const;
export const TIME_FIELD_SOURCES = ['explicit', 'inferred', 'fallback'] as const;
export const TIME_BINDING_ALIGNMENTS = ['start_inclusive_end_exclusive', 'start_inclusive_end_inclusive'] as const;
export const METRIC_UNIT_VALUES = ['元', '万元', '%', '件', '次', '人', '天', '家', '页', '个', '平方英尺'] as const;
export const TIME_WINDOW_TYPES = ['calendar', 'trailing'] as const;
export const METRIC_ALIAS_LIMITS = { minCodePoints: 2, maxCodePoints: 64, maxPerAsset: 20 } as const;
export const FIELD_ALIAS_LIMITS = { minCodePoints: 2, maxCodePoints: 64, maxPerAsset: 20 } as const;

const ALIAS_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function isBareMetricSourceTable(value: unknown): boolean {
  const text = String(value ?? '').trim();
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(text);
}

export function normalizeAliasTerm(raw: unknown): string {
  return String(raw ?? '').normalize('NFKC').trim().toLowerCase();
}

/** 别名展示/解析：兼容字符串数组、JSON 字符串数组与「、」/逗号分隔文本。 */
export function splitAliasList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(value => String(value ?? '').trim()).filter(Boolean);
  const text = String(raw ?? '').trim();
  if (!text || /^[-—–]+$/.test(text)) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) return parsed.map(value => String(value ?? '').trim()).filter(Boolean);
    } catch {
      // 非法 JSON 交回分隔文本兜底，结构问题由校验函数给出。
    }
  }
  return text.split(/[、,，;；\n]+/).map(value => value.trim()).filter(Boolean);
}

export function formatMetricAliases(raw: unknown): string {
  const aliases = splitAliasList(raw);
  return aliases.length ? aliases.join(DESIGN_LIST_SEPARATOR) : DESIGN_BACKEND_EMPTY_CELL;
}

export function formatFieldAliases(aliases: readonly string[] | undefined): string {
  const values = (aliases ?? []).map(value => String(value ?? '').trim()).filter(Boolean);
  return values.length ? values.join(DESIGN_LIST_SEPARATOR) : DESIGN_BACKEND_EMPTY_CELL;
}

/** 单元格列表解析：支持数组/JSON 数组/「、」等分隔；「—」「-」视为空。 */
export function parseDesignCellList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(value => String(value ?? '').trim()).filter(Boolean);
  const text = String(raw ?? '').trim();
  if (!text || /^[-—–]+$/.test(text)) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) return parsed.map(value => String(value ?? '').trim()).filter(value => value && !/^[-—–]+$/.test(value));
    } catch {
      // 非法 JSON 回落分隔文本，由规范校验给出提示。
    }
  }
  return text
    .split(/[、,，;；\n]+/)
    .map(value => value.trim().replace(/^[`"']+|[`"']+$/g, ''))
    .filter(value => value && !/^[-—–]+$/.test(value));
}

/** 解析 2.2 时间绑定单元格的新协议键值对（与后端 DesignDocContractParser 对齐）。 */
export function parseTimeBindingSpecString(raw: unknown): Record<string, string> {
  const text = String(raw ?? '').trim();
  const options: Record<string, string> = {};
  if (!text) return options;
  const matcher = /([a-zA-Z_\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff]*)\s*=\s*([^,，;；]+)/g;
  for (const match of text.matchAll(matcher)) {
    const rawKey = match[1]!.trim().toLowerCase();
    const key = (
      rawKey === '字段' || rawKey === 'field' || rawKey === 'eventtimefield' ? 'field'
        : rawKey === '粒度' || rawKey === 'grain' ? 'grain'
          : rawKey === '角色' || rawKey === 'role' || rawKey === 'eventtimerole' ? 'role'
            : rawKey === '时区' || rawKey === 'timezone' ? 'timezone'
              : rawKey === '对齐' || rawKey === 'alignment' || rawKey === 'boundary' ? 'alignment'
                : rawKey === '必填过滤' || rawKey === '是否必填' || rawKey === 'requiredfilter' || rawKey === 'required' ? 'requiredFilter'
                  : rawKey === '来源' || rawKey === 'source' || rawKey === 'timefieldsource' ? 'source'
                    : rawKey
    );
    let value = match[2]!.trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1).trim();
    }
    options[key] = value;
  }
  return options;
}

const TIME_BINDING_REQUIRED_KEYS = ['field', 'grain', 'role', 'timezone', 'alignment', 'requiredFilter', 'source'] as const;
export const DEFAULT_METRIC_TIMEZONE = 'America/Sao_Paulo';
export const DEFAULT_TIME_ALIGNMENT = 'start_inclusive_end_exclusive';

export interface MetricTimeBindingParseResult {
  present: boolean;
  binding: Record<string, unknown>;
  issues: Array<{ code: string; severity: 'error' | 'warning'; message: string }>;
}

/**
 * 解析指标时间绑定：优先新协议 `fields.timeBinding`（字段=<物理列>, grain=..., ...），
 * 否则兼容模型内扁平字段（eventTimeField/timeGrain/timeFieldSource）。两者都输出统一 binding。
 */
export function parseMetricTimeBindingFields(
  fields: Record<string, string> | undefined,
): MetricTimeBindingParseResult {
  const source = fields ?? {};
  const text = (key: string): string => String(source[key] ?? '').trim();
  const issues: MetricTimeBindingParseResult['issues'] = [];
  const add = (code: string, message: string, severity: 'error' | 'warning' = 'error') => {
    issues.push({ code, severity, message });
  };
  const rawBinding = text('timeBinding');
  if (rawBinding) {
    const options = parseTimeBindingSpecString(rawBinding);
    const missing = TIME_BINDING_REQUIRED_KEYS.filter(key => !String(options[key] ?? '').trim());
    if (missing.length > 0) {
      add('metric-time-binding-missing', `时间绑定缺少显式键 ${missing.join('、')}（需填全 字段/grain/role/timezone/alignment/requiredFilter/source）`);
    }
    const grain = String(options.grain ?? '').trim();
    if (grain && !(METRIC_TIME_GRAINS as readonly string[]).includes(grain)) {
      add('metric-time-grain-invalid', `时间绑定 grain=${grain} 非法（只允许 ${METRIC_TIME_GRAINS.join(' / ')}）`);
    }
    const role = String(options.role ?? '').trim();
    if (role && !(EVENT_TIME_ROLES as readonly string[]).includes(role)) {
      add('metric-time-role-invalid', `时间绑定 role=${role} 非法（只允许 ${EVENT_TIME_ROLES.join(' / ')}）`);
    }
    const alignment = String(options.alignment ?? '').trim();
    if (alignment && !(TIME_BINDING_ALIGNMENTS as readonly string[]).includes(alignment)) {
      add('metric-time-alignment-invalid', `时间绑定 alignment=${alignment} 非法（只允许 ${TIME_BINDING_ALIGNMENTS.join(' / ')}）`);
    }
    const timezone = String(options.timezone ?? '').trim();
    if (timezone) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date(0));
      } catch {
        add('metric-time-timezone-invalid', `时间绑定 timezone=${timezone} 不是合法 IANA 时区`);
      }
    }
    const requiredFilterRaw = String(options.requiredFilter ?? '').trim();
    if (requiredFilterRaw && !/^(?:true|false)$/i.test(requiredFilterRaw)) {
      add('metric-time-required-filter-invalid', `时间绑定 requiredFilter=${requiredFilterRaw} 非法（只允许 true / false）`);
    }
    const bindingSource = String(options.source ?? '').trim();
    if (bindingSource && bindingSource !== 'explicit') {
      add('metric-time-field-source-invalid', `时间绑定 source=${bindingSource} 非法：只允许 explicit`);
    }
    const column = String(options.field ?? '').trim();
    const eventTimeField = text('eventTimeField');
    const parsedField = eventTimeField ? parseSourceFieldId(eventTimeField) : null;
    const sourceTable = text('sourceTable');
    if (parsedField && sourceTable && parsedField.table.toLowerCase() !== sourceTable.toLowerCase()) {
      add('metric-time-field-table-mismatch', `eventTimeField 父表 ${parsedField.table} 与来源表 ${sourceTable} 不一致`);
    }
    const binding: Record<string, unknown> = {};
    if (eventTimeField) binding.eventTimeField = eventTimeField;
    if (column) binding.field = column;
    if (grain) binding.grain = grain;
    if (role) binding.eventTimeRole = role;
    if (timezone) binding.timezone = timezone;
    if (alignment) binding.alignment = alignment;
    if (requiredFilterRaw && /^(?:true|false)$/i.test(requiredFilterRaw)) {
      binding.requiredFilter = /^true$/i.test(requiredFilterRaw);
    }
    if (bindingSource) binding.timeFieldSource = bindingSource;
    if (text('timeWindow')) {
      try {
        const parsed = JSON.parse(text('timeWindow')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) binding.window = parsed;
      } catch {
        add('metric-time-binding-invalid', 'timeWindow 不是合法 JSON 对象');
      }
    }
    return { present: true, binding, issues };
  }

  const eventTimeField = text('eventTimeField');
  const timeGrain = text('timeGrain');
  const timeFieldSource = text('timeFieldSource');
  const eventTimeRole = text('eventTimeRole');
  const timezone = text('timezone');
  const alignment = text('alignment');
  const boundary = text('boundary');
  const requiredFilterRaw = text('timeRequiredFilter');
  const windowRaw = text('timeWindow');
  const present = Boolean(eventTimeField || timeGrain || timeFieldSource);

  if (!present) {
    add('metric-time-binding-missing', '指标缺少时间绑定（需填 时间绑定 单元格：字段/grain/role/timezone/alignment/requiredFilter/source）');
  } else {
    if (!eventTimeField) {
      add('metric-time-binding-missing', '缺少时间绑定字段（物理列名 / eventTimeField）');
    } else if (!isCanonicalSourceFieldId(eventTimeField)) {
      add('metric-time-field-not-canonical', `eventTimeField "${eventTimeField}" 不是 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）`);
    } else {
      const parsedField = parseSourceFieldId(eventTimeField);
      const sourceTable = text('sourceTable');
      if (parsedField && sourceTable && parsedField.table.toLowerCase() !== sourceTable.toLowerCase()) {
        add('metric-time-field-table-mismatch', `eventTimeField 父表 ${parsedField.table} 与来源表 ${sourceTable} 不一致`);
      }
    }
    if (!timeGrain) {
      add('metric-time-binding-missing', '缺少时间粒度 grain（取值见 timeGrains）');
    } else if (!(METRIC_TIME_GRAINS as readonly string[]).includes(timeGrain)) {
      add('metric-time-grain-invalid', `timeGrain=${timeGrain} 非法（只允许 ${METRIC_TIME_GRAINS.join(' / ')}）`);
    }
    if (!timeFieldSource) {
      add('metric-time-binding-missing', '缺少 source（必须为 explicit）');
    } else if (timeFieldSource !== 'explicit') {
      add('metric-time-field-source-invalid', `timeFieldSource=${timeFieldSource} 非法：只允许 explicit`);
    }
  }

  if (eventTimeRole && !(EVENT_TIME_ROLES as readonly string[]).includes(eventTimeRole)) {
    add('metric-time-role-invalid', `eventTimeRole=${eventTimeRole} 非法（只允许 ${EVENT_TIME_ROLES.join(' / ')}）`);
  }
  if (alignment && !(TIME_BINDING_ALIGNMENTS as readonly string[]).includes(alignment)) {
    add('metric-time-alignment-invalid', `alignment=${alignment} 非法（只允许 ${TIME_BINDING_ALIGNMENTS.join(' / ')}）`);
  }
  if (boundary && !(TIME_BINDING_ALIGNMENTS as readonly string[]).includes(boundary)) {
    add('metric-time-alignment-invalid', `boundary=${boundary} 非法（只允许 ${TIME_BINDING_ALIGNMENTS.join(' / ')}）`);
  }
  if (timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date(0));
    } catch {
      add('metric-time-timezone-invalid', `timezone=${timezone} 不是合法 IANA 时区`);
    }
  }
  if (requiredFilterRaw && !/^(?:true|false)$/i.test(requiredFilterRaw)) {
    add('metric-time-required-filter-invalid', `timeRequiredFilter=${requiredFilterRaw} 非法（只允许 true / false）`);
  }
  let window: Record<string, unknown> | undefined;
  if (windowRaw) {
    try {
      const parsed = JSON.parse(windowRaw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        add('metric-time-binding-invalid', 'timeWindow 必须是 JSON 对象 {type,size,unit}');
      } else {
        window = parsed as Record<string, unknown>;
        const type = String(window.type ?? '').trim();
        if (!(TIME_WINDOW_TYPES as readonly string[]).includes(type)) {
          add('metric-time-binding-invalid', `timeWindow.type=${type || '<空>'} 非法（只允许 ${TIME_WINDOW_TYPES.join(' / ')}）`);
        } else if (type === 'trailing') {
          const size = Number(window.size);
          if (!Number.isInteger(size) || size <= 0) add('metric-time-binding-invalid', 'timeWindow(type=trailing) 必须给 size > 0');
          const unit = String(window.unit ?? '').trim();
          if (!(METRIC_TIME_GRAINS as readonly string[]).includes(unit)) {
            add('metric-time-binding-invalid', `timeWindow.unit=${unit || '<空>'} 不在 timeGrains`);
          }
        }
      }
    } catch {
      add('metric-time-binding-invalid', 'timeWindow 不是合法 JSON 对象');
    }
  }

  const binding: Record<string, unknown> = {};
  if (eventTimeField) {
    binding.eventTimeField = eventTimeField;
    const parsedField = parseSourceFieldId(eventTimeField);
    if (parsedField) binding.field = parsedField.column;
  }
  if (timeGrain) binding.grain = timeGrain;
  if (timeFieldSource) binding.timeFieldSource = timeFieldSource;
  if (eventTimeRole) binding.eventTimeRole = eventTimeRole;
  if (timezone) binding.timezone = timezone;
  if (alignment) binding.alignment = alignment;
  if (boundary) binding.boundary = boundary;
  if (requiredFilterRaw && /^(?:true|false)$/i.test(requiredFilterRaw)) {
    binding.requiredFilter = /^true$/i.test(requiredFilterRaw);
  }
  if (window) binding.window = window;
  return { present, binding, issues };
}

/** 2.2 时间绑定单元格渲染：新协议显式键值对，不再输出旧 `（day / role / explicit）` 简写。 */
export function formatMetricTimeBinding(
  fields: Record<string, string> | undefined,
  _layerIndex?: Map<string, string>,
): string {
  const source = fields ?? {};
  const rawBinding = String(source.timeBinding ?? '').trim();
  if (rawBinding) return rawBinding;
  const eventTimeField = String(source.eventTimeField ?? '').trim();
  const grain = String(source.timeGrain ?? '').trim();
  const column = parseSourceFieldId(eventTimeField)?.column
    || String(source.timeBindingField ?? '').trim()
    || eventTimeField;
  if (!column && !grain) return DESIGN_BACKEND_EMPTY_CELL;
  const role = String(source.eventTimeRole ?? '').trim();
  const timezone = String(source.timezone ?? '').trim() || DEFAULT_METRIC_TIMEZONE;
  const alignment = String(source.alignment ?? source.boundary ?? '').trim() || DEFAULT_TIME_ALIGNMENT;
  const requiredFilter = /^(?:true)$/i.test(String(source.timeRequiredFilter ?? '').trim()) ? 'true' : 'false';
  const sourceValue = String(source.timeFieldSource ?? '').trim() || 'explicit';
  return [
    `字段=${column}`,
    `grain=${grain}`,
    `role=${role}`,
    `timezone=${timezone}`,
    `alignment=${alignment}`,
    `requiredFilter=${requiredFilter}`,
    `source=${sourceValue}`,
  ].join(', ');
}

function codePointLength(value: string): number {
  return [...value].length;
}

const JOIN_PATH_SEGMENT_PATTERN = /^[A-Za-z_][\w$.]*\s+[A-Za-z_]\w*\s+ON\s+.+$/i;

/** 2.2 指标定义（新协议单表）契约校验：逻辑表达式/过滤谓词/来源表/关联路径/时间绑定/查询语义/下钻路径。 */
export function metricSemspecSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const seen = new Set<string>();
  const add = (
    severity: 'error' | 'warning',
    code: string,
    itemRef: string,
    message: string,
  ) => {
    const key = `${severity}|${code}|${itemRef}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ code, itemType: 'indicators', itemRef, severity, message });
  };

  for (const indicator of model.indicators) {
    if (indicator.changeStatus === 'removed') continue;
    const code = indicator.code;
    const fields = indicator.fields ?? {};
    const text = (key: string): string => String(fields[key] ?? '').trim();

    const metricGrain = text('metricGrain');
    if (!metricGrain) {
      add('error', 'metric-grain-missing', code,
        `指标 ${code} 缺少业务统计粒度 fields.metricGrain（必填，只允许 ${METRIC_GRAIN_VALUES.join(' / ')}）`);
    } else if (!(METRIC_GRAIN_VALUES as readonly string[]).includes(metricGrain)) {
      add('error', 'metric-grain-invalid', code,
        `指标 ${code} 的 fields.metricGrain=${metricGrain} 非法（只允许 ${METRIC_GRAIN_VALUES.join(' / ')}）`);
    }
    // 开发阶段不兼容旧协议：@metric 物化表达式、indicatorKind/usesCleaning/requiredFilters 等覆盖列一律拒绝。
    for (const legacyKey of ['indicatorKind', 'usesCleaning', 'dependsOnCleaning', 'requiredFilters', 'timeBasis', 'timeSemantics']) {
      if (text(legacyKey)) {
        add('error', 'legacy-metric-field', code,
          `指标 ${code} 的 fields.${legacyKey} 已废弃：新协议不保留该覆盖列/字段，指标子类与清洗依赖由后端 SQL 推导`);
      }
    }
    for (const legacyAnchor of [text('validationSql'), text('logicalExpression')]) {
      if (/@metric\b/i.test(legacyAnchor)) {
        add('error', 'legacy-metric-anchor', code,
          `指标 ${code} 不得再写 @metric 锚点或物化表达式：2.2 只写逻辑表达式/来源表/时间绑定等最小逻辑契约`);
        break;
      }
    }

    const logicalExpression = text('logicalExpression');
    if (!logicalExpression) {
      add('error', 'metric-logical-expression-missing', code,
        `指标 ${code} 缺少逻辑表达式 fields.logicalExpression（必填，如 COUNT(DISTINCT t.order_id) 或 SUM(t.price) + SUM(t.freight_value)）`);
    }

    const sourceTable = text('sourceTable');
    if (!sourceTable) {
      add('error', 'metric-source-table-missing', code,
        `指标 ${code} 缺少来源表 fields.sourceTable（必填，裸表名）`);
    } else if (!isBareMetricSourceTable(sourceTable)) {
      add('error', 'metric-source-table-not-bare', code,
        `指标 ${code} 的 fields.sourceTable="${sourceTable}" 必须是裸表名（不带库前缀、不含 . / : 或空白）`);
    }

    const joinPath = text('joinPath');
    if (joinPath) {
      const segments = joinPath.split(/[;；]/).map(segment => segment.trim()).filter(Boolean);
      for (const segment of segments) {
        const normalized = segment.replace(/^(?:left|inner|right|full|cross)?\s*(?:outer\s+)?join\s+/i, '');
        if (!JOIN_PATH_SEGMENT_PATTERN.test(normalized)) {
          add('error', 'metric-join-path-invalid', code,
            `指标 ${code} 的关联路径段格式非法（需 table alias ON left=right[ AND ...]）：${segment}`);
        }
      }
    }

    const timeBinding = parseMetricTimeBindingFields(fields);
    for (const issue of timeBinding.issues) {
      add(issue.severity, issue.code, code, `指标 ${code}：${issue.message}`);
    }

    const additivity = text('additivity');
    if (additivity && !METRIC_ADDITIVITIES.has(additivity)) {
      add('error', 'metric-additivity-invalid', code,
        `指标 ${code} 的可加性 ${additivity} 非法（只允许 additive / semi_additive / non_additive）`);
    }
    const direction = text('direction');
    if (direction && !METRIC_DIRECTIONS.has(direction)) {
      add('error', 'metric-direction-invalid', code,
        `指标 ${code} 的指标方向 ${direction} 非法（只允许 higher_better / lower_better / neutral / target_range）`);
    }
    const roundingRaw = text('rounding');
    if (roundingRaw) {
      const rounding = Number(roundingRaw);
      if (!Number.isInteger(rounding) || rounding < 0 || rounding > 10) {
        add('error', 'metric-rounding-invalid', code,
          `指标 ${code} 的舍入精度 ${roundingRaw} 非法（必须是 0~10 的非负整数）`);
      }
    }
    const querySemanticsRaw = text('querySemantics');
    if (querySemanticsRaw) {
      let valid = false;
      if (querySemanticsRaw.startsWith('{')) {
        try {
          const parsed = JSON.parse(querySemanticsRaw) as unknown;
          valid = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
        } catch {
          valid = false;
        }
      } else {
        const pairs = querySemanticsRaw.split(/[;；,，\n]/).map(pair => pair.trim()).filter(Boolean);
        valid = pairs.length > 0 && pairs.every(pair => {
          const eq = pair.indexOf('=');
          return eq > 0;
        });
      }
      if (!valid) {
        add('error', 'metric-query-semantics-invalid', code,
          `指标 ${code} 的查询语义必须是 JSON 对象或 key=value：${querySemanticsRaw}`);
      }
    }
    const drillPathsRaw = text('drillPaths');
    if (drillPathsRaw) {
      let valid = false;
      try {
        const parsed = JSON.parse(drillPathsRaw) as unknown;
        valid = Array.isArray(parsed) && parsed.length > 0;
      } catch {
        valid = false;
      }
      if (!valid) {
        add('error', 'metric-drill-paths-invalid', code,
          `指标 ${code} 的下钻路径必须是 JSON 数组（元素为 {name,default,steps} 对象）：${drillPathsRaw}`);
      }
    }
  }
  // 旧协议物化表达式（含 @metric 锚点）不再允许出现在表映射中。
  for (const mapping of model.design?.tableMappings ?? []) {
    const raw = String((mapping as unknown as Record<string, unknown>).expression ?? '').trim();
    if (/@metric\b/i.test(raw)) {
      add('error', 'legacy-metric-anchor', mapping.code,
        `表映射 ${mapping.code} 不得再写 @metric 物化表达式：2.2 指标定义只输出逻辑契约，实现由 ETL SQL 的 @metric-binding 锚点承接`);
    }
  }
  return issues;
}

function validateAliasTerms(
  rawAliases: unknown[],
  limits: { minCodePoints: number; maxCodePoints: number; maxPerAsset: number },
  add: (code: string, message: string, severity?: 'error' | 'warning') => void,
  options: {
    ownerLabel: string;
    ownNames: string[];
    onAlias?: (normalized: string, raw: string) => void;
    codes: { invalid: string; duplicate: string; nameConflict?: string };
  },
): void {
  if (rawAliases.length > limits.maxPerAsset) {
    add(options.codes.invalid, `${options.ownerLabel} 的别名个数超过上限 ${limits.maxPerAsset}（当前 ${rawAliases.length}）`);
  }
  const ownNormalized = new Set(options.ownNames.map(name => normalizeAliasTerm(name)).filter(Boolean));
  const seen = new Set<string>();
  for (const rawValue of rawAliases) {
    if (typeof rawValue !== 'string') {
      add(options.codes.invalid, `${options.ownerLabel} 的别名必须是字符串`);
      continue;
    }
    const raw = rawValue.trim();
    if (!raw) {
      add(options.codes.invalid, `${options.ownerLabel} 的别名不能为空`);
      continue;
    }
    if (ALIAS_CONTROL_PATTERN.test(raw)) {
      add(options.codes.invalid, `${options.ownerLabel} 的别名禁止包含换行或控制字符：${raw}`);
      continue;
    }
    const length = codePointLength(raw);
    if (length < limits.minCodePoints || length > limits.maxCodePoints) {
      add(options.codes.invalid, `${options.ownerLabel} 的别名 "${raw}" 长度必须为 ${limits.minCodePoints}–${limits.maxCodePoints} 个 Unicode 码点（当前 ${length}）`);
      continue;
    }
    const normalized = normalizeAliasTerm(raw);
    if (!normalized) {
      add(options.codes.invalid, `${options.ownerLabel} 的别名 "${raw}" 归一化后为空`);
      continue;
    }
    if (ownNormalized.has(normalized)) {
      if (options.codes.nameConflict) {
        add(options.codes.nameConflict, `${options.ownerLabel} 的别名 "${raw}" 与自身 name 归一相同，将被忽略`, 'warning');
      }
      continue;
    }
    if (seen.has(normalized)) {
      add(options.codes.duplicate, `${options.ownerLabel} 的别名 "${raw}" 归一后重复`);
      continue;
    }
    seen.add(normalized);
    options.onAlias?.(normalized, raw);
  }
}

function parseRawAliasInput(raw: unknown, add: (code: string, message: string) => void, ownerLabel: string, invalidCode: string): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  const text = String(raw ?? '').trim();
  if (!text || /^[-—–]+$/.test(text)) return [];
  if (!text.startsWith('[')) {
    if (text.startsWith('{')) {
      add(invalidCode, `${ownerLabel} 的别名只接受字符串数组/「、」分隔文本，禁止对象形式 alias/name`);
      return null;
    }
    return text.split(/[、,，;；\n]+/).map(value => value.trim()).filter(Boolean);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) {
      add(invalidCode, `${ownerLabel} 的别名只接受字符串数组`);
      return null;
    }
    return parsed;
  } catch {
    add(invalidCode, `${ownerLabel} 的别名字符串数组 JSON 无法解析`);
    return null;
  }
}

/** 指标别名（Metric.payload.aliases / R-A1）设计规范校验。 */
export function aliasSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const activeIndicators = model.indicators.filter(item => item.changeStatus !== 'removed');
  const nameOwners = new Map<string, string>();
  for (const indicator of activeIndicators) {
    const normalized = normalizeAliasTerm(designDocItemDisplayName(indicator));
    if (normalized && !nameOwners.has(normalized)) nameOwners.set(normalized, indicator.code);
  }
  const aliasOwners = new Map<string, string>();
  for (const indicator of activeIndicators) {
    const code = indicator.code;
    const add = (issueCode: string, message: string, severity: 'error' | 'warning' = 'error') => {
      issues.push({ code: issueCode, itemType: 'indicators', itemRef: code, severity, message });
    };
    if (String(indicator.fields?.alias ?? '').trim()) {
      add('metric-alias-invalid', `指标 ${code} 不得使用旧键 alias/relations.aliases，请改用 fields.aliases 字符串数组`);
    }
    const raw = indicator.fields?.aliases;
    const parsed = parseRawAliasInput(raw, (issueCode, message) => add(issueCode, `指标 ${code}：${message}`), `指标 ${code}`, 'metric-alias-invalid');
    if (!parsed) continue;
    validateAliasTerms(parsed, METRIC_ALIAS_LIMITS, (issueCode, message, severity) => add(issueCode, `指标 ${code}：${message}`, severity), {
      ownerLabel: `指标 ${code}`,
      ownNames: [designDocItemDisplayName(indicator)],
      codes: { invalid: 'metric-alias-invalid', duplicate: 'metric-alias-duplicate', nameConflict: 'metric-alias-name-conflict' },
      onAlias: (normalized, rawAlias) => {
        const nameOwner = nameOwners.get(normalized);
        if (nameOwner && nameOwner !== code) {
          add('metric-alias-name-conflict', `指标 ${code} 的别名 "${rawAlias}" 与指标 ${nameOwner} 的 name 冲突（name 优先于 alias）`);
          return;
        }
        const aliasOwner = aliasOwners.get(normalized);
        if (aliasOwner && aliasOwner !== code) {
          add('metric-alias-cross-conflict', `指标 ${code} 的别名 "${rawAlias}" 与指标 ${aliasOwner} 的别名冲突`);
          return;
        }
        if (!aliasOwner) aliasOwners.set(normalized, code);
      },
    });
  }
  return issues;
}

/** 字段别名（SourceField.payload.aliases / 2.7 字段别名）设计规范校验。 */
export function fieldAliasSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const entries = model.design?.fieldAliases ?? [];
  const seenFields = new Set<string>();
  const tableAliasOwners = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    const rawField = String(entry.field ?? '').trim();
    const ref = rawField || `#${index + 1}`;
    const add = (code: string, message: string, severity: 'error' | 'warning' = 'error') => {
      issues.push({ code, itemType: 'fieldAliases', itemRef: ref, severity, message });
    };
    if (!isCanonicalSourceFieldId(rawField)) {
      add('field-alias-ref-invalid', `字段别名的 field "${rawField || '<空>'}" 不是 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）`);
    } else if (seenFields.has(rawField.toLowerCase())) {
      add('field-alias-invalid', `字段别名存在重复字段条目：${rawField}`);
    } else {
      seenFields.add(rawField.toLowerCase());
    }
    const parsedField = parseSourceFieldId(rawField);
    const tableKey = parsedField ? `${parsedField.engine}/${parsedField.db}/${parsedField.table}`.toLowerCase() : '';
    const rawAliases = Array.isArray(entry.aliases) ? entry.aliases : [];
    if (entry.aliases !== undefined && !Array.isArray(entry.aliases)) {
      add('field-alias-invalid', `字段 ${rawField} 的 aliases 必须是字符串数组`);
      continue;
    }
    validateAliasTerms(rawAliases, FIELD_ALIAS_LIMITS, (code, message) => add(code, message), {
      ownerLabel: `字段 ${rawField}`,
      ownNames: parsedField ? [parsedField.column] : [],
      codes: { invalid: 'field-alias-invalid', duplicate: 'field-alias-conflict' },
      onAlias: (normalized, rawAlias) => {
        if (!tableKey) return;
        const key = `${tableKey}|${normalized}`;
        const owner = tableAliasOwners.get(key);
        if (owner && owner !== rawField) {
          add('field-alias-conflict', `字段 ${rawField} 的别名 "${rawAlias}" 与同表字段 ${owner} 的别名冲突（同表内归一后必须唯一）`);
          return;
        }
        if (!owner) tableAliasOwners.set(key, rawField);
      },
    });
  }
  return issues;
}

/** 共享值域设计规范校验（R-V1 / R-F4 / R-F5 的前置子集）。 */
export function valueDomainSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const add = (code: string, itemRef: string, message: string) => {
    issues.push({ code, itemType: 'valueDomains', itemRef, severity: 'error', message });
  };
  const seenNames = new Map<string, string>();
  for (const [index, valueDomain] of (model.design?.valueDomains ?? []).entries()) {
    const rawName = String(valueDomain.name ?? '').trim();
    const ref = rawName || `#${index + 1}`;
    if (!rawName) {
      add('invalid-value-domain-name', ref, '值域编码 name 不能为空');
      continue;
    }
    if (!VALUE_DOMAIN_NAME_PATTERN.test(rawName) || rawName.length > VALUE_DOMAIN_LIMITS.maxCodeLength) {
      add('invalid-value-domain-name', ref, `值域编码 "${rawName}" 非法（小写字母开头，仅允许小写字母/数字/下划线/连字符，长度 ≤ ${VALUE_DOMAIN_LIMITS.maxCodeLength}，如 order_status）`);
    }
    const normalizedName = normalizeValueDomainName(rawName);
    const previousName = seenNames.get(normalizedName);
    if (previousName) {
      add('duplicate-value-domain-name', ref, `值域编码归一后重复：${previousName} 与 ${rawName}`);
    } else {
      seenNames.set(normalizedName, rawName);
    }
    if (valueDomain.label !== undefined) {
      if (!String(valueDomain.label).trim()) add('invalid-value-domain-label', ref, `值域 ${rawName} 的 label 不得为空白字符串`);
      else if (String(valueDomain.label).length > VALUE_DOMAIN_LIMITS.maxLabelLength) {
        add('invalid-value-domain-label', ref, `值域 ${rawName} 的 label 长度超过上限 ${VALUE_DOMAIN_LIMITS.maxLabelLength}`);
      }
    }
    const valueType = String(valueDomain.valueType ?? '').trim();
    const valueTypeValid = (VALUE_DOMAIN_VALUE_TYPES as readonly string[]).includes(valueType);
    if (!valueTypeValid) {
      add('invalid-value-domain-type', ref, `值域 ${rawName} 的 valueType=${valueType || '<空>'} 非法（只允许 ${VALUE_DOMAIN_VALUE_TYPES.join(' / ')}）`);
    }
    const values = Array.isArray(valueDomain.values) ? valueDomain.values : [];
    if (values.length === 0) {
      add('empty-value-domain-values', ref, `值域 ${rawName} 的 values 必须是非空数组`);
    } else if (values.length > VALUE_DOMAIN_LIMITS.maxSharedValues) {
      add('value-domain-values-too-many', ref, `值域 ${rawName} 的 values 条目数超过上限 ${VALUE_DOMAIN_LIMITS.maxSharedValues}`);
    }
    const exactCodes = new Set<string>();
    const numericKeys = new Set<string>();
    const termOwner = new Map<string, string>();
    const parentByCode = new Map<string, string>();
    for (const value of values) {
      const code = String(value.code ?? '').trim();
      if (!code) {
        add('invalid-value-domain-code', ref, `值域 ${rawName} 的 values[].code 必须是非空字符串`);
        continue;
      }
      if (code.length > VALUE_DOMAIN_LIMITS.maxCodeLength) {
        add('invalid-value-domain-code', ref, `值域 ${rawName} 的 code 长度超过上限 ${VALUE_DOMAIN_LIMITS.maxCodeLength}：${code}`);
      }
      if (/[=:：;；\r\n]/.test(code)) {
        add('invalid-value-domain-code', ref, `值域 ${rawName} 的 code 不得包含 = / : / ； / 换行（后端按这些字符解析枚举项）：${code}`);
      }
      if (exactCodes.has(code)) {
        add('duplicate-value-domain-code', ref, `值域 ${rawName} 的 values[].code 重复：${code}`);
      }
      exactCodes.add(code);
      if (valueTypeValid && (valueType === 'integer' || valueType === 'decimal')) {
        const numericKey = normalizeNumericCode(code);
        if (numericKey && numericKeys.has(numericKey)) {
          add('duplicate-value-domain-code', ref, `值域 ${rawName} 的数值型 code 规范化后重复：${code}`);
        }
        if (numericKey) numericKeys.add(numericKey);
      }
      if (valueTypeValid && !validThemedCode(valueType, code)) {
        add('value-domain-code-type-mismatch', ref, `值域 ${rawName} 的 code "${code}" 与 valueType=${valueType} 不匹配`);
      }
      const label = value.label === undefined ? undefined : String(value.label);
      if (label !== undefined && label.length > VALUE_DOMAIN_LIMITS.maxLabelLength) {
        add('invalid-value-domain-value-label', ref, `值域 ${rawName} 的 values[].label 长度超过上限 ${VALUE_DOMAIN_LIMITS.maxLabelLength}：${code}`);
      }
      if (label !== undefined && !label.trim()) {
        add('invalid-value-domain-value-label', ref, `值域 ${rawName} 的 values[].label 不得为空白字符串：${code}`);
      }
      if (label !== undefined && /[;；\r\n]/.test(label)) {
        add('invalid-value-domain-value-label', ref, `值域 ${rawName} 的 values[].label 不得包含「；」或换行（后端按「；」分隔枚举项）：${code}`);
      }
      const description = value.description === undefined ? undefined : String(value.description);
      if (description !== undefined && description.length > VALUE_DOMAIN_LIMITS.maxDescriptionLength) {
        add('invalid-value-domain-value-description', ref, `值域 ${rawName} 的 values[].description 长度超过上限 ${VALUE_DOMAIN_LIMITS.maxDescriptionLength}：${code}`);
      }
      if (value.ordinal !== undefined && value.ordinal !== null && !Number.isInteger(value.ordinal)) {
        add('invalid-value-domain-value-ordinal', ref, `值域 ${rawName} 的 values[].ordinal 必须是整数：${code}`);
      }
      const aliases: string[] = [];
      if (value.aliases !== undefined) {
        if (!Array.isArray(value.aliases)) {
          add('invalid-value-domain-value-aliases', ref, `值域 ${rawName} 的 values[].aliases 必须是字符串数组：${code}`);
        } else {
          if (value.aliases.length > VALUE_DOMAIN_LIMITS.maxAliasesPerValue) {
            add('invalid-value-domain-value-aliases', ref, `值域 ${rawName} 的 values[].aliases 个数超过上限 ${VALUE_DOMAIN_LIMITS.maxAliasesPerValue}：${code}`);
          }
          for (const alias of value.aliases) {
            const aliasText = String(alias ?? '');
            if (!aliasText.trim()) {
              add('invalid-value-domain-value-aliases', ref, `值域 ${rawName} 的 aliases 元素必须是非空字符串：${code}`);
              continue;
            }
            if (aliasText.length > VALUE_DOMAIN_LIMITS.maxLabelLength) {
              add('invalid-value-domain-value-aliases', ref, `值域 ${rawName} 的 alias 长度超过上限 ${VALUE_DOMAIN_LIMITS.maxLabelLength}：${aliasText}`);
            }
            aliases.push(aliasText);
          }
        }
      }
      if (value.parentCode !== undefined) {
        const parentCode = String(value.parentCode ?? '').trim();
        if (!parentCode) {
          add('invalid-value-domain-parent', ref, `值域 ${rawName} 的 values[].parentCode 必须是非空字符串：${code}`);
        } else {
          parentByCode.set(code, parentCode);
        }
      }
      const terms = [
        code,
        ...(label !== undefined && label.trim() ? [label] : []),
        ...aliases,
      ];
      for (const term of terms) {
        const normalized = normalizeMatchTerm(term);
        if (!normalized) continue;
        const owner = termOwner.get(normalized);
        if (owner && owner !== code) {
          add('value-domain-term-conflict', ref, `值域 ${rawName} 归一化冲突："${term}" 同时映射到 ${owner} 与 ${code}`);
        } else if (!owner) {
          termOwner.set(normalized, code);
        }
      }
    }
    for (const [child, parent] of parentByCode) {
      if (child === parent) {
        add('value-domain-parent-self', ref, `值域 ${rawName} 的 parentCode 不得指向自身：${child}`);
        continue;
      }
      if (!exactCodes.has(parent)) {
        add('value-domain-parent-missing', ref, `值域 ${rawName} 的 parentCode 不存在于 values：${child} -> ${parent}`);
      }
    }
    for (const start of parentByCode.keys()) {
      const seen = new Set<string>();
      let current: string | undefined = start;
      while (current) {
        if (seen.has(current)) {
          add('value-domain-parent-cycle', ref, `值域 ${rawName} 的 parentCode 存在环：${start}`);
          break;
        }
        seen.add(current);
        current = parentByCode.get(current);
      }
    }
    const usedBySeen = new Set<string>();
    const usedByList = (valueDomain.usedBy ?? []).map(fieldRef => String(fieldRef ?? '').trim()).filter(Boolean);
    if (usedByList.length === 0) {
      add('value-domain-unused', ref, `值域 ${rawName} 没有任何引用字段（usedBy 为空）：共享值域必须被真实已发布字段引用后才能登记，不得凭空创建码表`);
    }
    for (const fieldRef of valueDomain.usedBy ?? []) {
      const field = String(fieldRef ?? '').trim();
      if (!isCanonicalSourceFieldId(field)) {
        add('invalid-source-field-ref', ref, `值域 ${rawName} 的引用字段 "${fieldRef}" 不是 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）`);
      } else if (usedBySeen.has(field)) {
        add('duplicate-source-field-ref', ref, `值域 ${rawName} 的引用字段重复：${field}`);
      }
      usedBySeen.add(field);
    }
  }
  return issues;
}

/** 可下钻维度字段引用：canonical SourceField ID，或解析器可解析的 db.table.column / table.column。 */
export function isSliceableFieldReference(value: unknown): boolean {
  const text = cleanRefText(value);
  if (!text) return false;
  if (isCanonicalSourceFieldId(text)) return true;
  return /^[A-Za-z_][\w]*\.[A-Za-z_][\w]*(\.[A-Za-z_][\w]*)?$/.test(text);
}

/** 指标下钻维度约束规范校验（sliceableBy 无序下钻白名单；支持 metricDrills 与 indicator.fields.sliceableBy）。 */
export function metricDrillSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const add = (code: string, itemRef: string, message: string, itemType = 'metricDrills') => {
    issues.push({ code, itemType, itemRef, severity: 'error', message });
  };
  const activeIndicators = model.indicators.filter(item => item.changeStatus !== 'removed');
  const indicatorCodes = new Set(activeIndicators.map(item => item.code));
  const seenMetrics = new Set<string>();
  const drills = model.design?.metricDrills ?? [];
  for (const [index, drill] of drills.entries()) {
    const metricCode = String(drill.metricCode ?? '').trim();
    const ref = metricCode || `#${index + 1}`;
    if (!metricCode) {
      add('invalid-metric-drill', ref, '指标下钻约束缺少 metricCode');
    } else if (!indicatorCodes.has(metricCode)) {
      add('unknown-metric-drill', ref, `指标下钻约束引用的指标 ${metricCode} 不在设计文档模型指标中`);
    }
    const lowerCode = metricCode.toLowerCase();
    if (lowerCode) {
      if (seenMetrics.has(lowerCode)) add('duplicate-metric-drill', ref, `指标 ${metricCode} 存在多条下钻约束`);
      seenMetrics.add(lowerCode);
    }
    const sliceable = new Set<string>();
    if (drill.sliceableBy !== undefined) {
      if (!Array.isArray(drill.sliceableBy) || drill.sliceableBy.length === 0) {
        add('invalid-sliceable-by', ref, `指标 ${metricCode} 的 sliceableBy 必须是非空字符串数组`);
      } else {
        for (const rawField of drill.sliceableBy) {
          const field = String(rawField ?? '').trim();
          if (!isSliceableFieldReference(field)) {
            add('invalid-source-field-ref', ref, `指标 ${metricCode} 的 sliceableBy 字段 "${rawField}" 不是可解析的字段引用（table:{engine}/{db}/{table}/{column} 或 库.表.列），禁止 field:/dimension: 别名`);
          }
          if (!field) continue;
          if (sliceable.has(field)) add('duplicate-sliceable-by', ref, `指标 ${metricCode} 的 sliceableBy 存在重复字段：${field}`);
          sliceable.add(field);
        }
      }
    }
  }
  for (const item of activeIndicators) {
    const cellRefs = parseDesignCellList(item.fields?.sliceableBy);
    const cellSeen = new Set<string>();
    for (const field of cellRefs) {
      if (!isSliceableFieldReference(field)) {
        add('invalid-source-field-ref', item.code, `指标 ${item.code} 的可下钻维度 "${field}" 不是可解析的字段引用（table:{engine}/{db}/{table}/{column} 或 库.表.列），禁止 field:/dimension: 别名`, 'indicators');
      }
      if (cellSeen.has(field)) {
        add('duplicate-sliceable-by', item.code, `指标 ${item.code} 的可下钻维度存在重复字段：${field}`, 'indicators');
      }
      cellSeen.add(field);
    }
    // 分析需求声明了分析维度 → 2.2 必须有非空 sliceableBy 白名单（metricDrills 或 indicator.fields.sliceableBy）。
    const businessDrills = splitDesignRefs(
      item.fields?.drill ?? item.fields?.dimensions ?? item.fields?.drillDims ?? item.fields?.drillDimensions,
    );
    if (businessDrills.length === 0) continue;
    const drill = drills.find(entry => String(entry.metricCode ?? '').trim().toLowerCase() === item.code.toLowerCase());
    const hasMetricDrill = Boolean(drill?.sliceableBy && drill.sliceableBy.map(ref => String(ref ?? '').trim()).filter(Boolean).length > 0);
    if (!hasMetricDrill && cellRefs.length === 0) {
      add('metric-drill-missing', item.code, `指标 ${item.code} 在分析需求声明了分析维度（${businessDrills.join('、')}），2.2 必须提交非空可下钻维度白名单`);
    }
  }
  return issues;
}

/** 字段层级（parentField）设计规范校验。 */
export function fieldHierarchySpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const add = (code: string, itemRef: string, message: string) => {
    issues.push({ code, itemType: 'fieldHierarchies', itemRef, severity: 'error', message });
  };
  const childParent = new Map<string, string>();
  for (const [index, hierarchy] of (model.design?.fieldHierarchies ?? []).entries()) {
    const child = String(hierarchy.child ?? '').trim();
    const parent = String(hierarchy.parent ?? '').trim();
    const ref = child || `#${index + 1}`;
    if (!isCanonicalSourceFieldId(child)) {
      add('invalid-source-field-ref', ref, `字段层级子字段 "${hierarchy.child}" 不是 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）`);
    }
    if (!isCanonicalSourceFieldId(parent)) {
      add('invalid-source-field-ref', ref, `字段层级父字段 "${hierarchy.parent}" 不是 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）`);
    }
    if (!child || !parent) continue;
    if (child === parent) {
      add('field-hierarchy-self', ref, `字段层级禁止自环：${child}`);
      continue;
    }
    const existing = childParent.get(child);
    if (existing !== undefined) {
      if (existing !== parent) {
        add('field-hierarchy-multiple-parent', ref, `子字段 ${child} 声明了多个父字段：${existing} / ${parent}`);
      } else {
        add('duplicate-field-hierarchy', ref, `字段层级重复：${child} → ${parent}`);
      }
      continue;
    }
    childParent.set(child, parent);
  }
  for (const start of childParent.keys()) {
    const seen = new Set<string>();
    let current: string | undefined = start;
    while (current) {
      if (seen.has(current)) {
        add('field-hierarchy-cycle', start, `字段层级存在环：${start}`);
        break;
      }
      seen.add(current);
      current = childParent.get(current);
    }
  }
  return issues;
}

// ── 规范校验（preflight 同构）───────────────────────────────────

export interface WarehouseDesignSpecIssue {
  code: string;
  itemType: string;
  itemRef: string;
  severity: 'error' | 'warning';
  message: string;
}

/**
 * 对模型 design 段做表格规范校验：
 * - 错误：非法分层、未声明分层、映射缺失、重复映射、封闭词表非法；
 * - 警告：模型内仍保留非规范引用（路径/IRI/带前缀字段），投影时会归一，建议 design 轮重写为规范值。
 */
export function warehouseDesignSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const push = (
    severity: WarehouseDesignSpecIssue['severity'],
    code: string,
    itemType: string,
    itemRef: string,
    message: string,
  ) => {
    issues.push({ code, severity, itemType, itemRef, message });
  };
  // 分析需求与数仓设计名称一致性（名称是两部分的业务对齐键）：
  // 条目名称与 fields.name 在回写/解析时可能分别进入不同侧，必须一致。
  for (const [collection, items] of [
    ['indicators', model.indicators],
    ['cleaningRules', model.cleaningRules],
    ['qualityRules', model.qualityRules],
  ] as const) {
    const collectionLabel = collection === 'indicators' ? '指标' : collection === 'cleaningRules' ? '清洗规则' : '质检规则';
    for (const item of items) {
      if (item.changeStatus === 'removed') continue;
      const declaredName = String(item.name ?? '').trim();
      const fieldName = String(item.fields?.name ?? '').trim();
      if (declaredName && fieldName && declaredName !== fieldName) {
        push(
          'error', 'item-name-mismatch', collection, item.code,
          `${item.code} 的名称不一致：条目名称 "${declaredName}" 与 fields.name "${fieldName}" 不同；分析需求与数仓设计必须使用同一名称`,
        );
      }
      const remark = String(item.fields?.remark ?? '').trim();
      if (!remark || /^[-—–]+$/.test(remark)) {
        push(
          'error', 'missing-remark', collection, item.code,
          `${collectionLabel} ${item.code} 缺少备注 fields.remark：2.2/2.3/2.4 的备注列必填，不能为空或「—」`,
        );
      }
    }
  }
  for (const item of model.indicators) {
    if (item.changeStatus === 'removed') continue;
    const freshnessRaw = String(item.fields?.refresh ?? item.fields?.updateFrequency ?? '').trim();
    if (freshnessRaw && !normalizeMetricFreshness(freshnessRaw)) {
      push(
        'error', 'invalid-metric-freshness', 'indicators', item.code,
        `指标 ${item.code} 的数据时效 "${freshnessRaw}" 非法（只允许：${METRIC_FRESHNESS_VALUES.join(' / ')}）`,
      );
    }
  }
  const design = model.design;
  if (!design) return issues;
  issues.push(...valueDomainSpecIssues(model), ...metricDrillSpecIssues(model), ...fieldHierarchySpecIssues(model));
  issues.push(...metricSemspecSpecIssues(model), ...aliasSpecIssues(model), ...fieldAliasSpecIssues(model));

  const declaredLayers = new Set<string>();
  for (const layer of design.layers ?? []) {
    const code = String(layer.code ?? '').trim().toLowerCase();
    if (!code) continue;
    if (!isDesignLayerCode(code)) {
      push('error', 'unknown-design-layer', 'layers', code, `未知分层 ${code}；合法分层：${WAREHOUSE_LAYER_ORDER.join('/')}`);
    }
    if (declaredLayers.has(code)) {
      push('error', 'duplicate-design-layer', 'layers', code, `分层 ${code} 重复声明`);
    }
    declaredLayers.add(code);
  }

  const layerIndex = buildTableLayerIndex(model);
  const tableDatabaseIndex = buildTableDatabaseIndex(model);
  const tableMappings = design.tableMappings ?? [];
  for (const mapping of tableMappings) {
    const layer = String(mapping.layer ?? '').trim().toLowerCase();
    if (!layer) {
      push(
        'error', 'mapping-layer-missing', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 缺少分层声明`,
      );
    } else if (!isDesignLayerCode(layer)) {
      push(
        'error', 'invalid-mapping-layer', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 的层编码 ${layer} 非法（只允许 ${WAREHOUSE_LAYER_ORDER.join('/')}）`,
      );
    } else if (declaredLayers.size > 0 && !declaredLayers.has(layer)) {
      push(
        'error', 'mapping-layer-undeclared', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 声明的层 ${layer} 未在 layers 中声明`,
      );
    }
    const database = String(mapping.database ?? '').trim().toLowerCase();
    if (database && !/^[a-z][a-z0-9_]*$/.test(database)) {
      push(
        'error', 'invalid-mapping-database', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 的数据库 database="${mapping.database}" 非法（只能是小写字母/数字/下划线，且为真实数据库名如 olist_dws）`,
      );
    }
    const rawTable = String(mapping.table ?? '').trim();
    const bareTable = normalizeDesignTableName(rawTable);
    if (rawTable && bareTable && bareTable !== cleanRefText(rawTable).toLowerCase()) {
      push(
        'warning', 'noncanonical-table-ref', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 的表名 "${rawTable}" 不是规范写法：table 列只写不带库前缀的表名 ${bareTable}，真实数据库名写入 database 字段`,
      );
    }
    const targetRef = canonicalTableRef(database || layer, rawTable);
    if (layer && rawTable && !isCanonicalTableReference(targetRef)) {
      push(
        'error', 'invalid-table-ref-format', 'tableMappings', mapping.code,
        `表映射 ${mapping.code} 的物理表引用 "${targetRef}" 不是规范「库.表」格式（库=真实数据库名，表=小写字母/数字/下划线）`,
      );
    }
    for (const source of mapping.sources ?? []) {
      const parsed = parseTableReference(source, layerIndex, 'ods');
      if (!parsed) {
        push(
          'error', 'invalid-table-ref-format', 'tableMappings', mapping.code,
          `表映射 ${mapping.code} 的上游来源 "${source}" 无法解析为「库.表」格式`,
        );
        continue;
      }
      if (!isCanonicalTableReference(parsed.canonical)) {
        push(
          'error', 'invalid-table-ref-format', 'tableMappings', mapping.code,
          `表映射 ${mapping.code} 的上游来源 "${source}" 不是规范「库.表」格式（库=真实数据库名，表=小写字母/数字/下划线）`,
        );
      }
      if (!parsed.canonicalInput) {
        push(
          'warning', 'noncanonical-table-ref', 'tableMappings', mapping.code,
          `表映射 ${mapping.code} 的上游来源 "${source}" 不是规范写法，应写为「${parsed.canonical}」`,
        );
      }
    }
  }

  const activeCleaning = new Map(
    model.cleaningRules.filter(item => item.changeStatus !== 'removed').map(item => [item.code, item]),
  );
  const seenCleaning = new Set<string>();
  for (const mapping of design.cleaningMappings ?? []) {
    const ruleCode = String(mapping.ruleCode ?? '').trim();
    const key = ruleCode.toLowerCase();
    if (seenCleaning.has(key)) {
      push(
        'error', 'duplicate-cleaning-mapping', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 存在多条物理实现映射（2.3 一条规则只允许一行）`,
      );
    }
    seenCleaning.add(key);
    const rule = activeCleaning.get(ruleCode);
    if (!rule) {
      push(
        'error', 'unknown-cleaning-rule', 'cleaningMappings', ruleCode,
        `清洗映射 ${mapping.code} 的 ruleCode ${ruleCode} 不在设计文档模型的清洗规则中`,
      );
    } else {
      const rawLevel = String(rule.fields?.targetLevel ?? '').trim().toLowerCase();
      if (rawLevel && !CLEANING_TARGET_LEVELS.has(rawLevel) && !isDesignLayerCode(rawLevel)) {
        push(
          'error', 'invalid-cleaning-target-level', 'cleaningRules', rule.code,
          `清洗规则 ${rule.code} 的目标层级 ${rawLevel} 非法（只允许 row / table / field）`,
        );
      }
    }
    const targetTableRaw = String(mapping.targetTable ?? '').trim();
    if (!targetTableRaw) {
      push(
        'error', 'cleaning-target-missing', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的物理实现映射缺少目标表 targetTable`,
      );
    } else if (normalizeDesignTableName(targetTableRaw) !== targetTableRaw.replace(/^[`"']+|[`"']+$/g, '').toLowerCase()) {
      push(
        'warning', 'noncanonical-table-ref', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的目标表 "${targetTableRaw}" 不是规范写法，应只写不带库前缀的表名 ${normalizeDesignTableName(targetTableRaw)}`,
      );
    }
    const targetLayer = String(mapping.targetLayer ?? '').trim().toLowerCase();
    if (!targetLayer) {
      push(
        'error', 'cleaning-target-layer-missing', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的物理实现映射缺少目标层 targetLayer`,
      );
    } else if (!isDesignLayerCode(targetLayer)) {
      push(
        'error', 'invalid-mapping-layer', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的目标层库前缀 ${targetLayer} 非法（只允许 ${WAREHOUSE_LAYER_ORDER.join('/')}）`,
      );
    } else if (declaredLayers.size > 0 && !declaredLayers.has(targetLayer)) {
      push(
        'error', 'cleaning-target-layer-undeclared', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的目标层 ${targetLayer} 未在 layers 中声明`,
      );
    }
    const cleaningTargetTable = targetTableRaw ? normalizeDesignTableName(targetTableRaw) : '';
    const cleaningTargetDb = tableDatabaseIndex.get(cleaningTargetTable) || targetLayer;
    const cleaningTargetRef = canonicalTableRef(cleaningTargetDb, cleaningTargetTable);
    if (targetLayer && targetTableRaw && !isCanonicalTableReference(cleaningTargetRef)) {
      push(
        'error', 'invalid-table-ref-format', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的物理目标 "${cleaningTargetRef}" 不是规范「库.表」格式（库=真实数据库名，表=小写字母/数字/下划线）`,
      );
    }
    if (mapping.sourceTable) {
      const rawSource = String(mapping.sourceTable).trim();
      const sourceTokens = rawSource.split(/[,\uFF0C\u3001;\uFF1B\n]+/).map(token => token.trim()).filter(token => token && !/^[-—–]+$/.test(token));
      for (const token of sourceTokens) {
        const parsed = parseTableReference(token, layerIndex, 'ods');
        if (!parsed || !isCanonicalTableReference(parsed.canonical)) {
          push(
            'error', 'invalid-table-ref-format', 'cleaningMappings', ruleCode,
            `清洗规则 ${ruleCode} 的来源表 "${token}" 不是规范「库.表」格式（库=真实数据库名，表=小写字母/数字/下划线）`,
          );
        }
      }
      const canonicalList = normalizeTableReferenceList(rawSource, layerIndex, 'ods', tableDatabaseIndex).join(DESIGN_LIST_SEPARATOR);
      if (rawSource && canonicalList && rawSource !== canonicalList) {
        push(
          'warning', 'noncanonical-table-ref', 'cleaningMappings', ruleCode,
          `清洗规则 ${ruleCode} 的来源表 "${rawSource}" 不是规范写法，应写为「${canonicalList}」`,
        );
      }
    }
    // 2.3 仅保留规则元数据；实现表达式 SQL 由 ETL SQL 的 @cleaning 锚点承接。
  }

  const activeQuality = new Map(
    model.qualityRules.filter(item => item.changeStatus !== 'removed').map(item => [item.code, item]),
  );
  const seenQuality = new Set<string>();
  for (const mapping of design.qualityMappings ?? []) {
    const ruleCode = String(mapping.ruleCode ?? '').trim();
    const key = ruleCode.toLowerCase();
    if (seenQuality.has(key)) {
      push(
        'error', 'duplicate-quality-mapping', 'qualityMappings', ruleCode,
        `质检规则 ${ruleCode} 存在多条物理检测目标映射（2.4 一条规则只允许一行）`,
      );
    }
    seenQuality.add(key);
    const rule = activeQuality.get(ruleCode);
    if (!rule) {
      push(
        'error', 'unknown-quality-rule', 'qualityMappings', ruleCode,
        `质检映射 ${mapping.code} 的 ruleCode ${ruleCode} 不在设计文档模型的质检规则中`,
      );
      continue;
    }
    const targetTableRaw = String(mapping.targetTable ?? '').trim();
    if (!targetTableRaw) {
      push(
        'error', 'quality-target-missing', 'qualityMappings', ruleCode,
        `质检规则 ${ruleCode} 的物理检测目标映射缺少目标表 targetTable`,
      );
    } else if (normalizeDesignTableName(targetTableRaw) !== targetTableRaw.replace(/^[`"']+|[`"']+$/g, '').toLowerCase()) {
      push(
        'warning', 'noncanonical-table-ref', 'qualityMappings', ruleCode,
        `质检规则 ${ruleCode} 的检测表 "${targetTableRaw}" 不是规范写法，应只写不带库前缀的表名 ${normalizeDesignTableName(targetTableRaw)}`,
      );
    }
    if (mapping.targetField) {
      const rawField = String(mapping.targetField).trim();
      const canonicalField = normalizeColumnNames(rawField).join(DESIGN_LIST_SEPARATOR);
      if (rawField && rawField !== canonicalField) {
        push(
          'warning', 'noncanonical-column-ref', 'qualityMappings', ruleCode,
          `质检规则 ${ruleCode} 的检测字段 "${rawField}" 不是规范写法，应只写列名：${canonicalField || '—'}`,
        );
      }
    }
    const resolved = resolveQualityDesignFields(rule, mapping);
    const normalizedType = normalizeQualityRuleType(resolved.ruleTypeRaw);
    const fieldColumns = normalizeColumnNames(mapping.targetField);
    if (SINGLE_FIELD_QUALITY_TYPES.has(normalizedType)) {
      if (fieldColumns.length > 1) {
        push(
          'error', 'quality-multi-field-not-allowed', 'qualityMappings', ruleCode,
          `质检规则 ${ruleCode} 为 ${normalizedType}：检测字段只能有一个（当前 ${fieldColumns.join('、')}），多字段必须拆成多条规则`,
        );
      } else if (fieldColumns.length === 0) {
        push(
          'error', 'quality-target-field-missing', 'qualityMappings', ruleCode,
          `质检规则 ${ruleCode} 为 ${normalizedType}：必须声明唯一检测字段 targetField（由 @quality SQL 的 WHERE/HAVING 谓词推导）`,
        );
      }
    }
    if (String(rule.fields?.fromFields ?? '').trim()) {
      push(
        'error', 'quality-forbidden-field', 'qualityRules', ruleCode,
        `质检规则 ${ruleCode} 不得再写 fromFields（已移除，字段来源由 SQL 推导）`,
      );
    }
    for (const sourceKey of ['businessInputs', 'parserInputs']) {
      const structuredInputs = parseRuleObject(rule.fields?.[sourceKey]);
      if (!structuredInputs) continue;
      for (const forbidden of ['sourceTable', 'column', 'fromFields']) {
        const value = structuredInputs[forbidden];
        if (value === undefined || value === null || value === '') continue;
        if (Array.isArray(value) && value.length === 0) continue;
        push(
          'error', 'quality-business-input-forbidden', 'qualityRules', ruleCode,
          `质检规则 ${ruleCode} 的 ${sourceKey} 不得写 ${forbidden}：由 @quality SQL 的谓词唯一字段与主表自动推导，禁止调用方覆盖`,
        );
      }
    }
    // 2.4 仅保留规则元数据；检查 SQL 由 sql/hive/quality/*.sql 的 @quality 锚点承接。
  }
  // 质检规则词表校验覆盖所有活跃规则（不依赖是否存在 qualityMappings）。
  for (const rule of activeQuality.values()) {
    const resolved = resolveQualityDesignFields(rule);
    if (!normalizeQualityRuleType(resolved.ruleTypeRaw)) {
      push(
        'error', 'invalid-quality-rule-type', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的规则类型 "${resolved.ruleTypeRaw || '<空>'}" 不在封闭词表：NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY`,
      );
    }
    if (!resolved.severityRaw || !/^P[0-2]$/.test(normalizeQualitySeverity(resolved.severityRaw))) {
      push(
        'error', 'invalid-quality-severity', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的严重级别 "${resolved.severityRaw || '<空>'}" 非法（只允许 P0 / P1 / P2）`,
      );
    }
    if (!resolved.handling || !normalizeQualityHandling(resolved.handlingRaw)) {
      push(
        'error', 'invalid-quality-handling', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的处置动作 "${resolved.handlingRaw || '<空>'}" 不在处置词表（reject / quarantine / default-fill / standardize / mark-and-keep 等）`,
      );
    }
    if (resolved.triggerRaw && !normalizeQualityTrigger(resolved.triggerRaw)) {
      push(
        'error', 'invalid-quality-trigger', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的触发方式 "${resolved.triggerRaw}" 非法（只允许 on-load / periodic；daily、monthly、每日 等周期词归一为 periodic）`,
      );
    }
  }
  // 清洗规则动作词表校验覆盖所有活跃规则。
  for (const rule of activeCleaning.values()) {
    const actionRaw = String(rule.fields?.action ?? rule.fields?.phase ?? '').trim();
    const action = normalizeCleaningAction(actionRaw) || actionRaw;
    if (action && !CLEANING_CLOSED_ACTIONS.has(action)) {
      push(
        'error', 'invalid-cleaning-action', 'cleaningRules', rule.code,
        `清洗规则 ${rule.code} 的动作 "${actionRaw}" 不在封闭词表（normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom）`,
      );
    }
  }
  return issues;
}
