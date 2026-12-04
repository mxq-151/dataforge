/** G3 冻结：schema / 覆盖度 / 引用闭合 / ruleId 校验后写 dw-contract.json。 */
import fs from "node:fs"
import { loadRunSpec } from "../lib/handoff"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertRunEvent } from "../../shared/lib/runstore"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { contractPath } from "../lib/constants"
import { coverageOf, freezeContract, validateContract, verifyContractHash } from "../lib/contract"
import { DW_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"
import type { RequirementSpec } from "../lib/types"

const def = tool({
  description:
    "G3 冻结：合并 model 后做 schema、需求覆盖度 100%、引用闭合与 ruleId 绑定校验；通过则计算 contractHash 并冻结。"
    + "已冻结契约拒绝直接修改（E_CONTRACT_FROZEN_EDIT），必须先 dw-reopen。返回 contractPath、contractVersion、contractHash、coverage、issues。",
  args: {
    runId: z.string().min(1),
    mode: z.enum(["freeze", "update"]).optional().describe("默认 freeze；update 仅在未冻结时允许"),
    expectedContractHash: z.string().optional().describe("可选 CAS：当前 contractHash 必须一致"),
    force: z.boolean().optional().describe("保留参数；冻结校验不允许强制跳过 blocker"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少 contract：请先 dw-model")
      const contract = run.contract
      const mode = args.mode ?? "freeze"

      if (contract.status === "frozen") {
        return toolFail(DW_ERROR.CONTRACT_FROZEN_EDIT, "contract 已冻结；结构变更必须先 dw-reopen 升版本。", {
          contractHash: contract.trace.contractHash,
        })
      }
      if (args.expectedContractHash && contract.trace.contractHash && args.expectedContractHash !== contract.trace.contractHash) {
        return toolFail(DW_ERROR.CONTRACT_FROZEN_EDIT, "expectedContractHash 与当前 contractHash 不一致（CAS 失败）")
      }
      const spec: RequirementSpec | null = loadRunSpec(root, run.sourceRunId, run.requirement.specArtifactId, run.requirement.specPath)
      if (!spec) {
        return toolFail(DW_ERROR.HANDOFF_SPEC_MISSING, "读取 req-doc spec 产物失败（SQLite kind=spec）；请重跑 req-doc")
      }

      const validated = validateContract(contract, spec)
      const blockers = validated.issues.filter((issue) => issue.severity === "blocker")
      if (blockers.length) {
        patchRun(root, args.runId, (state) => setStage(state, "G3", "failed", `${blockers.length} blockers`))
        return toolFail(blockers[0].code, "契约校验未通过，禁止冻结。", {
          issues: blockers,
          coverage: validated.coverage,
        })
      }

      const nextVersion = mode === "update" ? contract.contractVersion + 1 : contract.contractVersion
      const frozen = freezeContract({ ...contract, contractVersion: nextVersion })
      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const target = contractPath(root, domain)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      writeJsonAtomic(target, frozen)
      const coverage = coverageOf(spec, frozen)
      patchRun(root, args.runId, (state) => {
        const next = setStage(
          {
            ...state,
            contract: frozen,
            contractPath: target,
            contractVersion: frozen.contractVersion,
            contractHash: frozen.trace.contractHash,
            contractStatus: "frozen",
            reopenPending: false,
          },
          "G3",
          "passed",
        )
        return { ...next, warnings: [...new Set([...state.warnings, ...validated.issues.filter((issue) => issue.severity === "warning").map((issue) => issue.message)])] }
      })
      insertRunEvent(root, {
        runId: args.runId,
        kit: "dw-dev",
        type: "contract.frozen",
        detail: { contractId: frozen.contractId, contractVersion: frozen.contractVersion, contractHash: frozen.trace.contractHash },
      })
      const evidencePath = recordEvidence(root, args.runId, "contract.json", {
        contractPath: target,
        contractVersion: frozen.contractVersion,
        contractHash: frozen.trace.contractHash,
        hashVerified: verifyContractHash(frozen),
        coverage,
        issues: validated.issues,
      }, "dw-contract")

      return toolOk(
        {
          runId: args.runId,
          contractPath: target,
          contractVersion: frozen.contractVersion,
          contractHash: frozen.trace.contractHash,
          status: frozen.status,
          coverage,
          issues: validated.issues,
          evidencePath,
          next: "dw-ddl / dw-codegen（由 contract 生成产物）",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-contract", def)
