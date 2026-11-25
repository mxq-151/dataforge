/**
 * Cleaning 域提案：需求文本 → 清洗版本 + 规则提案（v1.5：原子/组合规则、表达式 IR、多表关联；
 * R-CL 校验，specDigest 服务端复算）→ approval 待签核。
 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "cleaning",
  "Cleaning 域提案：把业务需求转写成清洗版本（CleaningVersion）+ 规则提案（v1.5：CleaningRule 原子规则 / CompositeRule 组合规则，R-CL 校验）。" +
    "需求须写明源表与列、动作与参数（filter-rows.keep 用 matching/non-matching；derive-* 给赋值字段与表达式意图）、" +
    "多表关联（每项 table/kind/leftKeys/rightKeys/fanoutEvidence，最多 2 个 join）及关联表清洗版本 cleaningRef；" +
    "缺项先向用户要，不得编造表/列/关联。",
)
