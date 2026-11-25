/** Consumption 域提案：需求文本 → 业务目标/分析场景/交付对象提案（R-G 校验）→ approval 待签核。 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "consumptions",
  "Consumption 域提案：把业务需求转写成业务目标（BusinessGoal）/分析场景（AnalyticScene）/交付对象（DeliveryObject）提案（R-G 校验）",
)
