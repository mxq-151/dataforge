/** 人工解冻：contractVersion+1、status=draft、下游产物标记 stale。 */
import fs from "node:fs"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { DW_ERROR } from "../lib/errors"
import { markReopen, patchRun, readRun, recordEvidence } from "../lib/run"
import type { DwContract } from "../lib/types"

const def = tool({
  description:
    "人工解冻契约：必须先 confirm=true 并给出 reason；contractVersion+1、status=draft，DDL/代码/校验结果标记 stale。"
    + "禁止在写回进行中 reopen。返回 contractPath、contractVersion、reopenPending。",
  args: {
    runId: z.string().min(1),
    reason: z.string().min(1).describe("解冻原因（审计必需）"),
    confirm: z.boolean().describe("必须为 true"),
    expectedContractHash: z.string().optional().describe("CAS：当前冻结哈希"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      if (args.confirm !== true) return toolFail(DW_ERROR.INVALID_REQUEST, "dw-reopen 必须显式 confirm=true（人工审批）")
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contractPath || !fs.existsSync(run.contractPath)) return toolFail(DW_ERROR.INVALID_REQUEST, "缺少 contract 文件")
      const contract = JSON.parse(fs.readFileSync(run.contractPath, "utf8")) as DwContract
      if (args.expectedContractHash && args.expectedContractHash !== contract.trace.contractHash) {
        return toolFail(DW_ERROR.CONTRACT_FROZEN_EDIT, "expectedContractHash 与当前契约不一致（CAS 失败）")
      }
      if (run.writeback?.receiptPath && !fs.existsSync(run.writeback.receiptPath)) {
        return toolFail(DW_ERROR.INVALID_REQUEST, "写回进行中（receipt 未落盘），禁止 reopen")
      }

      const reopened: DwContract = {
        ...contract,
        contractVersion: contract.contractVersion + 1,
        status: "draft",
        trace: { ...contract.trace, generatedAt: new Date().toISOString(), contractHash: undefined },
      }
      delete reopened.trace.contractHash
      writeJsonAtomic(run.contractPath, reopened)
      markReopen(root, args.runId, args.reason)
      patchRun(root, args.runId, (state) => ({
        ...state,
        contract: reopened,
        contractVersion: reopened.contractVersion,
        contractHash: undefined,
        contractStatus: "draft",
        status: "running",
      }))
      const evidencePath = recordEvidence(root, args.runId, "reopen.json", {
        reason: args.reason,
        contractVersion: reopened.contractVersion,
        previousHash: contract.trace.contractHash,
        at: new Date().toISOString(),
      }, "dw-reopen")

      return toolOk(
        {
          runId: args.runId,
          contractPath: run.contractPath,
          contractVersion: reopened.contractVersion,
          reopenPending: true,
          evidencePath,
          next: "修改后重跑 dw-model → dw-contract → dw-ddl/dw-codegen → dw-check",
        },
        { maxBytes: 8 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-reopen", def)
