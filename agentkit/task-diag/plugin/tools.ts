/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */
import { defineKitToolsPlugin } from "../../shared/lib/opencode"
import tool0 from "../tool/local-common-budget"
import tool1 from "../tool/local-common-check-evidence"
import tool2 from "../tool/local-common-record-evidence"
import tool3 from "../tool/local-diag-save-report"
import tool4 from "../tool/local-diag-unsupported-report"
import tool5 from "../tool/local-diag-upstream-context"
import tool6 from "../tool/tele-capabilities"
import tool7 from "../tool/tele-compare"
import tool8 from "../tool/tele-config"
import tool9 from "../tool/tele-exceptions"
import tool10 from "../tool/tele-instances"
import tool11 from "../tool/tele-kafka-offsets"
import tool12 from "../tool/tele-lineage"
import tool13 from "../tool/tele-logs"
import tool14 from "../tool/tele-metrics"
import tool15 from "../tool/tele-resolve"
import tool16 from "../tool/tele-task-definition"
import tool17 from "../tool/tele-upstream"

export default defineKitToolsPlugin("dataforge-tools-task-diag", [
  { name: "local-common-budget", definition: tool0 },
  { name: "local-common-check-evidence", definition: tool1 },
  { name: "local-common-record-evidence", definition: tool2 },
  { name: "local-diag-save-report", definition: tool3 },
  { name: "local-diag-unsupported-report", definition: tool4 },
  { name: "local-diag-upstream-context", definition: tool5 },
  { name: "tele-capabilities", definition: tool6 },
  { name: "tele-compare", definition: tool7 },
  { name: "tele-config", definition: tool8 },
  { name: "tele-exceptions", definition: tool9 },
  { name: "tele-instances", definition: tool10 },
  { name: "tele-kafka-offsets", definition: tool11 },
  { name: "tele-lineage", definition: tool12 },
  { name: "tele-logs", definition: tool13 },
  { name: "tele-metrics", definition: tool14 },
  { name: "tele-resolve", definition: tool15 },
  { name: "tele-task-definition", definition: tool16 },
  { name: "tele-upstream", definition: tool17 },
])
