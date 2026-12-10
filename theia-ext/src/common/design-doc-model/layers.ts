/**
 * 数仓分层标准定义（设计轮唯一权威）。
 *
 * 文档边界：需求文档/需求模型不定义分层；分层选型与层职责只出现在
 * 数仓设计文档（design 段 layers + 第 2 章）。本模块提供：
 * - 每层的标准定义与选层判据（docs 系统提示词、设计文档渲染共用）；
 * - 设计轮 layers 未提供 purpose 时的确定性兜底定义。
 */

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
    ],
  },
  dws: {
    code: "dws",
    name: "汇总层",
    definition: "按主题 + 常用维度组合轻度聚合的宽表，粒度粗于 dwd",
    criteria: [
      "≥2 个指标或 ≥2 个应用共享同一聚合口径（相同主题 + 维度组合）",
      "仅一个消费方时不应建 dws，由 dwd 直接支撑 ads",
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
