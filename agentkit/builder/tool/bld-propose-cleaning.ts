/** Cleaning 域提案：需求文本 → 清洗版本+规则提案（R-CL 校验，specDigest 服务端复算）→ approval 待签核。 */
import { proposeTool } from "../lib/propose"

export default proposeTool(
  "cleaning",
  "Cleaning 域提案：把业务需求转写成清洗版本（CleaningVersion）+ 清洗规则（CleaningRule）提案（R-CL 校验）",
)
