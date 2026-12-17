/**
 * 数仓分层标准定义（设计轮唯一权威）。
 *
 * 文档边界：需求文档/需求模型不定义分层；分层选型与层职责只出现在
 * 数仓设计文档（design 段 layers + 第 2 章）。本模块提供：
 * - 每层的标准定义与选层判据（docs 系统提示词、设计文档渲染共用）；
 * - 设计轮 layers 未提供 purpose 时的确定性兜底定义。
 */

/**
 * 通用数仓设计原则：与具体业务域、表名和当前验收问题无关。
 * docs-agent 在提交分层/表映射前执行，也用于设计文档的选层说明。
 */
export const WAREHOUSE_DESIGN_PRINCIPLES: readonly string[] = [
  "需求与覆盖先行：先梳理业务过程、分析场景、指标、维度、时间/状态口径、计数粒度和下钻路径，建立“场景 → 所需粒度/字段 → 目标层表”的覆盖矩阵；公共汇总层必须覆盖已声明的共享查询，不能只按某个看板反推字段。",
  "粒度先行：每张 DWD/DWS/ADS 表先写清“一行代表什么”、主键/唯一键和维度组合，再选择字段与聚合；禁止在同一事实表混用订单、订单明细、支付、评价、卖家等不同粒度。需要跨粒度时先聚合/去重再 JOIN，并保留必要的业务键。",
  "分层与复用：DWD 保持业务过程的最细稳定粒度，不做跨业务过程预聚合；DWS 沉淀跨指标/跨应用共享的主题汇总，不为“有 DWS”而建；ADS 对齐单个交付；DIM 提供一致维度；ODS 只保留贴源事实。DWD 能回答不等于 DWS 设计合理，也不要求所有查询都机械经过 DWS。",
  "可加性与防放大：区分可加、半可加、不可加指标；金额/件数等原子量与订单数/客户数等去重计数、率值/均值分开管理。跨时间、维度、卖家、支付方式等汇总时，不得直接 SUM 预计算比率或可能重复出现的计数；多表 JOIN 必须检查一对多/多对多扇出，避免订单、明细、支付、评价被放大。",
  "口径一致与可重算：同一指标跨 ODS/DWD/DWS/ADS 必须保持时间字段、状态过滤、去重键和分子分母一致；DWS 不能只存最终比率，应保留可跨周期重算的分子、分母和原子计数。期间活跃/复购与首次发生队列（如首单月 cohort）必须明确区分并分别命名，不得共用含混指标名。",
  "对账与覆盖走查：每层上线前用总量、去重实体数、主键唯一性及核心金额/数量做跨层对账，差异必须能由过滤、去重、缺失关联或已知业务口径解释。设计完成后逐场景走查：能由 DWS/ADS 正确回答的不得无理由退回 DWD；必须订单/明细级拆解或 ODS 原始字段时，写明缺失的粒度/字段及原因；多个同类场景都要绕过 DWS 时，应优先修正公共汇总模型，而不是把临时重算留给查询侧。",
  "维度与下钻契约先行：指标在 1.4 声明的分析维度必须在 2.2 落为 relations.sliceableBy 可下钻字段白名单（当前按无序下钻，不声明下钻顺序）；白名单字段必须是已发布 confirmed SourceField；不得用业务词、field: 别名或占位 ID 冒充字段资产。",
  "值域统一治理：跨字段/跨表复用的状态、类型、地区码等共享码表必须沉淀为 ValueDomain 资产并通过 usesValueDomain 引用，禁止在各层重复内嵌或硬编码枚举值；ODS 原始码集与标准码集分开建模并交由 map-code 清洗规则映射；值域枚举必须满足引用字段的类型与约束，值内层级由 values[].parentCode 表达。",
]

export interface WarehouseLayerDefinition {
  code: string
  name: string
  /** 一句话职责定义（写入设计文档第 2 章 / 兜底 purpose）。 */
  definition: string
  /** 选层判据（决定哪些表放本层）。 */
  criteria: string[]
}

export const WAREHOUSE_LAYER_DEFINITIONS: Record<string, WarehouseLayerDefinition> = {
  ods: {
    code: "ods",
    name: "贴源层",
    definition: "已发布源表的原样快照，不做清洗加工，行语义与源系统一致",
    criteria: ["数据直接来自 SourceEntity 发布快照，仅改名/换引擎，不改行语义"],
  },
  dim: {
    code: "dim",
    name: "维度层",
    definition: "一致性维度表，沉淀跨业务过程复用的主数据",
    criteria: ["描述实体属性而非业务过程动作（如地理、产品、用户）", "被多个事实表/指标共享引用"],
  },
  dwd: {
    code: "dwd",
    name: "明细层",
    definition: "以业务过程为粒度的事实明细表，一行对应一次业务过程动作",
    criteria: [
      "行粒度 = 一次业务过程动作（下单、支付、发货、评价等）",
      "对源表做清洗、标准化、维度退化，但不跨业务过程聚合",
      "保留支撑公共汇总与明细追溯所需的业务键、状态、时间和度量；跨业务过程关联先防止一对多扇出",
    ],
  },
  dws: {
    code: "dws",
    name: "汇总层",
    definition: "按主题 + 常用维度组合轻度聚合的宽表，粒度粗于 dwd",
    criteria: [
      "≥2 个指标或 ≥2 个应用共享同一聚合口径（相同主题 + 维度组合）",
      "仅一个消费方时不应建 dws，由 dwd 直接支撑 ads",
      "共享汇总必须明确行粒度、唯一键、可加维度和不可直接累加的指标；保留分子/分母与必要业务键，覆盖已声明的共享查询，不能只服务单一看板",
    ],
  },
  ads: {
    code: "ads",
    name: "应用层",
    definition: "面向具体应用/报表的最终结果表，粒度与展示直接对应",
    criteria: ["服务单个应用、报表或接口的最终输出", "不要求跨应用复用，允许为单场景定制"],
  },
  dqc: {
    code: "dqc",
    name: "质检层",
    definition: "质量规则执行过程与结果表",
    criteria: ["承载质量规则运行产出（检测结果、阻断记录）"],
  },
  tmp: {
    code: "tmp",
    name: "临时层",
    definition: "中间过程表，不对外交付",
    criteria: ["仅作过渡计算，不入血缘交付链"],
  },
}

export const WAREHOUSE_LAYER_ORDER = ["ods", "dwd", "dws", "ads", "dim", "dqc", "tmp"] as const

/** 分层 code 的标准职责定义；未知层返回空串。 */
export function defaultLayerPurpose(code: string): string {
  return WAREHOUSE_LAYER_DEFINITIONS[code]?.definition ?? ""
}
