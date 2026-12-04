/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */
import { defineKitToolsPlugin } from "../../shared/lib/opencode"
import tool0 from "../tool/qa-answer"
import tool1 from "../tool/qa-plan"
import tool2 from "../tool/qa-reason"
import tool3 from "../tool/qa-resolve"
import tool4 from "../tool/qa-retrieve"
import tool5 from "../tool/qa-run"
import tool6 from "../tool/qa-scope"
import tool7 from "../tool/qa-sql"
import tool8 from "../tool/qa-validate"

export default defineKitToolsPlugin("dataforge-tools-qa", [
  { name: "qa-answer", definition: tool0 },
  { name: "qa-plan", definition: tool1 },
  { name: "qa-reason", definition: tool2 },
  { name: "qa-resolve", definition: tool3 },
  { name: "qa-retrieve", definition: tool4 },
  { name: "qa-run", definition: tool5 },
  { name: "qa-scope", definition: tool6 },
  { name: "qa-sql", definition: tool7 },
  { name: "qa-validate", definition: tool8 },
])
