/** 由 scripts/build-agentkits.mjs 自动生成；请勿手工维护工具清单。 */
import { defineKitToolsPlugin } from "../../shared/lib/opencode"
import tool0 from "../tool/onto-check-model"
import tool1 from "../tool/onto-merge-model"
import tool2 from "../tool/onto-stage-context"
import tool3 from "../tool/onto-stage-plan"

export default defineKitToolsPlugin("dataforge-tools-ontology-modeler", [
  { name: "onto-check-model", definition: tool0 },
  { name: "onto-merge-model", definition: tool1 },
  { name: "onto-stage-context", definition: tool2 },
  { name: "onto-stage-plan", definition: tool3 },
])
