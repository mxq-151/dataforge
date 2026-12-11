/**
 * 语义种子兼容入口。
 *
 * 早期实现会仅凭 unique_id / 状态注释自动创建 identity_merge / value_enum 实体，
 * 容易与原物理实体重复，并产生只有编码属性的空枚举概念。现在：
 * - 明确枚举值写入物理属性的 valueDomain.allowedValues；
 * - 身份标识保留为物理属性，是否升级为独立主体由 Agent/用户按跨表复用价值判断；
 * - 已显式存在的派生概念由 ensureEnumIndividuals / ensureSemanticRelations 补全。
 *
 * 因此这里不再向模型添加任何自动实体，保留函数签名以兼容工具与历史调用。
 */
import type { DdlContext, ModelSpec } from "./model-spec"
import type { SemanticSignalRules } from "./semantic-signals"

export function ensureSemanticSeeds(
  model: ModelSpec,
  _context: DdlContext,
  _rules?: SemanticSignalRules,
): ModelSpec {
  return model
}
