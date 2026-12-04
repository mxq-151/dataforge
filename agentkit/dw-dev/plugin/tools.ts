/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */
import { defineKitToolsPlugin } from "../../shared/lib/opencode"
import tool0 from "../tool/dw-align"
import tool1 from "../tool/dw-check"
import tool2 from "../tool/dw-codegen"
import tool3 from "../tool/dw-context"
import tool4 from "../tool/dw-contract"
import tool5 from "../tool/dw-ddl"
import tool6 from "../tool/dw-finalize"
import tool7 from "../tool/dw-intake"
import tool8 from "../tool/dw-model"
import tool9 from "../tool/dw-reopen"
import tool10 from "../tool/dw-test"
import tool11 from "../tool/dw-writeback-plan"
import tool12 from "../tool/dw-writeback"

export default defineKitToolsPlugin("dataforge-tools-dw-dev", [
  { name: "dw-align", definition: tool0 },
  { name: "dw-check", definition: tool1 },
  { name: "dw-codegen", definition: tool2 },
  { name: "dw-context", definition: tool3 },
  { name: "dw-contract", definition: tool4 },
  { name: "dw-ddl", definition: tool5 },
  { name: "dw-finalize", definition: tool6 },
  { name: "dw-intake", definition: tool7 },
  { name: "dw-model", definition: tool8 },
  { name: "dw-reopen", definition: tool9 },
  { name: "dw-test", definition: tool10 },
  { name: "dw-writeback-plan", definition: tool11 },
  { name: "dw-writeback", definition: tool12 },
])
