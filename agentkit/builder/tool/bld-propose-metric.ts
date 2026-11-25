/** Metric 域提案：需求文本 → 指标提案（R-M 校验）→ approval 待签核。 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "metrics",
  "Metric 域提案：把业务需求转写成指标提案（口径/计算契约/时间绑定，R-M 校验）",
)
