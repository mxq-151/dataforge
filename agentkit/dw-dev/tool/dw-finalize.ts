/** G7 交接：产物齐全 + 校验通过后生成 handoff v1；只读发布预检，不 publish。 */
import fs from "node:fs"
import { loadRunSpec } from "../lib/handoff"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { hasApiAccess, toolError, toolFail, toolOk } from "../../shared/lib/http"
import { insertRunEvent, registerDeliverable } from "../../shared/lib/runstore"
import { getPublishPrecheck } from "../../shared/lib/ontology"
import { codeDir, ddlDir, designDocPath, dwEvidenceDir, dwHandoffPath, testsDir } from "../lib/constants"
import { mustBeFrozen } from "../lib/contract"
import { renderDesignDoc } from "../lib/doc"
import { DW_ERROR } from "../lib/errors"
import { buildDwHandoff, type DeliverablePaths } from "../lib/finalize"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"
import type { DwContract, RequirementSpec, WritebackReceipt } from "../lib/types"

function listFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => fs.statSync(path.join(dir, name)).isFile()).sort()
  } catch {
    return []
  }
}

const def = tool({
  description:
    "G7 交接：要求 contract frozen、dw-check pass、写回无 failed/未执行单元（force 可放行并记录遗留）；"
    + "生成 9 章设计文档与 handoff v1。只读 publish/precheck，不 publish、不 approve。"
    + "返回 handoffPath、contractPath、deliverables、coverage、writeback、readiness。",
  args: {
    runId: z.string().min(1),
    force: z.boolean().optional().describe("强制 finalize：会在 readiness/回执记录遗留 blocker"),
    owner: z.string().optional().describe("force finalize 的责任人（写入手册/回执）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contractPath || !fs.existsSync(run.contractPath)) return toolFail(DW_ERROR.INVALID_REQUEST, "缺少冻结 contract 文件")
      const contract = JSON.parse(fs.readFileSync(run.contractPath, "utf8")) as DwContract
      const frozen = mustBeFrozen(contract)
      if (frozen) return toolFail(frozen.code, frozen.message)
      const spec: RequirementSpec | null = loadRunSpec(root, run.sourceRunId, run.requirement.specArtifactId, run.requirement.specPath)
      if (!spec) {
        return toolFail(DW_ERROR.HANDOFF_SPEC_MISSING, "读取 req-doc spec 产物失败（SQLite kind=spec）；请重跑 req-doc")
      }

      const checkReport = path.join(dwEvidenceDir(root, run.runId), "check-report.json")
      const checkPath = fs.existsSync(checkReport) ? checkReport : null
      if (!checkPath && args.force !== true) {
        return toolFail(DW_ERROR.TEST_FAILED, "缺少 dw-check 报告；先跑 dw-check 或显式 force=true")
      }
      if (checkPath) {
        const report = JSON.parse(fs.readFileSync(checkPath, "utf8")) as { pass?: boolean }
        if (report.pass !== true && args.force !== true) {
          return toolFail(DW_ERROR.TEST_FAILED, "dw-check 未通过；禁止 finalize（可显式 force=true 记录遗留）")
        }
      }

      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const ddlFiles = listFiles(ddlDir(root, domain)).filter((name) => name.endsWith(".sql")).map((name) => path.join(ddlDir(root, domain), name))
      const codeFiles = listFiles(codeDir(root, domain))
        .filter((name) => name.endsWith(".sql") || name.endsWith(".py"))
        .map((name) => path.join(codeDir(root, domain), name))
      const testFiles = listFiles(testsDir(root, domain)).filter((name) => name.endsWith(".sql")).map((name) => path.join(testsDir(root, domain), name))
      const docPath = designDocPath(root, domain)

      let manifest: { mode?: string; excluded?: Array<{ assetId: string; reason: string }> } | null = null
      if (run.writeback?.manifestPath && fs.existsSync(run.writeback.manifestPath)) {
        manifest = JSON.parse(fs.readFileSync(run.writeback.manifestPath, "utf8")) as typeof manifest
      }
      let receipt: WritebackReceipt | null = null
      if (run.writeback?.receiptPath && fs.existsSync(run.writeback.receiptPath)) {
        receipt = JSON.parse(fs.readFileSync(run.writeback.receiptPath, "utf8")) as WritebackReceipt
        if (receipt.summary.failed > 0 && args.force !== true) {
          return toolFail(DW_ERROR.WRITEBACK_PRECHECK, "写回回执存在 failed 单元；禁止 finalize（可显式 force=true）")
        }
      }

      writeTextAtomic(
        docPath,
        renderDesignDoc(contract, spec, {
          tests: testFiles.map((file) => path.relative(root, file)),
          excluded: manifest?.excluded,
        }),
      )
      const deliverables: DeliverablePaths = {
        designDoc: docPath,
        ddl: ddlFiles,
        code: codeFiles,
        tests: testFiles,
      }
      const handoff = buildDwHandoff({
        contract,
        spec,
        run: {
          ...run,
          blockers: args.force === true ? [...run.blockers, `FORCED_FINALIZE owner=${args.owner ?? "未指定"}`] : run.blockers,
        },
        deliverables,
        writeback:
          run.writeback?.manifestPath && run.writeback.receiptPath && receipt
            ? {
                mode: manifest?.mode ?? "mixed",
                manifestPath: run.writeback.manifestPath,
                receiptPath: run.writeback.receiptPath,
                pendingApproval: receipt.summary.pendingApproval,
              }
            : undefined,
      })
      // W6：只读 publish/precheck；blocked/版本不兼容只记录，不 publish。
      const warnings: string[] = []
      let publishPrecheck: Record<string, unknown> | null = null
      if (hasApiAccess()) {
        const precheck = await getPublishPrecheck()
        if (precheck.status === "ok") {
          const violations = Array.isArray(precheck.data.violations) ? precheck.data.violations : []
          publishPrecheck = {
            publishVersion: precheck.data.publishVersion ?? null,
            assetCount: precheck.data.assetCount ?? 0,
            draftCount: Array.isArray(precheck.data.drafts) ? precheck.data.drafts.length : 0,
            brokenLinks: precheck.data.brokenLinks ?? [],
            violations,
          }
          if (violations.length) {
            if (args.force !== true) {
              return toolFail(DW_ERROR.WRITEBACK_PRECHECK, "publish/precheck 未通过，禁止 finalize（可显式 force=true 记录遗留）。", {
                publishPrecheck,
                violations,
                hint: "本工具不 publish；请处理违规后重跑，或由责任人 force finalize。",
              })
            }
            warnings.push(`publish/precheck 有 ${violations.length} 条违规，发布前需人工处理（本工具不 publish）。`)
          }
        } else {
          warnings.push(`publish/precheck 不可用：${precheck.message}`)
        }
      } else {
        warnings.push("未注入 DATAFORGE_API_HOST：跳过 publish/precheck。")
      }
      if (publishPrecheck) (handoff as Record<string, unknown>).publishPrecheck = publishPrecheck

      const target = dwHandoffPath(root)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      writeJsonAtomic(target, handoff)

      // 交付登记（失败不阻断 finalize，但要显式 warning）
      const register = (fsPath: string, kind: string, title: string) => {
        try {
          registerDeliverable(root, { runId: run.runId, kit: "dw-dev", fsPath, kind, title })
        } catch (error) {
          warnings.push(`交付登记失败（${kind}）：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      register(docPath, "design-doc", `${domain} 数仓设计`)
      register(run.contractPath, "contract", `${domain} dw-contract`)
      register(target, "handoff", `${domain} handoff v1`)
      for (const file of ddlFiles) register(file, "ddl", path.basename(file))
      for (const file of codeFiles) register(file, "code", path.basename(file))
      for (const file of testFiles) register(file, "test", path.basename(file))
      insertRunEvent(root, {
        runId: run.runId,
        kit: "dw-dev",
        type: "run.finalized",
        detail: { contractHash: contract.trace.contractHash, deliverables: { ddl: ddlFiles.length, code: codeFiles.length, tests: testFiles.length } },
      })

      patchRun(root, args.runId, (state) => ({
        ...setStage(state, "G7", "passed", args.force === true ? "forced finalize" : undefined),
        status: "completed",
        deliverables: {
          designDoc: docPath,
          ddl: ddlFiles,
          code: codeFiles,
          tests: testFiles,
        },
        warnings: args.force === true ? [...new Set([...state.warnings, `forced finalize：存在遗留 blocker（owner=${args.owner ?? "未指定"}）`])] : state.warnings,
      }))
      const evidencePath = recordEvidence(root, args.runId, "handoff.json", handoff, "dw-finalize")

      return toolOk(
        {
          runId: args.runId,
          handoffPath: target,
          contractPath: run.contractPath,
          deliverables,
          coverage: handoff.coverage,
          writeback: handoff.writeback,
          readiness: handoff.readiness,
          warnings: [...warnings, ...(args.force === true ? ["forced finalize：遗留 blocker 已记录"] : [])],
          evidencePath,
          next: "下游只读 handoff v1；人类审批 draft 后由平台发布",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-finalize", def)
