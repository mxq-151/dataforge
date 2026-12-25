/**
 * 版本化需求事实模型。
 *
 * `fields` 使用需求字段字典的规范 key（code 除外），值统一为可投影到
 * Markdown 的字符串；复杂 params/extra 保留结构化 JSON。code 是稳定主键，
 * assetId/proposedId 是身份绑定，不得随表格行序变化。
 */
export const DESIGN_DOC_SCHEMA_VERSION = 'design-doc/v1';

export type DesignDocCollection =
  | 'indicators'
  | 'cleaningRules'
  | 'qualityRules'
  | 'acceptanceItems'
  | 'deliveryObjects';

export type DesignDocChangeStatus = 'added' | 'changed' | 'removed' | 'unchanged';

export interface DesignDocItem {
  code: string;
  name?: string;
  assetId?: string;
  proposedId?: string;
  docRef?: string;
  /** 规范字段 key → 字符串值；params 等 JSON 单元格也保存在这里。 */
  fields: Record<string, string>;
  extra?: Record<string, unknown>;
  changeStatus?: DesignDocChangeStatus;
  /** 由 Node store 根据 code/name/fields/extra 计算。 */
  contentHash?: string;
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

/** 清洗规则 → 物理目标元数据（设计侧）；ruleCode 对应 cleaningRules.code。 */
export interface WarehouseDesignCleaningMapping {
  code: string;
  ruleCode: string;
  /** 源物理表（库.表 或表名）。 */
  sourceTable?: string;
  /** 目标物理表名（不带层前缀）。 */
  targetTable?: string;
  /** 目标物理层，须在 design.layers 中声明。 */
  targetLayer?: string;
  engine?: string;
  targetFields?: string;
  targetLevel?: string;
  params?: string;
  exception?: string;
  meaning?: string;
  owner?: string;
  priority?: string;
  executionOrder?: string;
  version?: string;
}

/** 质检规则 → 物理检测目标元数据（设计侧）；ruleCode 对应 qualityRules.code。 */
export interface WarehouseDesignQualityMapping {
  code: string;
  ruleCode: string;
  /** 检测目标物理表，如 dwd_order_detail。 */
  targetTable?: string;
  /** 检测字段。 */
  targetField?: string;
  ruleType?: string;
  params?: string;
  threshold?: string;
  /** 2.4 验收标准（如 abnormal_cnt <= 0）。 */
  acceptance?: string;
  /** 2.4 metricRef：METRIC_CONSISTENCY 必填，UPSTREAM_DOWNSTREAM_RECON 可选。 */
  metricRef?: string;
  meaning?: string;
  owner?: string;
  severity?: string;
  handling?: string;
  trigger?: string;
}

/** 项目级粒度词典：只声明自动推导不出来的语义（行类型上卷、实体列）。 */
export interface WarehouseDesignGrainVocabulary {
  entities?: Array<{ atom: string; columns: string[] }>;
  rollups?: Array<{ from: string; to: string; keyColumns: string[] }>;
}

/** 共享值域（ValueDomain）枚举值条目；结构对齐语义规约 v1.29 payload.values[]。 */
export interface WarehouseDesignValueDomainValue {
  code: string;
  label?: string;
  description?: string;
  aliases?: string[];
  ordinal?: number;
  parentCode?: string;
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
  /** 字段级层级关系（2.6 字段层级）。 */
  fieldHierarchies?: WarehouseDesignFieldHierarchy[];
  /** 字段别名（2.7 字段别名）。 */
  fieldAliases?: WarehouseDesignFieldAlias[];
}

export interface DesignDocModel {
  schemaVersion: typeof DESIGN_DOC_SCHEMA_VERSION;
  /** 投影后的完整 Markdown sha256（不带 sha256: 前缀）。 */
  documentHash: string;
  indicators: DesignDocItem[];
  cleaningRules: DesignDocItem[];
  qualityRules: DesignDocItem[];
  acceptanceItems: DesignDocItem[];
  deliveryObjects: DesignDocItem[];
  openQuestions: DesignDocOpenQuestion[];
  /** 数仓设计段；旧模型读取时自动从 deliveryObjects 物理字段迁移。 */
  design?: WarehouseDesign;
  extra?: Record<string, unknown>;
}

export type DesignDocIssueCode =
  | 'E_DESIGN_DOC_SHAPE'
  | 'E_DESIGN_DOC_VERSION'
  | 'E_DESIGN_DOC_CODE'
  | 'E_DESIGN_DOC_DUPLICATE'
  | 'E_DESIGN_DOC_ID_IMMUTABLE'
  | 'E_DESIGN_DOC_DOC_HASH'
  | 'E_DESIGN_DOC_PROJECTION_MISMATCH'
  | 'E_VERSION_MISSING'
  | 'E_VERSION_FORMAT'
  | 'E_VERSION_NOT_BUMPED'
  | 'E_PREDECESSOR_MISSING'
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
}

export interface DesignDocVerification {
  ok: boolean;
  issues: DesignDocIssue[];
  actualDocumentHash?: string;
  expectedDocumentHash?: string;
}

export interface DesignDocPathInfo {
  docPath: string;
  modelPath: string;
  domain: string;
}
