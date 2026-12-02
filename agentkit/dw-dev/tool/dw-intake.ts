/**
 * G0 接收：handoff v3 → runId + 契约骨架。
 *
 * 版本只存在于 run 状态：工具不接受/不返回发布版号；若 handoff 没有可用版本
 * 且 req-doc run 状态也解析不到，明确要求用户提供版本，绝不回落到当前成功版。
 */
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { hasApiAccess, toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getPublishVersion } from "../../shared/lib/ontology"
import { procsRoot } from "../../shared/lib/procs"
import { getRunState } from "../../shared/lib/runstore"
import { artifactRoot, KIT_VERSION, safeDirName } from "../lib/constants"
import { emptyContract } from "../lib/contract"
import { DW_ERROR, isVersionGone, VERSION_EXPIRED_MESSAGE } from "../lib/errors"
import { intakeHandoff } from "../lib/handoff"
import { createRun, patchRun, recordEvidence } from "../lib/run"

function reqRunVersion(root: string, runId: string): number | null {
  try {
    const row = getRunState(root, runId, "req-doc")
    const state = row?.state as { model?: { publishVersion?: unknown } } | undefined
    const value = state?.model?.publishVersion
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function compactId(prefix: string, domain: string): string {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, "0")
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  return `${prefix}-${safeDirName(domain)}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

const def = tool({
  description:
    "G0 接收：校验 req-doc handoff v3（版本/哈希/覆盖率/proposals/就绪）并创建 dw-dev run。"
    + "发布版只在 run 内部解析：handoff 显式携带的数字版本 → 顶层 publishVersion → 由 runId 读 req-doc run 状态；"
    + "都没有则返回 E_HANDOFF_PUBLISH_VERSION_MISSING 并要求提供版本，绝不回落到当前成功发布版。"
    + "成功返回 runId、requirement、counts、artifactRoot、warnings；不返回发布版号。",
  args: {
    handoffPath: z.string().optional().describe("req-doc handoff.json v3 路径；缺省读当前项目 procs 下的 req-doc/handoff.json"),
    runId: z.string().optional().describe("或传 req-doc runId，从 req-doc run 状态取 handoffPath"),
    allowPartial: z.boolean().optional().describe("仅在用户明确接受 partial 时传 true"),
    expectedSpecHash: z.string().optional().describe("可选 CAS：与 handoff.specHash 比对"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      let handoffPath = args.handoffPath
      if (!handoffPath && args.runId) {
        const row = getRunState(root, args.runId, "req-doc")
        handoffPath = (row?.state as { handoffPath?: string } | undefined)?.handoffPath
        if (!handoffPath) {
          return toolFail("E_HANDOFF_NOT_FOUND", `req-doc run ${args.runId} 的状态里没有 handoffPath；请直接传 handoffPath`)
        }
      }
      handoffPath = handoffPath ?? path.join(procsRoot(root), "req-doc", "handoff.json")
      const intake = intakeHandoff({
        handoffPath,
        allowPartial: args.allowPartial,
        expectedSpecHash: args.expectedSpecHash,
        resolveRunVersion: (runId) => reqRunVersion(root, runId),
      })
      if (!intake.ok) {
        return toolFail(intake.code, intake.message, {
          expected: ["handoffPath", "allowPartial", "expectedSpecHash"],
          hint: "若为版本缺失：请在 handoff 中写入 publishVersion，或先完成 req-doc run 的版本钉定；不会回落到当前成功发布版。",
        })
      }
      const warnings = intake.issues.map((issue) => issue.message)
      if (hasApiAccess()) {
        const version = await getPublishVersion(intake.publishVersion)
        if (version.status !== "ok") {
          if (isVersionGone(version.code)) return toolFail(DW_ERROR.PINNED_VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
          warnings.push(`发布版本可用性校验失败：${version.message}；继续但需在 G1 复核。`)
        }
      }
      const domain = intake.domainCodes[0] ?? intake.businessName
      const requirement = intake.handoff.requirement
      const run = createRun(root, {
        handoffId: intake.handoff.handoffId,
        sourceRunId: intake.handoff.runId,
        requirement: {
          specId: requirement.specId,
          specVersion: requirement.specVersion,
          specPath: requirement.specPath,
          specHash: requirement.specHash,
          docPath: requirement.docPath,
          docHash: requirement.docHash,
          businessName: intake.businessName,
          domainCodes: intake.domainCodes,
        },
        publishVersion: intake.publishVersion,
        schemaRelease: intake.handoff.binding?.schemaRelease,
        artifactRoot: artifactRoot(root, domain),
      })
      const contract = emptyContract({
        contractId: compactId("DW", domain),
        source: {
          handoffId: intake.handoff.handoffId,
          runId: intake.handoff.runId,
          specId: requirement.specId,
          specVersion: requirement.specVersion,
          specHash: requirement.specHash,
          docHash: requirement.docHash,
          contentHash: intake.handoff.binding?.contentHash,
          schemaRelease: intake.handoff.binding?.schemaRelease,
          publishVersionRef: "run",
        },
        scope: {
          businessName: intake.businessName,
          domainCodes: intake.domainCodes,
          targetEngine: "spark",
          targetDatabase: `dw_${safeDirName(domain).replace(/[^0-9A-Za-z]+/g, "_").toLowerCase()}`,
        },
      })
      patchRun(root, run.runId, (state) => ({
        ...state,
        contract,
        proposals: Array.isArray(intake.handoff.proposals) ? intake.handoff.proposals : [],
        warnings: [...state.warnings, ...warnings],
      }))
      const evidencePath = recordEvidence(root, run.runId, "intake.json", {
        kit: `dw-dev@${KIT_VERSION}`,
        handoffId: intake.handoff.handoffId,
        handoffPath,
        specId: requirement.specId,
        specVersion: requirement.specVersion,
        specHash: requirement.specHash,
        docHash: requirement.docHash,
        readiness: intake.handoff.readiness ?? {},
        proposalCount: intake.handoff.proposals?.length ?? 0,
        coverage: intake.handoff.coverage ?? {},
        versionPinned: true,
        versionSource: intake.publishVersionSource,
        issues: intake.issues,
        warnings,
      }, "dw-intake")

      const counts = {
        metrics: intake.spec.metrics?.length ?? 0,
        cleaningRules: intake.spec.cleaningRules?.length ?? 0,
        qualityRules: intake.spec.qualityRules?.length ?? 0,
        freshness: intake.spec.freshness?.length ?? 0,
        delivery: intake.spec.delivery?.length ?? 0,
        acceptance: intake.spec.acceptance?.length ?? 0,
        openQuestions: intake.spec.openQuestions?.length ?? 0,
        proposals: intake.handoff.proposals?.length ?? 0,
      }
      return toolOk(
        {
          runId: run.runId,
          handoffId: intake.handoff.handoffId,
          requirement: {
            specId: requirement.specId,
            specVersion: requirement.specVersion,
            specHash: requirement.specHash,
            businessName: intake.businessName,
            domainCodes: intake.domainCodes,
          },
          counts,
          artifactRoot: run.artifactRoot,
          readiness: intake.handoff.readiness ?? {},
          warnings,
          evidencePath,
          next: "dw-context（读源表/字段/指标/关系）",
          note: "发布版已在本 run 内部固定；后续工具只传 runId。缺失版本时不会静默回落。",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-intake", def)
