/** G1 对齐：需求条目逐条绑定源表/字段/指标/规则，并解析 join 与枚举。 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { alignSpec, type AlignContext } from "../lib/align"
import { coverageOf } from "../lib/contract"
import { DW_ERROR, hasBlockers } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"
import type { DwContract, RequirementSpec } from "../lib/types"

const def = tool({
  description:
    "G1 对齐：把 spec 的 M/C/Q/F/D/A 条目逐条绑定到源表与字段，C/Q 必须带 ruleId=C-n/Q-n；"
    + "join 只用 business-schema 的 RESOLVED 关系，未解析即阻断跨表设计。返回 bindings 覆盖、joins、blockers、warnings。",
  args: {
    runId: z.string().min(1),
    items: z.array(z.string()).optional().describe("可选：只对齐指定需求条目（M-1/C-1/...）"),
    strict: z.boolean().optional().describe("true 时任何关键条目 UNRESOLVED 直接返回失败"),
    resolveJoins: z.boolean().optional().describe("是否使用上下文 join（默认 true）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少契约骨架：请先 dw-intake")

      let spec: RequirementSpec
      try {
        spec = JSON.parse(fs.readFileSync(run.requirement.specPath, "utf8")) as RequirementSpec
      } catch (error) {
        return toolFail(DW_ERROR.HANDOFF_SPEC_MISSING, `读取 spec 失败：${error instanceof Error ? error.message : String(error)}`)
      }
      const contextView = (run.context ?? {}) as unknown as AlignContext
      if (args.resolveJoins === false) contextView.joins = []

      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const alignment = alignSpec(spec, contextView, domain, { items: args.items })
      const contract: DwContract = {
        ...run.contract,
        sourceBindings: alignment.sourceBindings,
        metricBindings: alignment.metricBindings,
        cleaningBindings: alignment.cleaningBindings,
        qualityBindings: alignment.qualityBindings,
        freshnessBindings: alignment.freshnessBindings,
        deliveryObjects: alignment.deliveryObjects,
        joins: alignment.joins,
        gaps: alignment.gaps,
      }
      const blockers = alignment.issues.filter((issue) => issue.severity === "blocker")
      const warnings = alignment.issues.filter((issue) => issue.severity === "warning")
      const failed = args.strict === true && blockers.length > 0

      patchRun(root, args.runId, (state) => {
        const next = setStage({ ...state, contract, alignment }, "G1", failed ? "failed" : "passed", blockers.length ? `${blockers.length} blockers` : undefined)
        return {
          ...next,
          blockers: [...new Set([...state.blockers, ...blockers.map((issue) => issue.message)])],
          warnings: [...new Set([...state.warnings, ...warnings.map((issue) => issue.message)])],
        }
      })
      const evidencePath = recordEvidence(root, args.runId, "alignment.json", {
        coverage: coverageOf(spec, contract),
        sourceBindings: alignment.sourceBindings,
        metricBindings: alignment.metricBindings,
        cleaningBindings: alignment.cleaningBindings,
        qualityBindings: alignment.qualityBindings,
        freshnessBindings: alignment.freshnessBindings,
        deliveryObjects: alignment.deliveryObjects,
        joins: alignment.joins,
        gaps: alignment.gaps,
        issues: alignment.issues,
      }, "dw-align")

      const payload = {
        runId: args.runId,
        coverage: coverageOf(spec, contract),
        joins: alignment.joins.length,
        unresolvedJoins: alignment.joins.filter((join) => join.status !== "RESOLVED").length,
        gaps: alignment.gaps,
        blockers: blockers.map((issue) => ({ code: issue.code, message: issue.message, ref: issue.ref })),
        warnings: warnings.map((issue) => issue.message),
        evidencePath,
        next: "dw-model（分层/表/列/任务/血缘）",
      }
      if (failed) {
        return toolFail(blockers[0].code, "关键条目未解析，已停止；请补源字段/join 或回 req-doc 更新 spec。", payload)
      }
      if (hasBlockers(alignment.issues)) {
        return toolOk({ ...payload, partial: true, note: "存在非 strict 阻断项，需在冻结前修复。" })
      }
      return toolOk(payload, { maxBytes: 24 * 1024 })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-align", def)
