/**
 * 数仓设计（第 2 部分「数仓设计」）受控表格规范。
 *
 * 本模块是第 2 部分各表格的唯一权威定义：
 * - 每个表格的列头、列顺序与每列书写规则（docs-agent 提示词、投影器共用）；
 * - 物理表/字段引用与封闭词表的归一化（设计轮入库、投影、预检共用）；
 * - 规范校验：产出与 preflight 同构的问题清单，供 validate/finalize/design 阻断。
 *
 * 统一书写约定（对齐数仓设计文档内容规范统一方案 v3）：
 * - 2.2~2.7 只承载业务/治理元数据，指标表达式/时间语义/物化绑定由 ETL SQL 锚点承载；
 * - 物理表引用一律写「库.表」（真实数据库名，如 olist_dwd.dwd_olist_order_fact_d），不写 hive/db 路径或 table: IRI；
 * - 2.2~2.7 字段引用一律写「库.表.列」（三段式），不再写 canonical ID 或业务词；
 * - 2.2~2.7 参与解析的可选单元格未声明时留空，禁止写「—」；
 * - 条目编码统一 `^[a-z][a-z0-9_]*$`；
 * - 清单类单元格用「、」分隔；枚举类字段归一为封闭词表值，非法值由校验阻断。
 */
import type {
  DesignDocItem,
  DesignDocModel,
  MetricDerivation,
  MetricSourceCombine,
  MetricSourceRef,
  MetricSourceSpec,
  MetricWindowSpec,
  WarehouseDesignFieldHierarchy,
  WarehouseDesignMetricDrill,
  WarehouseDesignQualityMapping,
  WarehouseDesignTableMapping,
  WarehouseDesignValueDomain,
  WarehouseDesignValueDomainValue,
} from './types';
import { METRIC_DERIVATIONS, METRIC_SOURCE_COMBINES } from './types';
import { WAREHOUSE_LAYER_ORDER } from './layers';
import {
  normalizeCleaningAction,
  normalizeQualityHandling,
  normalizeQualityRuleType,
  normalizeQualitySeverity,
  normalizeQualityTrigger,
} from './record-gate';
import { backendCodeForLocalIssue } from './diagnostic-codes';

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
  /** 可选扩展列（仅当模型使用扩展语义时输出；如 2.2 的 派生方式/窗口规格）。 */
  extensionColumns?: DesignTableColumnSpec[];
  /** 行级书写规则：一行代表什么、排序与占位。 */
  rowRule: string;
}

export const DESIGN_LIST_SEPARATOR = '、';
/** 条目编码（指标/清洗/质检/值域）统一格式。 */
export const METRIC_CODE_PATTERN = /^[a-z][a-z0-9_]*$/;
export const VALUE_DOMAIN_CODE_PATTERN = /^[a-z][a-z0-9_]*$/;
/** 2.5 文档内嵌枚举阈值：≤50 内嵌枚举，>50 或非首层字段必须使用引用表。 */
export const VALUE_DOMAIN_INLINE_LIMIT = 50;
export const VALUE_DOMAIN_SOURCES = ['内嵌枚举', '引用表'] as const;
export type ValueDomainSource = typeof VALUE_DOMAIN_SOURCES[number];
/** 人类可读表格的空占位符（仅用于不参与后端解析的 2.1 等章节）。 */
export const DESIGN_EMPTY_CELL = '—';
/**
 * 后端 DesignDocContractParser 只把空白视为空；2.2~2.7 参与语料解析的单元格
 * 未声明时必须留空，禁止写「—」（会被当作字面值或触发解析错误）。
 */
export const DESIGN_BACKEND_EMPTY_CELL = '';
/** 2.2 多来源来源表示例（错误信息统一附带，兼容既有断言）。 */
export const METRIC_SOURCE_TABLE_EXAMPLE = 'UNION_ALL(db.t1, db.t2)';
/** 2.2 来源表条目元数据子语法示例（错误信息统一附带）。 */
export const METRIC_SOURCE_TABLE_METADATA_EXAMPLE = "UNION_ALL(db.t1{timeField=order_date;branchFilter=status='paid';drillableFields=dim.city|dim.state}, db.t2)";

export const VALUE_DOMAIN_VALUE_TYPES = ['string', 'integer', 'decimal', 'boolean', 'date'] as const;
export const VALUE_DOMAIN_LIMITS = {
  maxSharedValues: 5000,
  maxCodeLength: 128,
  maxLabelLength: 256,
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
      col('metricCode', '指标编码', '^[a-z][a-z0-9_]*$（如 olist_m05_valid_order_cnt），与 ETL SQL 的 @metric 编码一致；一个指标编码一行'),
      col('metricName', '指标名称', '与指标模型 name 完全一致（指标定义唯一表格）'),
      col('aliases', '指标别名', '业务别名/常用说法列表，用「、」分隔；未声明留空；单条 2–64 个 Unicode 码点、≤20 条、归一后唯一、不与自身 name/其它 Metric 冲突；禁止对象形式 alias/name', false),
      col('domain', '业务域/主题', '业务域或主题名称，如 交易、履约；未声明留空', false),
      col('definition', '业务定义', '业务语言定义（必填），合并原计算口径要点：说明统计对象、业务边界、分子/分母、过滤范围、时间窗口、单位/舍入；禁止写 SQL/字段级技术表达式；技术计算由 ETL SQL @metric + @metric-time 承载'),
      col('unit', '单位', '取自 metricUnits 词表：元/万元/%/件/次/人/天/家/页/个/平方英尺/期/分 之一'),
      col('metricGrain', '统计粒度', '只能取 订单商品行/订单/自然人客户/评价/支付/卖家 之一（后端 metricGrains 词表）；不是交付对象的设计行粒度（「维度1 × 维度2」）'),
      col('sourceTable', '来源表', `单来源写主来源表一张「库.表」（真实数据库名如 olist_dwd.dwd_olist_order_fact_d），可附加元数据 db.table{branchFilter=非空原始过滤表达式;timeField=列名标识符;drillableFields=db.table.column|db.table.column}；多来源指标写 UNION_ALL(db.t1, db.t2) / UNION_DISTINCT(db.t1, db.t2) / FULL_OUTER(db.t1, db.t2)（至少 2 个 库.表 全限定且不重复，每项可带 {opts}；示例 ${METRIC_SOURCE_TABLE_METADATA_EXAMPLE}）`),
      col('targetTable', '目标表', '物化目标表「库.表」，可多个用「、」分隔；条件必填：来源表为 ods/dwd 层时必填且至少一个目标表属于 dws/ads 层；来源表为 dws/ads/dim 时可选，填写则须为 dws/ads 层；目标表须在 tableMappings 中声明并物化该指标；未声明留空', false),
      col('additivity', '可加性', 'additive / semi_additive / non_additive'),
      col('direction', '指标方向', 'higher_better / lower_better / neutral / target_range；未声明留空', false),
      col('rounding', '舍入精度', '0–10 的非负整数；未声明留空', false),
      col('sliceableBy', '可下钻维度', '「库.表.列」列表，用「、」分隔；与 ETL SQL @metric-drillable 至少一处非空；维度优先标准口径字段、不选辅助/保留筛选字段；未声明留空', false),
      col('drillPaths', '下钻路径', 'JSON 数组（元素为 {name, default, steps}）；与 @metric-drill-paths 一致；未声明留空', false),
      col('owner', '负责人', '业务责任人；未声明留空', false),
      col('remark', '备注', '必填治理备注，不得留空或写「—」', true),
    ],
    extensionColumns: [
      col('derivation', '派生方式', 'SINGLE_AGG（留空默认）或 WINDOW；仅当存在多来源或窗口派生指标时输出这两列', false),
      col('windowSpec', '窗口规格', '派生方式=WINDOW 时必填：JSON 对象字符串，仅允许 partitionBy / orderBy / frame 三键；orderBy 元素为 col 或 col ASC/DESC；frame 以 ROWS|RANGE|GROUPS 开头；至少一项非空。示例：{"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"frame":"ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"}', false),
    ],
    rowRule: '一个指标编码一行，按分析需求指标顺序；2.2 只承载业务/治理元数据（业务定义合并口径要点、来源表主表/多来源、目标表条件必填、可下钻维度），不写逻辑表达式/过滤谓词/关联路径/时间绑定/查询语义/计算口径列；技术表达式/时间语义/可下钻维度锚点由 ETL SQL 的 @metric/@metric-time/@metric-drillable/@metric-drill-paths 承载。仅当存在多来源 sourceSpec 或窗口派生指标时在「备注」后追加 派生方式、窗口规格 两列（共 18 列，与后端兼容）；全部指标为单来源 SINGLE_AGG 时保持 16 列。2.2 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'cleaning',
    section: '2.3',
    title: '数据清洗',
    columns: [
      col('ruleCode', '规则编码', '^[a-z][a-z0-9_]*$，与 ETL SQL @cleaning 锚点编码一致（数据清洗唯一表格）'),
      col('ruleName', '规则名称', '体现加工动作与对象，如 订单时间标准化、商品品类英文映射、负金额置空、无效订单行过滤、客户最新评价去重、有效订单标记派生'),
      col('meaning', '业务含义', '自然语言说明规则的业务目的、作用对象/范围与预期结果；覆盖数据清洗（标准化、缺失填充、异常值处理、去重、键修复）、数据转换（类型/格式/单位转换、编码映射、派生字段、聚合/窗口计算）与数据过滤（行级过滤、无效数据剔除），不要只写“清理脏数据”'),
      col('exception', '异常处理说明', '规则执行异常/边界情况的处置策略，如空值保留、未命中映射保留原值、非法值置空、无法解析转质检清单、异常行隔离/拒绝等；未声明留空', false),
      col('owner', '负责人', '规则业务/数据责任人；未声明留空', false),
      col('remark', '备注', '必填治理备注，可记录规则影响范围、依赖、例外说明、证据来源或与指标口径的关联；不得留空或写「—」', true),
    ],
    rowRule: '一条清洗规则一行，按清洗规则模型顺序；仅保留规则元数据（规则编码/名称/业务含义/异常处理说明/负责人/备注），实现元数据由 ETL SQL 的 -- @cleaning: <ruleCode> action=<action> version=<vN> target=<outputAlias|row> [params=<JSON>] 锚点承接；执行顺序由锚点所在语句顺序决定。2.3 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'quality',
    section: '2.4',
    title: '质检规则',
    columns: [
      col('ruleCode', '规则编码', '^[a-z][a-z0-9_]*$，与质检 SQL 文件名、@quality 编码一致（质检规则唯一表格）'),
      col('ruleName', '规则名称', '与质检规则模型 name 一致'),
      col('meaning', '业务含义', '规则目的与检查对象说明'),
      col('severity', '严重级别', 'P0 / P1 / P2，不得低于需求侧声明'),
      col('handling', '处置动作', 'reject / quarantine / default-fill / standardize / mark-and-keep / purge-stale / rebuild-partition（完整 7 项封闭词表）'),
      col('trigger', '触发方式', 'on-load / periodic'),
      col('acceptance', '验收标准', '格式：(abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]，如 abnormal_cnt <= 0、pass_rate >= 99.9%'),
      col('metricRef', 'metricRef', '条件必填：METRIC_CONSISTENCY 必填；UPSTREAM_DOWNSTREAM_RECON 可选；其他规则类型留空；值为 2.2 指标编码（^[a-z][a-z0-9_]*$）且必须存在于 2.2 指标定义', false),
      col('owner', '负责人', '业务责任人；未声明留空', false),
      col('remark', '备注', '必填治理备注，不得留空或写「—」', true),
    ],
    rowRule: '一条质检规则一行，按质检规则模型顺序；仅保留规则元数据（含验收标准与 metricRef），不写规则类型/参数/阈值/检查 SQL 列；规则类型来自 -- @quality: <ruleCode> type=<ruleType> target=<库.表> [fields=<col,...>] [metricRef=<metricCode>] 锚点，检查 SQL 落 sql/{engine}/quality/<ruleCode>.sql。2.4 只允许这一张表，可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'valueDomains',
    section: '2.5',
    title: '值域定义',
    columns: [
      col('name', '值域编码', '^[a-z][a-z0-9_]*$（资产 ID valuedomain:{name}），归一后唯一；不再允许连字符'),
      col('label', '值域名称', '中文/业务展示名；未声明留空', false),
      col('valueType', '值类型', 'string / integer / decimal / boolean / date 之一'),
      col('source', '值域来源', '必填（不设默认）：内嵌枚举 或 引用表'),
      col('values', '枚举值', '仅 内嵌枚举 填写：code=label（序号:n），多个用「；」分隔；条目数 ≤50；code 不得含 = / : / ； / 换行；label 不得含「；」/换行；code 唯一且符合值类型；引用表 时留空', false),
      col('sourceTable', '引用表', '仅 引用表 填写：库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])；code_col/label_col 必填，有层级时 parent_col 必填；枚举值 留空', false),
      col('usedBy', '引用字段', '使用该值域的字段（usesValueDomain），「库.表.列」列表，用「、」分隔；至少一个', true),
      col('remark', '备注', '可选资源备注；引用表模式建议在此或 1.6 记录行数/证据来源（仅提示，不阻断）；未填写留空', false),
    ],
    rowRule: '一个共享 ValueDomain 一行，按值域编码排序；2.5 只允许这一张表；值域来源必填（内嵌枚举/引用表），内嵌枚举 ≤50 条（VALUE_DOMAIN_INLINE_LIMIT=50），>50 或非首层字段必须引用表；有层级首层按 50 阈值、非首层必须引用表；形态 B 单字段值内层级统一引用表（parent_col）；引用表模式不展开枚举值，静态解析只校验表和列存在；可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'fieldHierarchies',
    section: '2.6',
    title: '字段层级',
    columns: [
      col('child', '子字段', '「库.表.列」三段式（如 olist_dim.dim_region.district_code），不得写 canonical ID 或裸列名'),
      col('parent', '父字段', '「库.表.列」三段式；子字段单父、可跨表、不得自环或成环；同一子字段重复声明不同父字段报错'),
      col('remark', '备注', '层级说明；未填写留空', false),
    ],
    rowRule: '一条 parentField 层级（子字段 → 父字段）一行；2.6 只允许这一张表；只表达字段之间层级（如 district_code → city_code → province_code），不表达值内层级（值内层级由 2.5 引用表 parent_col 表达）；可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'fieldAliases',
    section: '2.7',
    title: '字段别名',
    columns: [
      col('field', '字段', '「库.表.列」三段式（如 olist_dim.dim_olist_product.product_category_en），不得写 canonical ID 或裸列名'),
      col('aliases', '字段别名', '业务别名/常用说法，用「、」分隔；未维护留空；单条 2–64 码点、≤20 条；同表归一后唯一；不得与同表字段 name 或其它字段别名冲突；跨表允许'),
      col('remark', '备注', '别名用途/口径说明；未填写留空', false),
    ],
    rowRule: '一个字段一行，按字段「库.表.列」排序；2.7 只允许这一张表；仅标准维度字段/度量字段补充业务别名（如 product_category_en → 商品品类、品类、类目）；业务维度别名写入标准字段，通用对象同义词/查询词保留在 askdata 语义词典 YAML，不写入 2.7；可选单元格未声明留空，禁止写「—」。',
  },
  {
    id: 'physicalTableMappings',
    section: '2.1',
    title: '物理表映射',
    columns: [
      col('code', '映射编码', '映射唯一编码（^[A-Za-z0-9][A-Za-z0-9_.:-]*$），一条映射一行'),
      col('deliveryCode', '交付对象', '对应 1.4 deliveryObjects.code；ads 表必填，中间层可为空', false),
      col('layer', '分层', 'ods/dwd/dws/ads/dim/dqc/tmp 之一，须已在 2.1 分层表声明（ods 除外）'),
      col('physicalTable', '物理表（库.表）', '规范「库.表」（真实数据库名.物理表名），如 olist_dws.dws_olist_order_d'),
      col('grain', '粒度', '一行代表的业务粒度；未声明留空', false),
      col('engine', '引擎', '计算引擎（如 hive）；未声明留空，同时作为 2.5/2.6/2.7 字段引用 canonical 化的引擎来源（缺省 hive）', false),
      col('materializes', '物化指标', '物化的指标编码列表，用「、」分隔；默认留空', false),
      col('sources', '来源', '上游表「库.表」列表，用「、」分隔；未声明留空', false),
    ],
    rowRule: '一张物理表一行，按层顺序 ods→dwd→dws→ads→dim→dqc→tmp、同层按表名字典序排序；由 docs_designDoc operation=design 维护。',
  },
  {
    id: 'cleaningPhysicalMappings',
    section: '2.8',
    title: '清洗物理映射',
    columns: [
      col('ruleCode', '规则编码', '必须存在于 2.3 清洗规则；一条规则只允许一条映射'),
      col('sourceTable', '源表', '「库.表」列表，用「、」分隔；可留空', false),
      col('targetTable', '目标表', '不带库前缀的裸表名（模型 targetTable 原值）'),
      col('action', '动作', '封闭词表：normalize-type / normalize-format / map-code / convert-unit / handle-outlier / filter-rows / repair-key / fill-missing / dedupe / derive-field / derive-aggregate / derive-window / custom；与 ETL SQL -- @cleaning action= 一致'),
      col('target', '目标', 'row（filter-rows / dedupe 整行处理）或输出列别名（字段级派生，标识符 [A-Za-z_][A-Za-z0-9_]*）；与 -- @cleaning target= 一致'),
      col('version', '版本', 'vN 或 vN.M（如 v1 / v2.1）；未声明留空（默认 v1）', false),
      col('params', '参数', 'JSON 对象字符串（如 {"keys":["order_id"],"keep":"last"}）；未声明留空', false),
    ],
    rowRule: '一条清洗规则一行，按 cleaningMappings 数组顺序；动作/目标/版本/参数是 ETL SQL -- @cleaning 锚点的权威来源；目标表写裸表名，带库前缀由设计规范告警。',
  },
  {
    id: 'qualityPhysicalMappings',
    section: '2.8',
    title: '质检物理映射',
    columns: [
      col('ruleCode', '规则编码', '必须存在于 2.4 质检规则；一条规则只允许一条映射'),
      col('ruleType', '规则类型', '封闭词表：NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY / VALUE_DOMAIN_CONFORM / UNIQUE_KEY / FOREIGN_KEY / REGEX_FORMAT'),
      col('targetTable', '目标表', '不带库前缀的裸表名'),
      col('targetField', '目标字段', '不带表前缀的裸列名；单字段规则（NOT_NULL/VALUE_RANGE）必填', false),
      col('params', '参数', 'JSON 对象字符串（如 {"min":0,"max":100} / {"tolerance":0.01}）；未声明留空', false),
    ],
    rowRule: '一条质检规则一行，按 qualityMappings 数组顺序；规则类型只在 2.8.2 承载（2.4 无规则类型列）；参数是检查 SQL 条件阈值的权威来源。',
  },
  {
    id: 'metricTimeBindings',
    section: '2.8',
    title: '指标时间绑定',
    columns: [
      col('metricCode', '指标编码', '必须存在于 2.2 指标定义；每个指标恰好一条时间绑定'),
      col('field', '时间字段', '事件时间列名标识符 [A-Za-z_][A-Za-z0-9_]*（来源表列）'),
      col('grain', '时间粒度', 'minute / hour / day / week / month / quarter / year 之一'),
      col('role', '时间角色', 'order / pay / ship / refund / snapshot / other 之一'),
      col('timezone', '时区', 'IANA 时区，如 America/Sao_Paulo / UTC'),
      col('alignment', '对齐方式', 'start_inclusive_end_exclusive / start_inclusive_end_inclusive'),
      col('requiredFilter', '必选过滤', 'true / false（指标计算是否强制时间过滤）'),
      col('remark', '备注', '时间口径说明；未声明留空', false),
    ],
    rowRule: '一个指标编码一行，按 2.2 指标顺序；与 ETL SQL -- @metric-time 的 6 键（field/grain/role/timezone/alignment/required_filter）一一对应；2.8.3 只允许这一张表。',
  },
  {
    id: 'tableRelations',
    section: '2.1',
    title: '表间关联',
    columns: [
      col('code', '关联编码', '关联唯一编码（^[A-Za-z0-9][A-Za-z0-9_.:-]*$），一条关联一行'),
      col('leftTable', '左表', '规范「库.表」；须在 2.1 物理表映射或已发布资产中'),
      col('leftFields', '左字段', '左表关联列名，多列用「、」分隔；数量与右字段一致'),
      col('rightTable', '右表', '规范「库.表」'),
      col('rightFields', '右字段', '右表关联列名，多列用「、」分隔'),
      col('cardinality', '基数', '1:1 / 1:N / N:1 / N:M 之一（左:右）'),
      col('remark', '备注', '关联语义/过滤条件说明；未声明留空', false),
    ],
    rowRule: '一条跨表关联一行，按关联编码排序；DWS/ADS 跨表 join 必须在此声明左右表、关联键与基数；2.1 只允许「数仓分层」「物理表映射」「表间关联」三张表。',
  },
];

/** 生成注入 docs-agent 提示词的规范摘要（与投影器共用同一份定义）。 */
export function warehouseDesignTableSpecPrompt(): string {
  return WAREHOUSE_DESIGN_TABLE_SPECS.map((spec) => {
    const optional = spec.extensionColumns?.length
      ? `（可选扩展列：${spec.extensionColumns.map(column => column.label).join(' | ')}；${spec.extensionColumns.map(column => `${column.label}=${column.rule}`).join('；')}）`
      : '';
    const columns = [...spec.columns, ...(spec.extensionColumns ?? [])];
    return `      · ${spec.section}「${spec.title}」表头：${spec.columns.map(column => column.label).join(' | ')}${optional}；行写法：${spec.rowRule} 列格式：${columns.map(column => `${column.label}=${column.rule}`).join('；')}`;
  }).join('\n');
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

const THREE_PART_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;

/** 是否为规范「库.表.列」三段式字段引用（2.2 可下钻维度 / 2.5 引用字段 / 2.6 / 2.7 统一写法）。 */
export function isThreePartFieldReference(value: unknown): boolean {
  return THREE_PART_FIELD_PATTERN.test(cleanRefText(value));
}

/** 文档展示用字段引用：canonical id → 真实「库.表.列」；已是三段式则原样返回。 */
export function displayFieldReference(value: unknown, _layerIndex?: Map<string, string>): string {
  const parsed = parseSourceFieldId(value);
  if (!parsed) return cleanRefText(value);
  return `${parsed.db}.${parsed.table}.${parsed.column}`;
}

/**
 * 字段引用归一为 canonical SourceField ID（table:{engine}/{db}/{table}/{column}）。
 * 接受 canonical ID 或「库.表.列」三段式；engine 缺省取 hive（与本地 DDL/模型默认一致）。
 */
export function toCanonicalSourceFieldId(value: unknown, engine = 'hive'): string {
  const raw = cleanRefText(value);
  const parsed = parseSourceFieldId(raw);
  if (parsed) return raw;
  if (THREE_PART_FIELD_PATTERN.test(raw)) {
    const [db, table, column] = raw.split('.');
    return `table:${engine}/${db}/${table}/${column}`;
  }
  return '';
}

/** 是否为可接受的字段引用：canonical SourceField ID 或「库.表.列」三段式。 */
export function isDesignFieldReference(value: unknown): boolean {
  return isCanonicalSourceFieldId(value) || isThreePartFieldReference(value);
}

/** 2.2 业务定义合并口径要点：优先保留业务定义，补充计算口径中不重复的内容。 */
export function mergeMetricDefinition(fields: Record<string, string> | undefined): string {
  const source = fields ?? {};
  const definition = String(source.definition ?? source.meaning ?? source.businessMeaning ?? '').trim();
  const caliber = String(source.caliber ?? '').trim();
  if (!definition) return caliber;
  if (!caliber || definition.includes(caliber)) return definition;
  if (caliber.includes(definition)) return caliber;
  return `${definition}；口径：${caliber}`;
}

export interface ParsedValueDomainReferenceTable {
  database: string;
  table: string;
  /** 规范「库.表」。 */
  tableRef: string;
  codeColumn: string;
  labelColumn: string;
  parentColumn?: string;
  levelColumn?: string;
}

const VALUE_DOMAIN_REF_TABLE_PATTERN = /^([a-z][a-z0-9_]*\.[a-z0-9_]+)\s*\(([^)]*)\)$/;

/** 解析 2.5 引用表：`库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])`。 */
export function parseValueDomainReferenceTable(raw: unknown): ParsedValueDomainReferenceTable | null {
  const text = cleanRefText(raw);
  if (!text) return null;
  const match = VALUE_DOMAIN_REF_TABLE_PATTERN.exec(text);
  if (!match) return null;
  const tableRef = match[1]!;
  const [database, table] = tableRef.split('.') as [string, string];
  const options: Record<string, string> = {};
  for (const segment of match[2]!.split(/[;；]/).map(part => part.trim()).filter(Boolean)) {
    const eq = segment.indexOf('=');
    if (eq <= 0) return null;
    const key = segment.slice(0, eq).trim().toLowerCase();
    const value = segment.slice(eq + 1).trim().replace(/^[`"']+|[`"']+$/g, '');
    if (!value) return null;
    options[key] = value;
  }
  const codeColumn = options.code_col ?? '';
  const labelColumn = options.label_col ?? '';
  if (!codeColumn || !labelColumn) return null;
  return {
    database,
    table,
    tableRef,
    codeColumn,
    labelColumn,
    ...(options.parent_col ? { parentColumn: options.parent_col } : {}),
    ...(options.level_col ? { levelColumn: options.level_col } : {}),
  };
}

/** 渲染 2.5 引用表单元格。 */
export function formatValueDomainReferenceTable(input: {
  database?: string;
  table?: string;
  tableRef?: string;
  codeColumn?: string;
  labelColumn?: string;
  parentColumn?: string;
  levelColumn?: string;
}): string {
  const tableRef = input.tableRef
    || (input.database && input.table ? `${input.database}.${input.table}` : '');
  if (!tableRef || !input.codeColumn || !input.labelColumn) return '';
  const parts = [`code_col=${input.codeColumn}`, `label_col=${input.labelColumn}`];
  if (input.parentColumn) parts.push(`parent_col=${input.parentColumn}`);
  if (input.levelColumn) parts.push(`level_col=${input.levelColumn}`);
  return `${tableRef}(${parts.join('; ')})`;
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
 * 条目用「；」分隔，单条仅支持 `code=label（序号:n）`（模型仅承载 code/label/ordinal）。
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

/** 2.5 引用字段：文档统一输出「库.表.列」三段式（模型内部可为 canonical ID）。 */
export function formatValueDomainUsedBy(usedBy: readonly string[] | undefined, layerIndex?: Map<string, string>): string {
  const refs = (usedBy ?? []).map(ref => displayFieldReference(ref, layerIndex)).filter(Boolean);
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

/** 2.4 质检规则各列的有效值：ruleType 优先取 2.8.2 映射（2.4 无规则类型列），业务字段以 2.4 规则条目为权威。 */
export function resolveQualityDesignFields(
  item: DesignDocItem,
  mapping?: WarehouseDesignQualityMapping,
): ResolvedQualityDesignFields {
  const fields = item.fields ?? {};
  const text = (value: unknown): string => String(value ?? '').trim();
  const ruleTypeRaw = text(mapping?.ruleType) || text(fields.type ?? fields.ruleType);
  const ruleType = normalizeQualityRuleType(ruleTypeRaw) || ruleTypeRaw;
  const severityRaw = text(fields.severity) || text(mapping?.severity);
  const normalizedSeverity = normalizeQualitySeverity(severityRaw);
  const severity = /^P[0-2]$/.test(normalizedSeverity) ? normalizedSeverity : severityRaw;
  const handlingRaw = text(fields.handling ?? fields.remediation) || text(mapping?.handling);
  const handling = normalizeQualityHandling(handlingRaw) || handlingRaw;
  const triggerRaw = text(fields.trigger) || text(mapping?.trigger);
  const trigger = normalizeQualityTrigger(triggerRaw) || triggerRaw || 'on-load';
  return { ruleTypeRaw, ruleType, severityRaw, severity, handlingRaw, handling, triggerRaw, trigger };
}

const SINGLE_FIELD_QUALITY_TYPES = new Set(['NOT_NULL', 'VALUE_RANGE']);
const METRIC_ADDITIVITIES = new Set(['additive', 'semi_additive', 'non_additive']);
const METRIC_DIRECTIONS = new Set(['higher_better', 'lower_better', 'neutral', 'target_range']);
export const CLEANING_ACTION_VALUES = [
  'normalize-type', 'normalize-format', 'map-code', 'convert-unit', 'handle-outlier', 'filter-rows',
  'repair-key', 'fill-missing', 'dedupe', 'derive-field', 'derive-aggregate', 'derive-window', 'custom',
] as const;
const CLEANING_CLOSED_ACTIONS = new Set<string>(CLEANING_ACTION_VALUES);
const CLEANING_ROW_ACTIONS = new Set(['filter-rows', 'dedupe']);
export const TABLE_RELATION_CARDINALITIES = ['1:1', '1:N', 'N:1', 'N:M'] as const;
const TABLE_RELATION_CARDINALITY_SET = new Set<string>(TABLE_RELATION_CARDINALITIES);
const DESIGN_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DESIGN_TIMEZONE_PATTERN = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/;
const CLEANING_VERSION_PATTERN = /^v\d+(\.\d+)?$/;

/** 校验 JSON 对象字符串（空对象也合法）；返回错误描述或 null。 */
export function validateJsonObjectCell(raw: unknown): string | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return `不是合法 JSON：${error instanceof Error ? error.message : String(error)}`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '必须是 JSON 对象（{...}），不能是数组或标量';
  }
  return null;
}

// ── v1.29 值域 / 指标下钻约束 / 字段层级规范校验 ────────────────────

const VALUE_DOMAIN_NAME_PATTERN = VALUE_DOMAIN_CODE_PATTERN;
const DECIMAL_PATTERN = /^(0(\.\d+)?|[1-9]\d*(\.\d+)?|-([1-9]\d*(\.\d+)?|0\.\d*[1-9]\d*))$/;
const INTEGER_PATTERN = /^-?\d+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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
export const METRIC_UNIT_VALUES = ['元', '万元', '%', '件', '次', '人', '天', '家', '页', '个', '平方英尺', '期', '分'] as const;
export const TIME_WINDOW_TYPES = ['calendar', 'trailing'] as const;
export const METRIC_ALIAS_LIMITS = { minCodePoints: 2, maxCodePoints: 64, maxPerAsset: 20 } as const;
export const FIELD_ALIAS_LIMITS = { minCodePoints: 2, maxCodePoints: 64, maxPerAsset: 20 } as const;

const ALIAS_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function isBareMetricSourceTable(value: unknown): boolean {
  const text = String(value ?? '').trim();
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(text);
}

// ── 2.2 多来源指标（sourceSpec）与窗口派生（derivation/windowSpec）解析与校验 ──

const METRIC_SOURCE_COMBINE_FUNCTIONS: Record<string, MetricSourceCombine> = {
  UNION_ALL: 'UNION_ALL',
  UNION_DISTINCT: 'UNION_DISTINCT',
  FULL_OUTER: 'FULL_OUTER',
};
export const METRIC_SOURCE_REFERENCE_KEYS = ['branchFilter', 'timeField', 'drillableFields'] as const;
export const METRIC_WINDOW_SPEC_KEYS = ['partitionBy', 'orderBy', 'frame'] as const;
export const METRIC_WINDOW_SPEC_EXAMPLE = '{"partitionBy":["customer_id"],"orderBy":["order_date DESC"],"frame":"ROWS BETWEEN 6 PRECEDING AND CURRENT ROW"}';
const WINDOW_FIELD_PATTERN = /^(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_.$]*)$/;
const WINDOW_ORDER_FIELD_PATTERN = /^(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_.$]*)(?:\s+(?:ASC|DESC))?$/i;
const WINDOW_FRAME_PATTERN = /^(?:ROWS|RANGE|GROUPS)\b/i;
const METRIC_SOURCE_TIME_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function metricSourceSyntaxHint(combine?: string): string {
  const head = combine
    ? `${combine}(db.t1, db.t2)`
    : 'db.table 或 UNION_ALL(db.t1, db.t2) / UNION_DISTINCT(db.t1, db.t2) / FULL_OUTER(db.t1, db.t2)';
  return `示例 ${head}（带元数据示例 ${METRIC_SOURCE_TABLE_METADATA_EXAMPLE}）`;
}

/**
 * 顶层分隔符切分：尊重 {}、() 与单/双/反引号字符串，禁止简单 split 破坏
 * branchFilter 等原始表达式（如 status='paid,refunded' 或 IF(a,b,c)）。
 */
function splitTopLevelSourceText(raw: string, delimiters: string): { parts: string[]; error?: string } {
  const parts: string[] = [];
  let current = '';
  let braceDepth = 0;
  let parenDepth = 0;
  let quote: string | null = null;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && index + 1 < raw.length) {
        current += raw[index + 1]!;
        index += 1;
        continue;
      }
      if (ch === quote) {
        if (raw[index + 1] === quote) {
          current += raw[index + 1]!;
          index += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) return { parts, error: '花括号不匹配' };
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) return { parts, error: '括号不匹配' };
      current += ch;
      continue;
    }
    if (delimiters.includes(ch) && braceDepth === 0 && parenDepth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) return { parts, error: '引号未闭合' };
  if (braceDepth !== 0) return { parts, error: '花括号不匹配' };
  if (parenDepth !== 0) return { parts, error: '括号不匹配' };
  parts.push(current);
  return { parts };
}

function parseSourceDrillableFields(value: string, label: string): { fields?: string[]; errors: string[] } {
  const errors: string[] = [];
  const rawTokens = value.split('|').map(token => token.trim());
  if (rawTokens.length === 0 || rawTokens.some(token => !token)) {
    return { errors: [`${label} drillableFields 必须是非空的「db.table.column」列表（| 分隔），不允许空元素；${metricSourceSyntaxHint()}`] };
  }
  const fields: string[] = [];
  for (const field of rawTokens) {
    if (!isThreePartFieldReference(field)) {
      errors.push(`${label} drillableFields 元素 "${field}" 必须是「库.表.列」三段式全限定字段；${metricSourceSyntaxHint()}`);
      continue;
    }
    if (!fields.includes(field)) fields.push(field);
  }
  if (errors.length > 0) return { errors };
  if (fields.length === 0) {
    return { errors: [`${label} drillableFields 列表不能为空；${metricSourceSyntaxHint()}`] };
  }
  return { fields, errors: [] };
}

/** 解析单个来源表条目：`db.table` 或 `db.table{branchFilter=...;timeField=...;drillableFields=...}`。 */
export function parseMetricSourceRefToken(tokenRaw: string, label = '来源表'): { ref?: MetricSourceRef; errors: string[] } {
  const token = String(tokenRaw ?? '').trim();
  if (!token) {
    return { errors: [`${label}条目为空；${metricSourceSyntaxHint()}`] };
  }
  const braceIndex = token.indexOf('{');
  let tableText = token;
  let optionsText: string | undefined;
  if (braceIndex >= 0) {
    const closeIndex = token.lastIndexOf('}');
    if (closeIndex < braceIndex || token.slice(closeIndex + 1).trim()) {
      return { errors: [`${label}条目 "${token}" 的元数据花括号格式非法（应为 db.table{key=value;key=value}）；${metricSourceSyntaxHint()}`] };
    }
    tableText = token.slice(0, braceIndex).trim();
    optionsText = token.slice(braceIndex + 1, closeIndex).trim();
    if (braceIndex !== token.indexOf('{') || token.indexOf('{', braceIndex + 1) >= 0) {
      return { errors: [`${label}条目 "${token}" 不允许嵌套花括号；${metricSourceSyntaxHint()}`] };
    }
  } else if (token.includes('}')) {
    return { errors: [`${label}条目 "${token}" 存在未匹配的「}」；${metricSourceSyntaxHint()}`] };
  }
  if (!isCanonicalTableReference(tableText)) {
    return { errors: [`${label} "${tableText || '<空>'}" 不是规范「库.表」（真实数据库名）；${metricSourceSyntaxHint()}`] };
  }
  const ref: MetricSourceRef = { table: tableText };
  if (optionsText === undefined) return { ref, errors: [] };
  if (!optionsText) {
    return { errors: [`${label} ${tableText} 的元数据 {...} 不能为空；仅允许 branchFilter / timeField / drillableFields；${metricSourceSyntaxHint()}`] };
  }
  const errors: string[] = [];
  const split = splitTopLevelSourceText(optionsText, ';；');
  if (split.error) {
    return { errors: [`${label} ${tableText} 的元数据格式非法（${split.error}）；${metricSourceSyntaxHint()}`] };
  }
  const seenKeys = new Set<string>();
  for (const rawOption of split.parts) {
    const option = rawOption.trim();
    const optionLabel = `${label} ${tableText}`;
    if (!option) {
      errors.push(`${optionLabel} 的元数据存在空选项（禁止连续分号或空值）；${metricSourceSyntaxHint()}`);
      continue;
    }
    const eqIndex = option.indexOf('=');
    if (eqIndex <= 0) {
      errors.push(`${optionLabel} 的元数据项 "${option}" 必须为 key=value；${metricSourceSyntaxHint()}`);
      continue;
    }
    const key = option.slice(0, eqIndex).trim();
    const value = option.slice(eqIndex + 1).trim();
    if (!(METRIC_SOURCE_REFERENCE_KEYS as readonly string[]).includes(key)) {
      errors.push(`${optionLabel} 的元数据键 "${key}" 非法：只允许 branchFilter / timeField / drillableFields；${metricSourceSyntaxHint()}`);
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push(`${optionLabel} 的元数据键 "${key}" 重复声明；${metricSourceSyntaxHint()}`);
      continue;
    }
    seenKeys.add(key);
    if (!value) {
      errors.push(`${optionLabel} 的元数据 ${key} 不能为空；${metricSourceSyntaxHint()}`);
      continue;
    }
    if (key === 'branchFilter') {
      ref.branchFilter = value;
    } else if (key === 'timeField') {
      if (!METRIC_SOURCE_TIME_FIELD_PATTERN.test(value)) {
        errors.push(`${optionLabel} 的 timeField "${value}" 非法：必须是列名标识符 [A-Za-z_][A-Za-z0-9_]*；${metricSourceSyntaxHint()}`);
      } else {
        ref.timeField = value;
      }
    } else if (key === 'drillableFields') {
      const parsed = parseSourceDrillableFields(value, optionLabel);
      if (parsed.errors.length > 0) errors.push(...parsed.errors);
      else if (parsed.fields) ref.drillableFields = parsed.fields;
    }
  }
  if (errors.length > 0) return { errors };
  return { ref, errors: [] };
}

/** 解析 2.2「来源表」单元格：单表 db.table / db.table{opts}（SINGLE）或 UNION_ALL/UNION_DISTINCT/FULL_OUTER(...)。 */
export function validateMetricSourceTable(raw: unknown): MetricSourceParseResult {
  const text = cleanRefText(raw);
  if (!text) return { errors: [] };
  const fnMatch = /^([A-Za-z][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(text);
  if (fnMatch) {
    const fn = fnMatch[1]!.toUpperCase();
    const combine = METRIC_SOURCE_COMBINE_FUNCTIONS[fn];
    if (!combine) {
      return {
        errors: [`来源表多来源组合 ${fnMatch[1]} 非法：只允许 UNION_ALL / UNION_DISTINCT / FULL_OUTER，示例 ${METRIC_SOURCE_TABLE_EXAMPLE}（带元数据示例 ${METRIC_SOURCE_TABLE_METADATA_EXAMPLE}）`],
      };
    }
    const split = splitTopLevelSourceText(fnMatch[2]!, ',，');
    if (split.error) {
      return {
        errors: [`来源表 ${text} 参数切分失败（${split.error}）；${metricSourceSyntaxHint(combine)}`],
      };
    }
    const tokens = split.parts.map(token => token.trim());
    if (tokens.every(token => !token)) {
      return { errors: [`来源表 ${text} 至少需要 2 个「库.表」全限定来源表；${metricSourceSyntaxHint(combine)}`] };
    }
    const errors: string[] = [];
    const seen = new Set<string>();
    const sources: MetricSourceRef[] = [];
    for (const token of tokens) {
      if (!token) {
        errors.push(`来源表 ${text} 的 ${combine} 存在空来源表条目；${metricSourceSyntaxHint(combine)}`);
        continue;
      }
      const parsed = parseMetricSourceRefToken(token, `来源表 ${combine} 的`);
      if (parsed.errors.length > 0) {
        errors.push(...parsed.errors);
        continue;
      }
      const ref = parsed.ref!;
      const duplicateKey = ref.table.toLowerCase();
      if (seen.has(duplicateKey)) {
        errors.push(`来源表 ${text} 存在重复来源表 ${ref.table}（至少 2 个不同「库.表」全限定且不重复，如 ${METRIC_SOURCE_TABLE_EXAMPLE}；带元数据示例 ${METRIC_SOURCE_TABLE_METADATA_EXAMPLE}）`);
        continue;
      }
      seen.add(duplicateKey);
      sources.push(ref);
    }
    if (tokens.length < 2) {
      errors.push(`来源表 ${text} 至少需要 2 个「库.表」全限定来源表；${metricSourceSyntaxHint(combine)}`);
    }
    if (errors.length > 0) return { errors };
    return { spec: { combine, sources }, errors: [] };
  }
  const parsedSingle = parseMetricSourceRefToken(text, '来源表');
  if (parsedSingle.errors.length > 0) return { errors: parsedSingle.errors };
  return { spec: { combine: 'SINGLE', sources: [parsedSingle.ref!] }, errors: [] };
}

/** 解析模型字段 fields.sourceSpec（JSON 字符串或对象）。 */
export function parseMetricSourceSpecField(raw: unknown): MetricSourceParseResult {
  if (raw === undefined || raw === null) return { errors: [] };
  if (typeof raw === 'string' && !raw.trim()) return { errors: [] };
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return {
        errors: [`sourceSpec 不是合法 JSON 对象，示例 {"combine":"UNION_ALL","sources":[{"table":"db.t1"},{"table":"db.t2"}]}`],
      };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { errors: ['sourceSpec 必须是对象 {combine, sources}（sources 元素为 {table, branchFilter?, timeField?, drillableFields?}）'] };
  }
  const record = value as Record<string, unknown>;
  const unknownTopKeys = Object.keys(record).filter(key => key !== 'combine' && key !== 'sources');
  if (unknownTopKeys.length > 0) {
    return { errors: [`sourceSpec 包含未知键 ${unknownTopKeys.join('、')}：只允许 combine / sources；${metricSourceSyntaxHint()}`] };
  }
  const combineRaw = String(record.combine ?? '').trim().toUpperCase();
  if (!(METRIC_SOURCE_COMBINES as readonly string[]).includes(combineRaw)) {
    return { errors: [`sourceSpec.combine=${combineRaw || '<空>'} 非法（只允许 ${METRIC_SOURCE_COMBINES.join(' / ')}）`] };
  }
  const combine = combineRaw as MetricSourceCombine;
  const rawSources = record.sources;
  if (!Array.isArray(rawSources) || rawSources.length === 0) {
    return { errors: ['sourceSpec.sources 必须是非空数组（元素为 {table}，table 写规范「库.表」）'] };
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  const sources: MetricSourceRef[] = [];
  for (const [index, item] of rawSources.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`sourceSpec.sources[${index}] 必须是对象 {table, branchFilter?, timeField?, drillableFields?}；${metricSourceSyntaxHint()}`);
      continue;
    }
    const row = item as Record<string, unknown>;
    const unknownKeys = Object.keys(row).filter(key => !['table', ...METRIC_SOURCE_REFERENCE_KEYS].includes(key));
    if (unknownKeys.length > 0) {
      errors.push(`sourceSpec.sources[${index}] 包含未知键 ${unknownKeys.join('、')}：只允许 table / branchFilter / timeField / drillableFields；${metricSourceSyntaxHint()}`);
      continue;
    }
    const table = cleanRefText(row.table);
    if (!isCanonicalTableReference(table)) {
      errors.push(`sourceSpec.sources[${index}].table="${table || '<空>'}" 必须是规范「库.表」（真实数据库名）；${metricSourceSyntaxHint()}`);
      continue;
    }
    const duplicateKey = table.toLowerCase();
    if (seen.has(duplicateKey)) {
      errors.push(`sourceSpec.sources 存在重复来源表 ${table}；${metricSourceSyntaxHint()}`);
      continue;
    }
    seen.add(duplicateKey);
    const ref: MetricSourceRef = { table };
    if (row.branchFilter !== undefined) {
      if (typeof row.branchFilter !== 'string' || !row.branchFilter.trim()) {
        errors.push(`sourceSpec.sources[${index}].branchFilter 必须是非空原始过滤表达式文本；${metricSourceSyntaxHint()}`);
      } else {
        ref.branchFilter = row.branchFilter.trim();
      }
    }
    if (row.timeField !== undefined) {
      if (typeof row.timeField !== 'string' || !METRIC_SOURCE_TIME_FIELD_PATTERN.test(row.timeField.trim())) {
        errors.push(`sourceSpec.sources[${index}].timeField 必须是列名标识符 [A-Za-z_][A-Za-z0-9_]*；${metricSourceSyntaxHint()}`);
      } else {
        ref.timeField = row.timeField.trim();
      }
    }
    if (row.drillableFields !== undefined) {
      if (!Array.isArray(row.drillableFields) || row.drillableFields.length === 0
        || row.drillableFields.some(field => typeof field !== 'string' || !field.trim())) {
        errors.push(`sourceSpec.sources[${index}].drillableFields 必须是非空字符串数组（每项为「db.table.column」三段式）；${metricSourceSyntaxHint()}`);
      } else {
        const fields: string[] = [];
        for (const rawField of row.drillableFields) {
          const field = String(rawField).trim();
          if (!isThreePartFieldReference(field)) {
            errors.push(`sourceSpec.sources[${index}].drillableFields 元素 "${field}" 必须是「库.表.列」三段式全限定字段；${metricSourceSyntaxHint()}`);
            continue;
          }
          if (!fields.includes(field)) fields.push(field);
        }
        if (fields.length > 0) ref.drillableFields = fields;
      }
    }
    sources.push(ref);
  }
  if (errors.length > 0) return { errors };
  if (combine !== 'SINGLE' && sources.length < 2) {
    errors.push(`sourceSpec.combine=${combine} 至少需要 2 个来源表，示例 ${combine}(db.t1, db.t2)`);
  }
  if (combine === 'SINGLE' && sources.length > 1) {
    errors.push('sourceSpec.combine=SINGLE 只允许 1 个来源表；多来源请用 UNION_ALL / UNION_DISTINCT / FULL_OUTER');
  }
  if (errors.length > 0) return { errors };
  return { spec: { combine, sources }, errors: [] };
}

export interface MetricSourceParseResult {
  spec?: MetricSourceSpec;
  errors: string[];
}

export interface MetricSourceResolution extends MetricSourceParseResult {
  sourceTableErrors: string[];
  sourceSpecErrors: string[];
  consistencyErrors: string[];
}

function sameMetricSourceRef(left: MetricSourceRef, right: MetricSourceRef): boolean {
  return left.table.toLowerCase() === right.table.toLowerCase()
    && String(left.branchFilter ?? '') === String(right.branchFilter ?? '')
    && String(left.timeField ?? '') === String(right.timeField ?? '')
    && (left.drillableFields ?? []).join('|') === (right.drillableFields ?? []).join('|');
}

function sameMetricSourceSpec(left: MetricSourceSpec, right: MetricSourceSpec): boolean {
  if (left.combine !== right.combine) return false;
  if (left.sources.length !== right.sources.length) return false;
  return left.sources.every((ref, index) => sameMetricSourceRef(ref, right.sources[index]!));
}

/** 合并解析 fields.sourceTable 与 fields.sourceSpec，并做一致性校验（含 branchFilter/timeField/drillableFields）。 */
export function resolveMetricSourceSpec(fields: Record<string, string> | undefined): MetricSourceResolution {
  const source = fields ?? {};
  const tableRaw = String(source.sourceTable ?? source.source ?? '').trim();
  const specRaw = source.sourceSpec;
  const tableResult = validateMetricSourceTable(tableRaw);
  const specResult = parseMetricSourceSpecField(specRaw);
  const consistencyErrors: string[] = [];
  if (tableResult.spec && specResult.spec && !sameMetricSourceSpec(tableResult.spec, specResult.spec)) {
    consistencyErrors.push(
      `fields.sourceTable 与 fields.sourceSpec 不一致：sourceTable=${tableRaw}，sourceSpec=${formatMetricSourceTable(specResult.spec)}`,
    );
  }
  const spec = specResult.spec ?? tableResult.spec;
  return {
    ...(spec ? { spec } : {}),
    sourceTableErrors: tableResult.errors,
    sourceSpecErrors: specResult.errors,
    consistencyErrors,
    errors: [...tableResult.errors, ...specResult.errors, ...consistencyErrors],
  };
}

/** 渲染单个来源表条目（含可选的 branchFilter / timeField / drillableFields 元数据，键序固定保证往返稳定）。 */
export function formatMetricSourceRef(ref: MetricSourceRef): string {
  const options: string[] = [];
  if (ref.timeField) options.push(`timeField=${ref.timeField}`);
  if (ref.branchFilter) options.push(`branchFilter=${ref.branchFilter}`);
  if (ref.drillableFields?.length) options.push(`drillableFields=${ref.drillableFields.join('|')}`);
  return options.length > 0 ? `${ref.table}{${options.join(';')}}` : ref.table;
}

/** 渲染 2.2「来源表」单元格：单表输出 db.table[opts]，多来源输出 COMBINE(db.t1[opts], db.t2[opts])。 */
export function formatMetricSourceTable(spec: MetricSourceSpec | undefined): string {
  if (!spec || spec.sources.length === 0) return '';
  if (spec.combine === 'SINGLE') return formatMetricSourceRef(spec.sources[0]!);
  return `${spec.combine}(${spec.sources.map(formatMetricSourceRef).join(', ')})`;
}

/** 指标是否使用多来源组合（非 SINGLE 或多于一张表）。 */
export function isMultiSourceMetricSpec(spec: MetricSourceSpec | undefined): boolean {
  return Boolean(spec && (spec.combine !== 'SINGLE' || spec.sources.length > 1));
}

/** 派生方式归一：空串返回空（默认 SINGLE_AGG），非法值返回空串由校验报错。 */
export function normalizeMetricDerivation(raw: unknown): MetricDerivation | '' {
  const text = String(raw ?? '').trim().toUpperCase();
  if (!text) return '';
  return (METRIC_DERIVATIONS as readonly string[]).includes(text) ? text as MetricDerivation : '';
}

/** 解析窗口规格：仅允许 partitionBy / orderBy / frame 三键，orderBy 支持 col 或 col ASC/DESC，frame 以 ROWS|RANGE|GROUPS 开头，至少一项非空。 */
export function parseMetricWindowSpecField(raw: unknown): { spec?: MetricWindowSpec; errors: string[] } {
  if (raw === undefined || raw === null) return { errors: [] };
  if (typeof raw === 'string' && !raw.trim()) return { errors: [] };
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return { errors: [`窗口规格不是合法 JSON 对象，示例 ${METRIC_WINDOW_SPEC_EXAMPLE}`] };
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { errors: [`窗口规格必须是 JSON 对象（仅允许 partitionBy / orderBy / frame 三键），示例 ${METRIC_WINDOW_SPEC_EXAMPLE}`] };
  }
  const record = value as Record<string, unknown>;
  const errors: string[] = [];
  const unknownKeys = Object.keys(record).filter(key => !(METRIC_WINDOW_SPEC_KEYS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    errors.push(`窗口规格包含非法键 ${unknownKeys.join('、')}：仅允许 partitionBy / orderBy / frame 三键，示例 ${METRIC_WINDOW_SPEC_EXAMPLE}`);
  }
  const parseArray = (key: 'partitionBy' | 'orderBy', pattern: RegExp): string[] | undefined => {
    const valueForKey = record[key];
    if (valueForKey === undefined) return undefined;
    if (!Array.isArray(valueForKey) || valueForKey.length === 0) {
      errors.push(`窗口规格 ${key} 必须是非空字符串数组`);
      return undefined;
    }
    const out: string[] = [];
    for (const item of valueForKey) {
      const text = typeof item === 'string' ? item.trim() : '';
      if (!text) {
        errors.push(`窗口规格 ${key} 元素必须是非空字符串`);
        continue;
      }
      if (!pattern.test(text)) {
        errors.push(key === 'orderBy'
          ? `窗口规格 orderBy 元素 "${text}" 非法（只能是 col 或 col ASC/DESC，如 order_date DESC）`
          : `窗口规格 partitionBy 元素 "${text}" 非法（只能是列名，如 customer_id）`);
        continue;
      }
      if (!out.includes(text)) out.push(text);
    }
    return out;
  };
  const partitionBy = parseArray('partitionBy', WINDOW_FIELD_PATTERN);
  const orderBy = parseArray('orderBy', WINDOW_ORDER_FIELD_PATTERN);
  let frame: string | undefined;
  if (record.frame !== undefined) {
    const text = typeof record.frame === 'string' ? record.frame.trim() : '';
    if (!text) {
      errors.push('窗口规格 frame 必须是非空字符串');
    } else if (!WINDOW_FRAME_PATTERN.test(text)) {
      errors.push(`窗口规格 frame "${text}" 非法：必须以 ROWS / RANGE / GROUPS 开头，如 ROWS BETWEEN 6 PRECEDING AND CURRENT ROW`);
    } else {
      frame = text;
    }
  }
  const hasAny = Boolean(partitionBy?.length || orderBy?.length || frame);
  if (!hasAny) {
    errors.push(`窗口规格 partitionBy / orderBy / frame 至少一项非空，示例 ${METRIC_WINDOW_SPEC_EXAMPLE}`);
  }
  if (errors.length > 0) return { errors };
  return {
    spec: {
      ...(partitionBy?.length ? { partitionBy } : {}),
      ...(orderBy?.length ? { orderBy } : {}),
      ...(frame ? { frame } : {}),
    },
    errors: [],
  };
}

export interface MetricDerivationResolution {
  derivation: MetricDerivation;
  rawInvalid?: string;
  windowSpec?: MetricWindowSpec;
  errors: string[];
}

/** 解析并校验 派生方式 + 窗口规格 的字段组合。 */
export function resolveMetricDerivation(fields: Record<string, string> | undefined): MetricDerivationResolution {
  const source = fields ?? {};
  const rawDerivation = String(source.derivation ?? '').trim();
  const normalized = normalizeMetricDerivation(rawDerivation);
  const rawWindow = String(source.windowSpec ?? '').trim();
  const windowResult = parseMetricWindowSpecField(source.windowSpec);
  const errors: string[] = [];
  let derivation: MetricDerivation = normalized || (rawWindow ? 'WINDOW' : 'SINGLE_AGG');
  if (rawDerivation && !normalized) {
    errors.push(`派生方式 "${rawDerivation}" 非法（只允许 SINGLE_AGG / WINDOW，留空默认 SINGLE_AGG）`);
    derivation = 'SINGLE_AGG';
  }
  if (windowResult.errors.length > 0) errors.push(...windowResult.errors);
  if (rawWindow && derivation !== 'WINDOW') {
    errors.push('填写了窗口规格但派生方式不是 WINDOW：请将派生方式设为 WINDOW，或清空窗口规格');
  }
  if (normalized === 'WINDOW' && !rawWindow) {
    errors.push(`派生方式=WINDOW 时必须填写窗口规格 JSON（仅允许 partitionBy / orderBy / frame 三键，示例 ${METRIC_WINDOW_SPEC_EXAMPLE}）`);
  }
  return {
    derivation,
    ...(rawDerivation && !normalized ? { rawInvalid: rawDerivation } : {}),
    ...(windowResult.spec ? { windowSpec: windowResult.spec } : {}),
    errors,
  };
}

/** 渲染窗口规格 JSON（规范键序 partitionBy → orderBy → frame，紧凑格式）。 */
export function formatMetricWindowSpec(spec: MetricWindowSpec | undefined): string {
  if (!spec) return '';
  const out: Record<string, unknown> = {};
  if (spec.partitionBy?.length) out.partitionBy = spec.partitionBy;
  if (spec.orderBy?.length) out.orderBy = spec.orderBy;
  if (spec.frame) out.frame = spec.frame;
  return Object.keys(out).length > 0 ? JSON.stringify(out) : '';
}

/** 窗口规格列引用（去 ASC/DESC 与表前缀），供 preflight 做来源字段关联校验。 */
export function metricWindowSpecColumns(spec: MetricWindowSpec | undefined): string[] {
  if (!spec) return [];
  const out: string[] = [];
  const push = (raw: string) => {
    const column = raw.trim()
      .replace(/\s+(?:ASC|DESC)$/i, '')
      .replace(/^.*\./, '')
      .replace(/^`|`$/g, '')
      .toLowerCase();
    if (column && !out.includes(column)) out.push(column);
  };
  for (const item of spec.partitionBy ?? []) push(item);
  for (const item of spec.orderBy ?? []) push(item);
  return out;
}

/** 指标是否使用窗口派生（derivation=WINDOW 或填写了窗口规格）。 */
export function metricIndicatorUsesWindowDerivation(fields: Record<string, string> | undefined): boolean {
  const source = fields ?? {};
  return normalizeMetricDerivation(source.derivation) === 'WINDOW' || Boolean(String(source.windowSpec ?? '').trim());
}

/** 指标是否需要 2.2 的 18 列扩展投影（多来源 sourceSpec 或窗口派生）。 */
export function metricIndicatorUsesExtendedColumns(item: DesignDocItem): boolean {
  const fields = item.fields ?? {};
  const resolution = resolveMetricSourceSpec(fields);
  if (isMultiSourceMetricSpec(resolution.spec)) return true;
  if (!resolution.spec && Boolean(String(fields.sourceSpec ?? '').trim())) return true;
  const rawTable = String(fields.sourceTable ?? fields.source ?? '').trim();
  if (/^(?:UNION_ALL|UNION_DISTINCT|FULL_OUTER)\s*\(/i.test(rawTable)) return true;
  return metricIndicatorUsesWindowDerivation(fields);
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
    issues.push({ code, ...issueBackendCodeFields(code), severity, message });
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

function issueBackendCodeFields(code: string): { backendCode?: string } {
  const backendCode = backendCodeForLocalIssue(code);
  return backendCode ? { backendCode } : {};
}

function codePointLength(value: string): number {
  return [...value].length;
}

const JOIN_PATH_SEGMENT_PATTERN = /^[A-Za-z_][\w$.]*\s+[A-Za-z_]\w*\s+ON\s+.+$/i;

const METRIC_LEGACY_FIELDS = [
  'indicatorKind', 'usesCleaning', 'dependsOnCleaning', 'requiredFilters', 'timeBasis', 'timeSemantics',
  'logicalExpression', 'filterPredicate', 'joinPath', 'timeBinding', 'querySemantics',
];

/** 由表引用推断层：优先 tableMappings.layer，其次真实库名后缀（_ods/_dwd/...）或表名前缀。 */
function resolveTableLayer(
  rawRef: string,
  layerIndex: Map<string, string>,
): string {
  const parsed = parseTableReference(rawRef, layerIndex);
  if (!parsed) return '';
  const mapped = layerIndex.get(parsed.table);
  if (mapped) return mapped;
  if (parsed.layer) return parsed.layer;
  const dbSuffix = /_(ods|dwd|dws|ads|dim|dqc|tmp)$/.exec(parsed.database ?? '')?.[1];
  if (dbSuffix) return dbSuffix;
  const suffix = /_(ods|dwd|dws|ads|dim|dqc|tmp)$/.exec(parsed.table)?.[1];
  return suffix ?? '';
}

/** 2.2 指标定义（新规范单表 16 列）契约校验：业务定义/来源表/目标表/可下钻维度等。 */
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
    issues.push({ code, ...issueBackendCodeFields(code), itemType: 'indicators', itemRef, severity, message });
  };
  const layerIndex = buildTableLayerIndex(model);
  const tableMappings = model.design?.tableMappings ?? [];
  const mappingByBareTable = new Map(tableMappings.map(mapping => [normalizeDesignTableName(mapping.table), mapping]));

  for (const indicator of model.indicators) {
    const code = indicator.code;
    const fields = indicator.fields ?? {};
    const text = (key: string): string => String(fields[key] ?? '').trim();

    if (!METRIC_CODE_PATTERN.test(code)) {
      add('error', 'metric-code-invalid', code,
        `指标编码 ${code} 非法：必须匹配 ^[a-z][a-z0-9_]*$`);
    }

    const mergedDefinition = mergeMetricDefinition(fields);
    if (!mergedDefinition) {
      add('error', 'metric-definition-missing', code,
        `指标 ${code} 缺少业务定义（必填：业务语言定义并合并口径要点，禁止写 SQL/字段级技术表达式）`);
    }

    const unit = text('unit');
    if (!unit) {
      add('error', 'metric-unit-missing', code,
        `指标 ${code} 缺少单位（必填，取自 metricUnits 词表：${METRIC_UNIT_VALUES.join(' / ')}）`);
    } else if (!(METRIC_UNIT_VALUES as readonly string[]).includes(unit)) {
      add('error', 'metric-unit-invalid', code,
        `指标 ${code} 的单位 ${unit} 非法（只允许 ${METRIC_UNIT_VALUES.join(' / ')}）`);
    }

    const metricGrain = text('metricGrain');
    if (!metricGrain) {
      add('error', 'metric-grain-missing', code,
        `指标 ${code} 缺少业务统计粒度 fields.metricGrain（必填，只允许 ${METRIC_GRAIN_VALUES.join(' / ')}）`);
    } else if (!(METRIC_GRAIN_VALUES as readonly string[]).includes(metricGrain)) {
      add('error', 'metric-grain-invalid', code,
        `指标 ${code} 的 fields.metricGrain=${metricGrain} 非法（只允许 ${METRIC_GRAIN_VALUES.join(' / ')}）`);
    }

    for (const legacyKey of METRIC_LEGACY_FIELDS) {
      if (text(legacyKey)) {
        add('error', 'legacy-metric-field', code,
          `指标 ${code} 的 fields.${legacyKey} 已移出 2.2：技术表达式/时间语义/过滤与关联由 ETL SQL 的 @metric / @metric-time 锚点承载`);
      }
    }
    for (const legacyAnchor of [text('validationSql')]) {
      if (/@metric\b/i.test(legacyAnchor)) {
        add('error', 'legacy-metric-anchor', code,
          `指标 ${code} 不得在 2.2 模型字段写 @metric 锚点：指标定义由 ETL SQL 的 @metric 锚点承载`);
        break;
      }
    }

    const sourceTable = text('sourceTable');
    const sourceSpecRaw = text('sourceSpec');
    const sourceResolution = resolveMetricSourceSpec(fields);
    if (!sourceTable && !sourceSpecRaw) {
      add('error', 'metric-source-table-missing', code,
        `指标 ${code} 缺少来源表 fields.sourceTable（必填，格式 库.表[opts]；多来源写 ${METRIC_SOURCE_TABLE_EXAMPLE}，带元数据示例 ${METRIC_SOURCE_TABLE_METADATA_EXAMPLE}，或填 fields.sourceSpec）`);
    }
    for (const message of sourceResolution.sourceTableErrors) {
      add('error', 'metric-source-table-invalid', code, `指标 ${code} 的 ${message}`);
    }
    for (const message of sourceResolution.sourceSpecErrors) {
      add('error', 'metric-source-spec-invalid', code, `指标 ${code} 的 ${message}`);
    }
    for (const message of sourceResolution.consistencyErrors) {
      add('error', 'metric-source-table-invalid', code, `指标 ${code} 的 ${message}`);
    }
    const sourceTables = sourceResolution.spec?.sources.map(ref => ref.table)
      ?? (sourceTable ? [sourceTable] : []);

    // 派生方式与窗口规格：SINGLE_AGG（留空默认）或 WINDOW + 三键窗口规格 JSON。
    const derivationResolution = resolveMetricDerivation(fields);
    for (const message of derivationResolution.errors) {
      const errorCode = message.startsWith('派生方式 "') ? 'metric-derivation-invalid' : 'metric-window-spec-invalid';
      add('error', errorCode, code, `指标 ${code} 的 ${message}`);
    }

    // 目标表条件必填：来源表为 ods/dwd 时必填且至少一个目标表属于 dws/ads；来源表为 dws/ads/dim 时可选但填写须为 dws/ads。
    const sourceLayers = sourceTables
      .map(table => resolveTableLayer(table, layerIndex))
      .filter(Boolean);
    const sourceLayerLabel = sourceLayers.join('/') || '未知';
    const targets = parseDesignCellList(fields.targetTable ?? fields.targetTables);
    const sourceNeedsTarget = sourceLayers.some(layer => layer === 'ods' || layer === 'dwd');
    if (sourceNeedsTarget && targets.length === 0) {
      add('error', 'METRIC_TARGET_TABLE_REQUIRED', code,
        `指标 ${code} 的来源表 ${sourceTable || formatMetricSourceTable(sourceResolution.spec)} 属于 ${sourceLayerLabel} 层：目标表必填且至少一个目标表属于 dws/ads 层`);
    }
    const targetLayers: string[] = [];
    for (const target of targets) {
      if (!isCanonicalTableReference(target)) {
        add('error', 'METRIC_TARGET_LAYER_INVALID', code,
          `指标 ${code} 的目标表 "${target}" 不是规范「库.表」`);
        continue;
      }
      const layer = resolveTableLayer(target, layerIndex);
      targetLayers.push(layer);
      if (layer !== 'dws' && layer !== 'ads') {
        add('error', 'METRIC_TARGET_LAYER_INVALID', code,
          `指标 ${code} 的目标表 ${target} 属于 ${layer || '未知'} 层：目标表必须属于 dws/ads 层`);
      }
      const mapping = mappingByBareTable.get(normalizeDesignTableName(target));
      if (!mapping) {
        add('error', 'METRIC_TARGET_NOT_MAPPED', code,
          `指标 ${code} 的目标表 ${target} 未在 tableMappings 中声明`);
      } else if (!(mapping.materializes ?? []).includes(code)) {
        add('error', 'METRIC_TARGET_NOT_MAPPED', code,
          `指标 ${code} 的目标表 ${target} 未在 materializes 中声明物化该指标`);
      }
    }
    if (sourceNeedsTarget && targets.length > 0 && !targetLayers.some(layer => layer === 'dws' || layer === 'ads')) {
      add('error', 'METRIC_TARGET_TABLE_REQUIRED', code,
        `指标 ${code} 的来源表 ${sourceTable || formatMetricSourceTable(sourceResolution.spec)} 属于 ${sourceLayerLabel} 层：至少一个目标表必须属于 dws/ads 层`);
    }

    // 可下钻维度：2.2 列或 @metric-drillable 至少一处非空；文档模型内对应 indicator.fields.sliceableBy / metricDrills。
    const drill = (model.design?.metricDrills ?? []).find(entry => String(entry.metricCode ?? '').trim() === code);
    const drillRefs = [...(drill?.sliceableBy ?? []), ...parseDesignCellList(fields.sliceableBy)]
      .map(ref => String(ref ?? '').trim()).filter(Boolean);
    if (drillRefs.length === 0) {
      add('error', 'metric-drill-missing', code,
        `指标 ${code} 缺少可下钻维度：2.2 可下钻维度列或 ETL SQL @metric-drillable 至少一处非空（库.表.列）`);
    }
    for (const ref of drillRefs) {
      if (!isDesignFieldReference(ref)) {
        add('error', 'invalid-source-field-ref', code,
          `指标 ${code} 的可下钻维度 "${ref}" 必须是「库.表.列」三段式（禁止 field:/dimension: 别名或业务词）`);
      }
    }

    const additivity = text('additivity');
    if (!additivity) {
      add('error', 'metric-additivity-missing', code,
        `指标 ${code} 缺少可加性（必填：additive / semi_additive / non_additive）`);
    } else if (!METRIC_ADDITIVITIES.has(additivity)) {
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
        `表映射 ${mapping.code} 不得再写 @metric 物化表达式：指标定义由 ETL SQL 的 @metric + @metric-use 锚点承接`);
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
  const activeIndicators = model.indicators;
  const nameOwners = new Map<string, string>();
  for (const indicator of activeIndicators) {
    const normalized = normalizeAliasTerm(designDocItemDisplayName(indicator));
    if (normalized && !nameOwners.has(normalized)) nameOwners.set(normalized, indicator.code);
  }
  const aliasOwners = new Map<string, string>();
  for (const indicator of activeIndicators) {
    const code = indicator.code;
    const add = (issueCode: string, message: string, severity: 'error' | 'warning' = 'error') => {
      issues.push({ code: issueCode, ...issueBackendCodeFields(issueCode), itemType: 'indicators', itemRef: code, severity, message });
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
      issues.push({ code, ...issueBackendCodeFields(code), itemType: 'fieldAliases', itemRef: ref, severity, message });
    };
    const canonicalField = toCanonicalSourceFieldId(rawField);
    if (!isDesignFieldReference(rawField)) {
      add('field-alias-ref-invalid', `字段别名的 field "${rawField || '<空>'}" 必须是「库.表.列」三段式（如 olist_dim.dim_olist_product.product_category_en）`);
    } else if (seenFields.has((canonicalField || rawField).toLowerCase())) {
      add('field-alias-invalid', `字段别名存在重复字段条目：${rawField}`);
    } else {
      seenFields.add((canonicalField || rawField).toLowerCase());
    }
    const parsedField = parseSourceFieldId(canonicalField || rawField);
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
    issues.push({ code, ...issueBackendCodeFields(code), itemType: 'valueDomains', itemRef, severity: 'error', message });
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
      add('invalid-value-domain-name', ref, `值域编码 "${rawName}" 非法（必须匹配 ^[a-z][a-z0-9_]*$，长度 ≤ ${VALUE_DOMAIN_LIMITS.maxCodeLength}，如 order_status）`);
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
    const sourceRaw = String(valueDomain.source ?? '').trim();
    const sourceValid = (VALUE_DOMAIN_SOURCES as readonly string[]).includes(sourceRaw);
    if (!sourceRaw) {
      add('value-domain-source-missing', ref, `值域 ${rawName} 缺少值域来源（必填：内嵌枚举 或 引用表）`);
    } else if (!sourceValid) {
      add('invalid-value-domain-source', ref, `值域 ${rawName} 的值域来源 "${sourceRaw}" 非法（只允许 内嵌枚举 / 引用表）`);
    }
    const sourceIsReference = sourceRaw === '引用表';
    const sourceIsInline = sourceRaw === '内嵌枚举';
    const referenceTableRaw = String(valueDomain.sourceTable ?? '').trim();
    const parsedReferenceTable = sourceIsReference ? parseValueDomainReferenceTable(referenceTableRaw) : null;
    if (sourceIsReference) {
      if (!referenceTableRaw) {
        add('invalid-value-domain-reference-table', ref, `值域 ${rawName} 的值域来源=引用表 时必须填写引用表：库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])`);
      } else if (!parsedReferenceTable) {
        add('invalid-value-domain-reference-table', ref, `值域 ${rawName} 的引用表 "${referenceTableRaw}" 格式非法（需 库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])，code_col/label_col 必填）`);
      }
    } else if (referenceTableRaw) {
      add('invalid-value-domain-reference-table', ref, `值域 ${rawName} 仅在值域来源=引用表 时填写引用表，内嵌枚举应留空引用表`);
    }
    const values = Array.isArray(valueDomain.values) ? valueDomain.values : [];
    if (sourceIsReference) {
      if (values.length > 0) {
        add('value-domain-reference-values-not-empty', ref, `值域 ${rawName} 为引用表模式，枚举值列必须留空（不展开枚举值）`);
      }
    } else if (sourceIsInline) {
      if (values.length === 0) {
        add('empty-value-domain-values', ref, `值域 ${rawName} 为内嵌枚举，values 必须是非空数组`);
      } else if (values.length > VALUE_DOMAIN_INLINE_LIMIT) {
        add('VALUE_DOMAIN_INLINE_TOO_MANY', ref, `值域 ${rawName} 的内嵌枚举条目数 ${values.length} 超过阈值 ${VALUE_DOMAIN_INLINE_LIMIT}，请改用引用表`);
      }
    } else if (values.length > VALUE_DOMAIN_INLINE_LIMIT) {
      add('VALUE_DOMAIN_INLINE_TOO_MANY', ref, `值域 ${rawName} 的内嵌枚举条目数 ${values.length} 超过阈值 ${VALUE_DOMAIN_INLINE_LIMIT}，请改用引用表`);
    }
    const exactCodes = new Set<string>();
    const numericKeys = new Set<string>();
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
      if (value.ordinal !== undefined && value.ordinal !== null && !Number.isInteger(value.ordinal)) {
        add('invalid-value-domain-value-ordinal', ref, `值域 ${rawName} 的 values[].ordinal 必须是整数：${code}`);
      }
    }
    const usedBySeen = new Set<string>();
    const usedByList = (valueDomain.usedBy ?? []).map(fieldRef => String(fieldRef ?? '').trim()).filter(Boolean);
    if (usedByList.length === 0) {
      add('value-domain-unused', ref, `值域 ${rawName} 没有任何引用字段（usedBy 为空）：共享值域必须被真实已发布字段引用后才能登记，不得凭空创建码表`);
    }
    const hierarchyChildren = new Set(
      (model.design?.fieldHierarchies ?? [])
        .map(hierarchy => toCanonicalSourceFieldId(hierarchy.child) || String(hierarchy.child ?? '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (parsedReferenceTable && parsedReferenceTable.levelColumn && !parsedReferenceTable.parentColumn) {
      add('value-domain-parent-column-missing', ref, `值域 ${rawName} 的引用表声明了 level_col 时必须同时声明 parent_col`);
    }
    for (const fieldRef of valueDomain.usedBy ?? []) {
      const field = String(fieldRef ?? '').trim();
      const canonical = toCanonicalSourceFieldId(field);
      if (!isDesignFieldReference(field)) {
        add('invalid-source-field-ref', ref, `值域 ${rawName} 的引用字段 "${fieldRef}" 必须是「库.表.列」三段式（如 olist_dwd.dwd_olist_order_fact_d.order_status）`);
      } else if (usedBySeen.has((canonical || field).toLowerCase())) {
        add('duplicate-source-field-ref', ref, `值域 ${rawName} 的引用字段重复：${field}`);
      }
      usedBySeen.add((canonical || field).toLowerCase());
      if (!canonical) continue;
      const isLowerLevel = hierarchyChildren.has(canonical);
      if (isLowerLevel) {
        if (sourceIsInline) {
          add('VALUE_DOMAIN_LOWER_LEVEL_MUST_REFERENCE_TABLE', ref, `值域 ${rawName} 的引用字段 ${field} 是非首层字段（在 2.6 字段层级中存在父字段），必须使用引用表而非内嵌枚举`);
        } else if (sourceIsReference && parsedReferenceTable && !parsedReferenceTable.parentColumn) {
          add('value-domain-parent-column-missing', ref, `值域 ${rawName} 的引用表有层级，必须声明 parent_col`);
        }
      }
    }
  }
  return issues;
}

/** 可下钻维度字段引用：统一「库.表.列」三段式（兼容模型内部 canonical SourceField ID）。 */
export function isSliceableFieldReference(value: unknown): boolean {
  return isDesignFieldReference(value);
}

/** 指标下钻维度约束规范校验（sliceableBy 无序下钻白名单；支持 metricDrills 与 indicator.fields.sliceableBy）。 */
export function metricDrillSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const add = (code: string, itemRef: string, message: string, itemType = 'metricDrills') => {
    issues.push({ code, ...issueBackendCodeFields(code), itemType, itemRef, severity: 'error', message });
  };
  const activeIndicators = model.indicators;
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
    issues.push({ code, ...issueBackendCodeFields(code), itemType: 'fieldHierarchies', itemRef, severity: 'error', message });
  };
  const childParent = new Map<string, string>();
  for (const [index, hierarchy] of (model.design?.fieldHierarchies ?? []).entries()) {
    const child = String(hierarchy.child ?? '').trim();
    const parent = String(hierarchy.parent ?? '').trim();
    const ref = child || `#${index + 1}`;
    if (!isDesignFieldReference(child)) {
      add('invalid-source-field-ref', ref, `字段层级子字段 "${hierarchy.child}" 必须是「库.表.列」三段式（如 olist_dim.dim_region.district_code）`);
    }
    if (!isDesignFieldReference(parent)) {
      add('invalid-source-field-ref', ref, `字段层级父字段 "${hierarchy.parent}" 必须是「库.表.列」三段式（如 olist_dim.dim_region.city_code）`);
    }
    if (!child || !parent) continue;
    const childKey = toCanonicalSourceFieldId(child) || child;
    const parentKey = toCanonicalSourceFieldId(parent) || parent;
    if (childKey === parentKey) {
      add('field-hierarchy-self', ref, `字段层级禁止自环：${child}`);
      continue;
    }
    const existing = childParent.get(childKey);
    if (existing !== undefined) {
      if (existing !== parentKey) {
        add('field-hierarchy-multiple-parent', ref, `子字段 ${child} 声明了多个父字段：${existing} / ${parent}`);
      } else {
        add('duplicate-field-hierarchy', ref, `字段层级重复：${child} → ${parent}`);
      }
      continue;
    }
    childParent.set(childKey, parentKey);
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
  /** 对应的后端诊断码；本地 issue code 有映射时填充（见 diagnostic-codes.ts）。 */
  backendCode?: string;
  itemType: string;
  itemRef: string;
  severity: 'error' | 'warning';
  message: string;
}

const QUALITY_ACCEPTANCE_PATTERN = /^(abnormal_cnt|abnormal_rate|pass_rate)\s*(<=|>=|=|<|>)\s*-?\d+(?:\.\d+)?%?$/;

/** 2.4 验收标准：以 2.4 规则条目字段为唯一权威（不再读 2.8 映射的 acceptance/threshold 兜底）。 */
export function resolveQualityAcceptance(item: DesignDocItem, _mapping?: WarehouseDesignQualityMapping): string {
  const fields = item.fields ?? {};
  const text = (value: unknown): string => String(value ?? '').trim();
  return text(fields.acceptance)
    || text(fields.acceptanceCriteria)
    || text(fields.criteria)
    || text(fields.threshold);
}

/** 2.3 / 2.4 新规范列校验：编码格式、业务含义、验收标准、metricRef 条件必填与 2.2 引用。 */
export function designRuleColumnSpecIssues(model: DesignDocModel): WarehouseDesignSpecIssue[] {
  const issues: WarehouseDesignSpecIssue[] = [];
  const push = (code: string, itemType: string, itemRef: string, message: string) => {
    issues.push({ code, ...issueBackendCodeFields(code), itemType, itemRef, severity: 'error', message });
  };
  const activeIndicators = model.indicators;
  const indicatorCodes = new Set(activeIndicators.map(item => item.code));
  const qualityMappingByRule = new Map(
    (model.design?.qualityMappings ?? []).map(mapping => [String(mapping.ruleCode ?? '').trim(), mapping]),
  );
  for (const rule of model.cleaningRules) {
    if (!METRIC_CODE_PATTERN.test(rule.code)) {
      push('cleaning-code-invalid', 'cleaningRules', rule.code, `清洗规则编码 ${rule.code} 非法：必须匹配 ^[a-z][a-z0-9_]*$`);
    }
    const meaning = String(rule.fields?.meaning ?? rule.fields?.businessMeaning ?? rule.fields?.description ?? '').trim();
    if (!meaning) {
      push('cleaning-meaning-missing', 'cleaningRules', rule.code, `清洗规则 ${rule.code} 缺少业务含义（2.3 业务含义必填）`);
    }
    const name = String(rule.name ?? rule.fields?.name ?? '').trim();
    if (!name) {
      push('cleaning-name-missing', 'cleaningRules', rule.code, `清洗规则 ${rule.code} 缺少规则名称（2.3 规则名称必填）`);
    }
  }
  for (const rule of model.qualityRules) {
    const mapping = qualityMappingByRule.get(String(rule.code ?? '').trim());
    const fields = rule.fields ?? {};
    if (!METRIC_CODE_PATTERN.test(rule.code)) {
      push('quality-code-invalid', 'qualityRules', rule.code, `质检规则编码 ${rule.code} 非法：必须匹配 ^[a-z][a-z0-9_]*$`);
    }
    const name = String(rule.name ?? fields.name ?? '').trim();
    if (!name) {
      push('quality-name-missing', 'qualityRules', rule.code, `质检规则 ${rule.code} 缺少规则名称（2.4 规则名称必填）`);
    }
    const meaning = String(fields.meaning ?? fields.businessMeaning ?? fields.description ?? '').trim();
    if (!meaning) {
      push('quality-meaning-missing', 'qualityRules', rule.code, `质检规则 ${rule.code} 缺少业务含义（2.4 业务含义必填）`);
    }
    const acceptance = resolveQualityAcceptance(rule, mapping);
    if (!acceptance) {
      push('quality-acceptance-missing', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 缺少验收标准（必填，格式：(abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]，如 abnormal_cnt <= 0）`);
    } else if (!QUALITY_ACCEPTANCE_PATTERN.test(acceptance)) {
      push('quality-acceptance-invalid', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的验收标准 "${acceptance}" 格式非法（需 (abnormal_cnt|abnormal_rate|pass_rate) (<=|>=|=|<|>) <数值>[%]）`);
    }
    const resolved = resolveQualityDesignFields(rule, mapping);
    const ruleType = normalizeQualityRuleType(resolved.ruleTypeRaw) || resolved.ruleTypeRaw;
    const metricRef = String(fields.metricRef ?? mapping?.metricRef ?? '').trim();
    if (ruleType === 'METRIC_CONSISTENCY') {
      if (!metricRef) {
        push('quality-metric-ref-missing', 'qualityRules', rule.code,
          `质检规则 ${rule.code} 为 METRIC_CONSISTENCY：metricRef 必填（值为 2.2 指标编码）`);
      }
    } else if (ruleType === 'UPSTREAM_DOWNSTREAM_RECON') {
      // 可选
    } else if (metricRef) {
      push('quality-metric-ref-not-allowed', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 类型为 ${ruleType || '<空>'}：仅 METRIC_CONSISTENCY（必填）/ UPSTREAM_DOWNSTREAM_RECON（可选）允许填写 metricRef`);
    }
    if (metricRef) {
      if (!METRIC_CODE_PATTERN.test(metricRef)) {
        push('quality-metric-ref-invalid', 'qualityRules', rule.code,
          `质检规则 ${rule.code} 的 metricRef="${metricRef}" 非法（必须是 2.2 指标编码，匹配 ^[a-z][a-z0-9_]*$）`);
      } else if (!indicatorCodes.has(metricRef)) {
        push('quality-metric-ref-unknown', 'qualityRules', rule.code,
          `质检规则 ${rule.code} 的 metricRef=${metricRef} 不在 2.2 指标定义中`);
      }
    }
  }
  return issues;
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
    issues.push({ code, ...issueBackendCodeFields(code), severity, itemType, itemRef, message });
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
  issues.push(...designRuleColumnSpecIssues(model));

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
    const layerLower = String(mapping.layer ?? '').trim().toLowerCase();
    const declaredSources = (mapping.sources ?? []).map(source => String(source ?? '').trim()).filter(Boolean);
    if ((layerLower === 'dws' || layerLower === 'ads') && declaredSources.length === 0) {
      push(
        'error', 'mapping-sources-missing', 'tableMappings', mapping.code,
        `表映射 ${mapping.code}（${layerLower}.${rawTable}）缺少上游来源 sources：${layerLower} 层表必须声明至少一个来源表（「库.表」列表）`,
      );
    }
  }

  const activeCleaning = new Map(model.cleaningRules.map(item => [item.code, item]));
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
        `清洗映射 ${ruleCode} 的 ruleCode 不在设计文档模型的清洗规则中`,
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
    // 2.8.1 清洗实现元数据：动作/目标/版本/参数是 ETL SQL -- @cleaning 锚点的权威来源。
    const ruleFields = rule?.fields ?? {};
    const actionRaw = String(mapping.action ?? ruleFields.action ?? ruleFields.phase ?? '').trim();
    const action = normalizeCleaningAction(actionRaw) || actionRaw;
    if (!action) {
      push('error', 'cleaning-action-missing', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 缺少 2.8.1 动作 action（必填：normalize-type / map-code / filter-rows / dedupe 等封闭词表）`);
    } else if (!CLEANING_CLOSED_ACTIONS.has(action)) {
      push('error', 'invalid-cleaning-action', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的动作 "${actionRaw}" 不在封闭词表（${CLEANING_ACTION_VALUES.join(' / ')}）`);
    }
    const isRowAction = CLEANING_ROW_ACTIONS.has(action);
    const declaredTarget = String(mapping.target ?? '').trim();
    const fallbackTarget = isRowAction ? 'row' : (normalizeColumnNames(ruleFields.targetFields ?? ruleFields.targetField)[0] ?? '');
    const target = declaredTarget || fallbackTarget;
    if (!target) {
      push('error', 'cleaning-target-missing', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 缺少 2.8.1 目标 target（整行动作写 row，字段级动作写输出列别名）`);
    } else if (isRowAction && target !== 'row') {
      push('error', 'cleaning-target-invalid', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的动作 ${action} 为整行处理：target 必须为 row（当前 ${target}）`);
    } else if (!isRowAction && !DESIGN_IDENTIFIER_PATTERN.test(target)) {
      push('error', 'cleaning-target-invalid', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的目标 "${target}" 非法：字段级动作必须写输出列别名（标识符 [A-Za-z_][A-Za-z0-9_]*）或 row`);
    }
    const versionRaw = String(mapping.version ?? '').trim();
    if (versionRaw && !CLEANING_VERSION_PATTERN.test(versionRaw)) {
      push('error', 'cleaning-version-invalid', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的版本 "${versionRaw}" 非法（只允许 vN 或 vN.M，如 v1 / v2.1）`);
    }
    const cleaningParamsIssue = validateJsonObjectCell(mapping.params);
    if (cleaningParamsIssue) {
      push('error', 'cleaning-params-invalid', 'cleaningMappings', ruleCode,
        `清洗规则 ${ruleCode} 的 2.8.1 参数非法：${cleaningParamsIssue}`);
    }
  }

  const activeQuality = new Map(model.qualityRules.map(item => [item.code, item]));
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
    const qualityParamsIssue = validateJsonObjectCell(mapping.params);
    if (qualityParamsIssue) {
      push('error', 'quality-params-invalid', 'qualityMappings', ruleCode,
        `质检规则 ${ruleCode} 的 2.8.2 参数非法：${qualityParamsIssue}`);
    }
    const rule = activeQuality.get(ruleCode);
    if (!rule) {
      push(
        'error', 'unknown-quality-rule', 'qualityMappings', ruleCode,
        `质检映射 ${ruleCode} 的 ruleCode 不在设计文档模型的质检规则中`,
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
      const rawInputs = rule.fields?.[sourceKey];
      let structuredInputs: Record<string, unknown> | undefined;
      if (rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)) {
        structuredInputs = rawInputs as Record<string, unknown>;
      } else if (typeof rawInputs === 'string' && rawInputs.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rawInputs) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            structuredInputs = parsed as Record<string, unknown>;
          }
        } catch {
          // 非 JSON 文本忽略，与旧 parseRuleObject 行为一致。
        }
      }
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
  // 质检规则词表校验覆盖所有活跃规则（ruleType 由 2.8.2 质检物理映射承载，缺失映射时按规则字段兜底）。
  const qualityMappingByRule = new Map(
    (design.qualityMappings ?? []).map(mapping => [String(mapping.ruleCode ?? '').trim(), mapping]),
  );
  for (const rule of activeQuality.values()) {
    const resolved = resolveQualityDesignFields(rule, qualityMappingByRule.get(rule.code));
    if (!normalizeQualityRuleType(resolved.ruleTypeRaw)) {
      push(
        'error', 'invalid-quality-rule-type', 'qualityRules', rule.code,
        `质检规则 ${rule.code} 的规则类型 "${resolved.ruleTypeRaw || '<空>'}" 不在封闭词表：NOT_NULL / PRIMARY_KEY_UNIQUE / VALUE_RANGE / ROW_COUNT_FLUCTUATION / ROW_COUNT_MOM / UPSTREAM_DOWNSTREAM_RECON / METRIC_CONSISTENCY / VALUE_DOMAIN_CONFORM / UNIQUE_KEY / FOREIGN_KEY / REGEX_FORMAT`,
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
        `清洗规则 ${rule.code} 的动作 "${actionRaw}" 不在封闭词表（${CLEANING_ACTION_VALUES.join(' / ')}）`,
      );
    }
  }

  // 2.8.3 指标时间绑定：每个 2.2 指标必须有且仅有一条合法绑定，供 code-agent 写 @metric-time。
  const indicatorCodes = new Set(model.indicators.map(item => String(item.code ?? '').trim()));
  const boundMetrics = new Set<string>();
  for (const binding of design.metricTimeBindings ?? []) {
    const metricCode = String(binding.metricCode ?? '').trim();
    if (!metricCode) {
      push('error', 'metric-time-binding-metric-missing', 'metricTimeBindings', '', '2.8.3 指标时间绑定缺少指标编码 metricCode');
      continue;
    }
    if (boundMetrics.has(metricCode)) {
      push('error', 'duplicate-metric-time-binding', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 存在多条 2.8.3 时间绑定（一个指标只允许一行）`);
    }
    boundMetrics.add(metricCode);
    if (!indicatorCodes.has(metricCode)) {
      push('error', 'metric-time-binding-unknown-metric', 'metricTimeBindings', metricCode,
        `2.8.3 指标时间绑定的指标编码 ${metricCode} 不在 2.2 指标定义中`);
    }
    const field = String(binding.field ?? '').trim();
    if (!DESIGN_IDENTIFIER_PATTERN.test(field)) {
      push('error', 'metric-time-field-invalid', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 的时间字段 "${field || '<空>'}" 非法：必须是列名标识符 [A-Za-z_][A-Za-z0-9_]*`);
    }
    const grain = String(binding.grain ?? '').trim();
    if (!(METRIC_TIME_GRAINS as readonly string[]).includes(grain)) {
      push('error', 'metric-time-grain-invalid', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 的时间粒度 "${grain || '<空>'}" 非法（只允许 ${METRIC_TIME_GRAINS.join(' / ')}）`);
    }
    const role = String(binding.role ?? '').trim();
    if (!(EVENT_TIME_ROLES as readonly string[]).includes(role)) {
      push('error', 'metric-time-role-invalid', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 的时间角色 "${role || '<空>'}" 非法（只允许 ${EVENT_TIME_ROLES.join(' / ')}）`);
    }
    const timezone = String(binding.timezone ?? '').trim();
    if (!DESIGN_TIMEZONE_PATTERN.test(timezone)) {
      push('error', 'metric-time-timezone-invalid', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 的时区 "${timezone || '<空>'}" 非法：必须写 IANA 时区（如 America/Sao_Paulo 或 UTC）`);
    }
    const alignment = String(binding.alignment ?? '').trim();
    if (!(TIME_BINDING_ALIGNMENTS as readonly string[]).includes(alignment)) {
      push('error', 'metric-time-alignment-invalid', 'metricTimeBindings', metricCode,
        `指标 ${metricCode} 的对齐方式 "${alignment || '<空>'}" 非法（只允许 ${TIME_BINDING_ALIGNMENTS.join(' / ')}）`);
    }
  }
  for (const item of model.indicators) {
    const code = String(item.code ?? '').trim();
    if (!code || boundMetrics.has(code)) continue;
    push('error', 'metric-time-binding-missing', 'metricTimeBindings', code,
      `指标 ${code} 缺少 2.8.3 指标时间绑定（每个指标必须声明 field/grain/role/timezone/alignment/requiredFilter）`);
  }

  // 2.1 表间关联：左右表规范引用、关联键列名、键数量与基数封闭词表。
  const relationCodes = new Set<string>();
  for (const relation of design.tableRelations ?? []) {
    const code = String(relation.code ?? '').trim();
    if (!code) {
      push('error', 'relation-code-missing', 'tableRelations', '', '2.1 表间关联缺少关联编码 code');
      continue;
    }
    const codeKey = code.toUpperCase();
    if (relationCodes.has(codeKey)) {
      push('error', 'duplicate-table-relation', 'tableRelations', code, `表间关联编码重复：${code}`);
      continue;
    }
    relationCodes.add(codeKey);
    const leftFields = (relation.leftFields ?? []).map(field => String(field ?? '').trim()).filter(Boolean);
    const rightFields = (relation.rightFields ?? []).map(field => String(field ?? '').trim()).filter(Boolean);
    for (const [side, tableRef, fields] of [
      ['左表', relation.leftTable, leftFields],
      ['右表', relation.rightTable, rightFields],
    ] as const) {
      const rawTable = String(tableRef ?? '').trim();
      if (!isCanonicalTableReference(rawTable)) {
        push('error', 'relation-table-invalid', 'tableRelations', code,
          `关联 ${code} 的${side} "${rawTable || '<空>'}" 不是规范「库.表」（真实数据库名.物理表名）`);
      } else {
        const bare = normalizeDesignTableName(rawTable);
        const expectedDb = tableDatabaseIndex.get(bare);
        const declaredDb = parseTableReference(rawTable)?.database;
        if (expectedDb && declaredDb && declaredDb !== expectedDb) {
          push('error', 'relation-table-database-mismatch', 'tableRelations', code,
            `关联 ${code} 的${side} ${rawTable} 的数据库 ${declaredDb} 与表映射 database=${expectedDb} 不一致`);
        }
      }
      if (fields.length === 0) {
        push('error', 'relation-fields-missing', 'tableRelations', code,
          `关联 ${code} 的${side}字段不能为空（写裸列名，多列用「、」分隔）`);
      }
      for (const field of fields) {
        if (!DESIGN_IDENTIFIER_PATTERN.test(field)) {
          push('error', 'relation-field-invalid', 'tableRelations', code,
            `关联 ${code} 的${side}字段 "${field}" 非法：必须写裸列名（标识符 [A-Za-z_][A-Za-z0-9_]*）`);
        }
      }
    }
    if (leftFields.length > 0 && rightFields.length > 0 && leftFields.length !== rightFields.length) {
      push('error', 'relation-fields-mismatch', 'tableRelations', code,
        `关联 ${code} 的左右关联键数量不一致（左 ${leftFields.length} 列，右 ${rightFields.length} 列）`);
    }
    const cardinality = String(relation.cardinality ?? '').trim().toUpperCase();
    if (!TABLE_RELATION_CARDINALITY_SET.has(cardinality)) {
      push('error', 'relation-cardinality-invalid', 'tableRelations', code,
        `关联 ${code} 的基数 "${relation.cardinality || '<空>'}" 非法（只允许 ${TABLE_RELATION_CARDINALITIES.join(' / ')}，左:右）`);
    }
  }
  return issues;
}
