/**
 * 版本化需求事实模型（内存视图，不落盘）。
 *
 * `fields` 使用需求字段字典的规范 key（code 除外），值统一为可投影到
 * Markdown 的字符串；code 是稳定主键，不得随表格行序变化。
 */
export const DESIGN_DOC_SCHEMA_VERSION = 'design-doc/v1';

export type DesignDocCollection =
  | 'indicators'
  | 'cleaningRules'
  | 'qualityRules'
  | 'acceptanceItems'
  | 'deliveryObjects';

export interface DesignDocItem {
  code: string;
  name?: string;
  /** 规范字段 key → 字符串值；params 等 JSON 单元格也保存在这里。 */
  fields: Record<string, string>;
}

export interface DesignDocOpenQuestion {
  code: string;
  question: string;
  category?: string;
  blocking?: boolean;
  status?: string;
  affects?: string[];
}

/**
 * 数仓设计段（设计侧契约）。
 *
 * 分层选型与“业务交付对象 → 物理表”映射只在这里定义；需求侧的
 * deliveryObjects 只保留业务语义（粒度/指标构成），不携带物理字段。
 */
export interface WarehouseDesignLayer {
  /** 层码，取值限定 ods/dwd/dws/ads/dim/dqc/tmp。 */
  code: string;
  /** 该层职责一句话，如“主题汇总宽表”。 */
  purpose?: string;
}

export interface WarehouseDesignTableMapping {
  code: string;
  /**
   * 对应 deliveryObjects.code。仅 ads 层（面向应用的最终结果表）必须绑定；
   * ods/dim/dwd/dws 属于中间层，可为空——否则只能伪造业务交付对象才能表达中间表。
   */
  deliveryCode?: string;
  layer: string;
  /** 目标表真实数据库名，如 olist_dws；不能用层编码 dws 代替。 */
  database?: string;
  /** 不带库前缀的物理表名，如 dwd_order_detail。 */
  table: string;
  engine?: string;
  grain?: string;
  /** 物化的指标 code 清单。 */
  materializes: string[];
  /** 来源资产/表（血缘上游）。 */
  sources?: string[];
}

/**
 * 清洗规则 → 物理实现元数据（设计侧，2.8.1）；ruleCode 对应 cleaningRules.code。
 *
 * 文档持久字段：ruleCode / sourceTable? / targetTable? / action? / target? / version? / params?；
 * 其余字段为解析阶段从 2.1 物理表映射与 2.3 清洗规则派生的内存字段（不落文档、不参与 round-trip）。
 */
export interface WarehouseDesignCleaningMapping {
  ruleCode: string;
  /** 源物理表（库.表 列表，可留空）。 */
  sourceTable?: string;
  /** 目标物理表名（裸表名，不带库前缀）。 */
  targetTable?: string;
  /** 2.8.1 清洗动作（封闭词表，与 ETL SQL -- @cleaning action= 一致）。 */
  action?: string;
  /** 2.8.1 清洗目标：row（整行过滤/去重）或输出列别名（字段级派生）。 */
  target?: string;
  /** 2.8.1 清洗规则版本（默认 v1，与 ETL SQL -- @cleaning version= 一致）。 */
  version?: string;
  /** 2.8.1 清洗参数（JSON 对象字符串，可留空）。 */
  params?: string;
  /** 派生：目标表在 2.1 tableMappings 中对应的层。 */
  targetLayer?: string;
  /** 派生：2.3 清洗规则业务含义。 */
  meaning?: string;
  /** 派生：2.3 清洗规则异常处理说明。 */
  exception?: string;
  /** 派生：2.3 清洗规则负责人。 */
  owner?: string;
}

/**
 * 质检规则 → 物理检测目标元数据（设计侧，2.8.2）；ruleCode 对应 qualityRules.code。
 *
 * 文档持久字段：ruleCode / ruleType? / targetTable? / targetField? / params?；其余字段为解析阶段
 * 从 2.4 质检规则派生的内存字段（不落文档、不参与 round-trip）。
 */
export interface WarehouseDesignQualityMapping {
  ruleCode: string;
  targetTable?: string;
  targetField?: string;
  ruleType?: string;
  /** 2.8.2 质检参数（JSON 对象字符串，如范围上下界/波动阈值/对账容差，可留空）。 */
  params?: string;
  /** 派生：2.4 验收标准（如 abnormal_cnt <= 0）。 */
  acceptance?: string;
  /** 派生：2.4 metricRef：METRIC_CONSISTENCY 必填，UPSTREAM_DOWNSTREAM_RECON 可选。 */
  metricRef?: string;
  meaning?: string;
  owner?: string;
  severity?: string;
  handling?: string;
  trigger?: string;
  threshold?: string;
}

/**
 * 指标时间绑定（2.8.3）：指标 → 事件时间字段与时间语义，与 ETL SQL 的
 * -- @metric-time 6 键一一对应，code-agent 写锚点时直接消费，不再猜测时区/角色/对齐方式。
 */
export interface WarehouseDesignMetricTimeBinding {
  metricCode: string;
  /** 事件时间列名（标识符 [A-Za-z_][A-Za-z0-9_]*）。 */
  field: string;
  /** 时间粒度：minute/hour/day/week/month/quarter/year。 */
  grain: string;
  /** 时间角色：order/pay/ship/refund/snapshot/other。 */
  role: string;
  /** IANA 时区（如 America/Sao_Paulo / UTC）。 */
  timezone: string;
  /** 对齐方式：start_inclusive_end_exclusive / start_inclusive_end_inclusive。 */
  alignment: string;
  /** 指标计算是否强制要求时间过滤。 */
  requiredFilter: boolean;
  remark?: string;
}

/**
 * 物理表间关联（2.1 表间关联）：跨表 join 的确定性键与基数声明。
 */
export interface WarehouseDesignTableRelation {
  code: string;
  /** 左表「库.表」。 */
  leftTable: string;
  /** 左表关联列（裸列名列表，按顺序与 rightFields 对应）。 */
  leftFields: string[];
  /** 右表「库.表」。 */
  rightTable: string;
  /** 右表关联列（裸列名列表，按顺序与 leftFields 对应）。 */
  rightFields: string[];
  /** 基数：1:1 / 1:N / N:1 / N:M。 */
  cardinality: string;
  remark?: string;
}

/** 项目级粒度词典：只声明自动推导不出来的语义（行类型上卷、实体列）。 */
export interface WarehouseDesignGrainVocabulary {
  entities?: Array<{ atom: string; columns: string[] }>;
  rollups?: Array<{ from: string; to: string; keyColumns: string[] }>;
}

/** 共享值域（ValueDomain）枚举值条目；仅支持 `code=label（序号:n）` 三项。 */
export interface WarehouseDesignValueDomainValue {
  code: string;
  label?: string;
  ordinal?: number;
}

/**
 * 共享值域（ValueDomain）设计条目：
 * name 即语义规约资产 valuedomain:{name} 的身份段，values 为共享码表内容；
 * usedBy 为引用该值域的 SourceField canonical id 列表。
 */
export interface WarehouseDesignValueDomain {
  name: string;
  label?: string;
  valueType: string;
  /** 值域来源：内嵌枚举 / 引用表（必填，不设默认）。 */
  source?: string;
  /** 引用表：库.表(code_col=列; label_col=列[; parent_col=列][; level_col=列])；内嵌枚举行留空。 */
  sourceTable?: string;
  values: WarehouseDesignValueDomainValue[];
  usedBy?: string[];
  remark?: string;
}


/** 指标下钻维度约束：relations.sliceableBy 可下钻字段白名单（当前按无序下钻）。 */
export interface WarehouseDesignMetricDrill {
  metricCode: string;
  sliceableBy?: string[];
}

/** 2.2 多来源指标组合方式：单表默认 SINGLE；多来源使用 UNION_ALL / UNION_DISTINCT / FULL_OUTER。 */
export type MetricSourceCombine = 'SINGLE' | 'UNION_ALL' | 'UNION_DISTINCT' | 'FULL_OUTER';
export const METRIC_SOURCE_COMBINES: readonly MetricSourceCombine[] = [
  'SINGLE', 'UNION_ALL', 'UNION_DISTINCT', 'FULL_OUTER',
];

export interface MetricSourceRef {
  /** 全限定物理表「库.表」。 */
  table: string;
  /** 非空原始过滤表达式文本（2.2 来源表条目 `{branchFilter=...}`）。 */
  branchFilter?: string;
  /** 列名标识符 `[A-Za-z_][A-Za-z0-9_]*`（`{timeField=...}`）。 */
  timeField?: string;
  /** `|` 分隔的「db.table.column」全限定可下钻字段列表（`{drillableFields=...}`）。 */
  drillableFields?: string[];
}

export interface MetricSourceSpec {
  combine: MetricSourceCombine;
  sources: MetricSourceRef[];
}

/** 指标派生方式：SINGLE_AGG（默认）或 WINDOW（窗口派生）。 */
export type MetricDerivation = 'SINGLE_AGG' | 'WINDOW';
export const METRIC_DERIVATIONS: readonly MetricDerivation[] = ['SINGLE_AGG', 'WINDOW'];

export interface MetricWindowSpec {
  partitionBy?: string[];
  orderBy?: string[];
  frame?: string;
}

/** 指标血缘图投影节点/边（前端血缘图适配层共用）。 */
export type MetricLineageNodeKind = 'metric' | 'source_table' | 'target_table';

export interface MetricLineageNode {
  id: string;
  kind: MetricLineageNodeKind;
  label: string;
  /** kind=metric 时的指标编码。 */
  code?: string;
  /** kind=source_table/target_table 时的「库.表」。 */
  table?: string;
  combine?: MetricSourceCombine;
  derivation?: MetricDerivation;
  windowSpec?: MetricWindowSpec;
  /** 窗口规格摘要（derivation=WINDOW 时的简洁展示文本）。 */
  windowSummary?: string;
  sourceTables?: string[];
}

export interface MetricLineageEdge {
  id: string;
  source: string;
  target: string;
  kind: 'source_to_metric' | 'metric_to_target';
  combine?: MetricSourceCombine;
  label?: string;
}

export interface MetricLineageGraph {
  nodes: MetricLineageNode[];
  edges: MetricLineageEdge[];
}

/** 字段级层级（parentField）：子字段 -> 父字段，均为 SourceField canonical id。 */
export interface WarehouseDesignFieldHierarchy {
  child: string;
  parent: string;
  remark?: string;
}

/** 字段别名（SourceField.payload.aliases，v1.30）：2.7 字段别名。 */
export interface WarehouseDesignFieldAlias {
  /** SourceField canonical id：table:{engine}/{db}/{table}/{column}。 */
  field: string;
  /** 业务别名/常用说法；空数组表示不维护别名。 */
  aliases: string[];
  remark?: string;
}

export interface WarehouseDesign {
  layers: WarehouseDesignLayer[];
  tableMappings: WarehouseDesignTableMapping[];
  /** 清洗规则物理实现；缺省视为未提供（第 2.3 节回退需求侧投影）。 */
  cleaningMappings?: WarehouseDesignCleaningMapping[];
  /** 质检规则物理检测目标；缺省视为未提供（第 2.4 节回退需求侧投影）。 */
  qualityMappings?: WarehouseDesignQualityMapping[];
  /** 粒度词典；缺省时只用 dwd/dim 单原子 grain 自动推导。 */
  grainVocabulary?: WarehouseDesignGrainVocabulary;
  /** 共享值域定义（2.5 值域定义）。 */
  valueDomains?: WarehouseDesignValueDomain[];
  /** 指标下钻维度约束（2.2 可下钻维度 sliceableBy）。 */
  metricDrills?: WarehouseDesignMetricDrill[];
  /** 指标时间绑定（2.8.3 指标时间绑定）。 */
  metricTimeBindings?: WarehouseDesignMetricTimeBinding[];
  /** 物理表间关联（2.1 表间关联）。 */
  tableRelations?: WarehouseDesignTableRelation[];
  /** 字段级层级关系（2.6 字段层级）。 */
  fieldHierarchies?: WarehouseDesignFieldHierarchy[];
  /** 字段别名（2.7 字段别名）。 */
  fieldAliases?: WarehouseDesignFieldAlias[];
}

export interface DesignDocModel {
  schemaVersion: typeof DESIGN_DOC_SCHEMA_VERSION;
  indicators: DesignDocItem[];
  cleaningRules: DesignDocItem[];
  qualityRules: DesignDocItem[];
  acceptanceItems: DesignDocItem[];
  deliveryObjects: DesignDocItem[];
  openQuestions: DesignDocOpenQuestion[];
  /** 数仓设计段（含 2.1 分层/物理表映射、2.8 物理实现映射等）。 */
  design?: WarehouseDesign;
}

export type DesignDocIssueCode =
  | 'E_DESIGN_DOC_SHAPE'
  | 'E_DESIGN_DOC_VERSION'
  | 'E_DESIGN_DOC_CODE'
  | 'E_DESIGN_DOC_DUPLICATE'
  | 'caliber-silent-change'
  | 'E_GRAIN_INVALID'
  | 'E_GRAIN_UNSUPPORTED_INDICATOR'
  | 'E_GRAIN_UNSUPPORTED_DELIVERY'
  | 'E_GRAIN_TIME_DIRECTION';

export interface DesignDocIssue {
  code: DesignDocIssueCode;
  /** 对应的后端诊断码；本地 issue code 有映射时填充（见 diagnostic-codes.ts）。 */
  backendCode?: string;
  collection?: DesignDocCollection;
  itemRef?: string;
  field?: string;
  message: string;
  /** 不阻断的告警（如相对上一快照的静默变更提示）；缺省视为错误。 */
  severity?: 'error' | 'warning';
}

export interface DesignDocVerification {
  ok: boolean;
  issues: DesignDocIssue[];
}

export interface DesignDocPathInfo {
  docPath: string;
  domain: string;
}
