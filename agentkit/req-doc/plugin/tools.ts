/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */
import { defineKitToolsPlugin } from "../../shared/lib/opencode"
import tool0 from "../tool/onto-context"
import tool1 from "../tool/onto-graph-check"
import tool2 from "../tool/onto-overview"
import tool3 from "../tool/onto-reason"
import tool4 from "../tool/onto-retrieve"
import tool5 from "../tool/req-align"
import tool6 from "../tool/req-artifact"
import tool7 from "../tool/req-finalize"
import tool8 from "../tool/req-push"
import tool9 from "../tool/req-render"
import tool10 from "../tool/req-spec-write"
import tool11 from "../tool/req-validate"

export default defineKitToolsPlugin("dataforge-tools-req-doc", [
  { name: "onto-context", definition: tool0 },
  { name: "onto-graph-check", definition: tool1 },
  { name: "onto-overview", definition: tool2 },
  { name: "onto-reason", definition: tool3 },
  { name: "onto-retrieve", definition: tool4 },
  { name: "req-align", definition: tool5 },
  { name: "req-artifact", definition: tool6 },
  { name: "req-finalize", definition: tool7 },
  { name: "req-push", definition: tool8 },
  { name: "req-render", definition: tool9 },
  { name: "req-spec-write", definition: tool10 },
  { name: "req-validate", definition: tool11 },
])
