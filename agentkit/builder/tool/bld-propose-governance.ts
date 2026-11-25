/** Governance 域提案：需求文本 → 质量要求/待确认问题提案（R-Q/R-O 校验）→ approval 待签核。 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "governance",
  "Governance 域提案：把业务需求转写成质量要求（QualityRule，必带 remediation）与待确认问题（OpenQuestion）提案（R-Q/R-O 校验）",
)
