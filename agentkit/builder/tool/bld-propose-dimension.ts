/** Dimension 域提案：需求文本 → 维度提案（R-D 校验）→ approval 待签核。 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "dimensions",
  "Dimension 域提案：把业务需求转写成维度提案（dimType/resolvesTo 维表，R-D1 校验）",
)
