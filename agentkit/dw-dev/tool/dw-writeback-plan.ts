/** G6 写回计划：分类 create/update/skip/bind-only/defer/deny，W0–W4 只读预检。 */
import fs from "node:fs"
import { loadRunSpec } from "../lib/handoff"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { hasApiAccess, toolError, toolFail, toolOk } from "../../shared/lib/http"
import { listAssets } from "../../shared/lib/ontology"
import { ALLOWED_WRITEBACK_TYPES, writebackDir } from "../lib/constants"
import { mustBeFrozen } from "../lib/contract"
import { DW_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence } from "../lib/run"
import { buildWritebackPlan, type PublishedAsset } from "../lib/writeback"
import type { RequirementSpec } from "../lib/types"

const def = tool({
  description:
    "G6 写回计划：从冻结 contract 生成候选写回单元，与已发布资产做 diff（create/update/skip/bind-only/defer/deny）。"
    + "C/Q 必须带 ruleId 并读取 handoff proposals[]：published 只读绑定；pushed/approval-pending 不重复 draft。"
    + "W1–W4 只读预检；写 manifest，不写任何资产。返回 manifestPath、units、excluded、precheck、blockers。",
  args: {
    runId: z.string().min(1),
    scope: z.enum(["table", "task", "lineage", "delivery", "quality", "cleaning", "question", "all"]).optional(),
    mode: z.enum(["drafts", "mixed"]).optional(),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少 contract")
      const frozen = mustBeFrozen(run.contract)
      if (frozen) return toolFail(frozen.code, frozen.message)
      const spec: RequirementSpec | null = loadRunSpec(root, run.sourceRunId, run.requirement.specArtifactId, run.requirement.specPath)
      if (!spec) {
        return toolFail(DW_ERROR.HANDOFF_SPEC_MISSING, "读取 req-doc spec 产物失败（SQLite kind=spec）；请重跑 req-doc")
      }

      const warnings: string[] = []
      const publishedAssets: Record<string, PublishedAsset> = {}
      if (hasApiAccess()) {
        for (const entityType of ALLOWED_WRITEBACK_TYPES) {
          const result = await listAssets({
            entityType,
            scope: "published",
            publishVersion: run.publishVersion,
            size: 500,
          })
          if (result.status !== "ok") {
            warnings.push(`读取已发布 ${entityType} 失败：${result.message}；该类型按 create 处理。`)
            continue
          }
          for (const record of result.data.records ?? []) {
            publishedAssets[record.assetId] = {
              contentHash: record.contentHash ?? null,
              entityType: record.entityType,
              state: record.state,
              assetVersion: record.assetVersion,
            }
          }
        }
      } else {
        warnings.push("未注入 DATAFORGE_API_HOST：跳过已发布资产盘点，写回计划按 create 分类。")
      }

      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const plan = buildWritebackPlan({
        contract: run.contract,
        spec,
        proposals: run.proposals,
        options: { mode: args.mode ?? "mixed", publishedAssets, domain, scope: args.scope ?? "all" },
      })
      const dir = writebackDir(root, domain)
      fs.mkdirSync(dir, { recursive: true })
      const manifestPath = path.join(dir, "writeback-manifest.json")
      writeJsonAtomic(manifestPath, plan.manifest)
      patchRun(root, args.runId, (state) => ({
        ...state,
        stage: "G6",
        writeback: {
          ...state.writeback,
          manifestPath,
          pendingApproval: plan.manifest.excluded.filter((item) => item.pendingApproval).length,
        },
      }))
      const evidencePath = recordEvidence(root, args.runId, "writeback-plan.json", {
        manifest: plan.manifest,
        blockers: plan.blockers,
        warnings,
      }, "dw-writeback-plan")

      return toolOk(
        {
          runId: args.runId,
          manifestPath: path.relative(root, manifestPath),
          batchId: plan.manifest.batchId,
          units: {
            total: plan.manifest.units.length,
            draft: plan.manifest.units.filter((unit) => unit.action === "create-draft" || unit.action === "update-draft").length,
            machineCommit: plan.manifest.units.filter((unit) => unit.action === "machine-commit").length,
            skip: plan.manifest.units.filter((unit) => unit.action === "skip").length,
          },
          excluded: plan.manifest.excluded,
          precheck: plan.manifest.precheck,
          blockers: plan.blockers,
          warnings,
          evidencePath,
          next: "用户审阅 manifest 后执行 dw-writeback（confirm=true）",
          note: "agent 不会 approve/publish；语义资产只创建 draft。",
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-writeback-plan", def)
