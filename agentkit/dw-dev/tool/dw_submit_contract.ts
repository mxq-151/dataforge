/**
 * dw_submit_contract：G3 契约落盘（设计文档 4.5.8 / 5.1）。
 * G3 冻结后拒绝写入，必须走 dw_state reopen；写入成功后登记 artifact 并回填 metrics/req_spec。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { writeTextAtomic } from "../../shared/lib/io"
import { CODES, contractPath, metricsPath, reqSpecPath } from "../lib/constants"
import {
  backfillMetrics,
  backfillReqSpec,
  contractSummary,
  readMetricsFile,
  readReqSpec,
  validateContract,
} from "../lib/contract"
import { readDelivery, validateDeliveryInContract } from "../lib/delivery"
import { ContractSchema } from "../lib/schema"
import { renderDocsForRun } from "../lib/docs"
import { getRun, isContractFrozen, registerArtifact } from "../lib/state"
import { snapshotBeforeWrite } from "../lib/revisions"
import { stringifyYaml } from "../lib/yaml"
import { fail, findingSummary, ok, requireArg, resolveRoot, verdictOf } from "../lib/toolkit"

export default tool({
  description:
    "提交 schema_contract.json：结构/命名/period/分区/审计/绑定/三方一致校验；G3 冻结后拒绝写入（走 reopen）；" +
    "成功后登记契约 artifact，可选机械回填 metrics/req_spec 的 FQN。",
  args: {
    runId: z.string(),
    content: z.string(),
    write: z.boolean().optional(),
    backfill: z.boolean().optional(),
    producedBy: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = requireArg(args.runId, "runId")
      if (args.write !== false && isContractFrozen(root, runId)) {
        return fail(Object.assign(new Error("契约已冻结（G3 passed），变更必须走 dw_state reopen 审批"), { code: CODES.REOPEN_REQUIRED }))
      }
      let raw: unknown
      try {
        raw = JSON.parse(args.content)
      } catch (error) {
        return fail(Object.assign(new Error(`契约不是合法 JSON：${(error as Error).message}`), { code: CODES.CONTRACT_SCHEMA }))
      }
      const parsed = ContractSchema.safeParse(raw)
      if (!parsed.success) {
        return ok({
          action: "submit_contract",
          passed: false,
          findings: parsed.error.issues.map((issue) => ({
            code: CODES.CONTRACT_SCHEMA,
            rule: `契约 ${issue.path.join(".")}`,
            msg: issue.message,
          })),
        })
      }
      const contract = parsed.data
      if (contract.run_id !== runId) {
        return ok({
          action: "submit_contract",
          passed: false,
          findings: [{ code: CODES.CONTRACT_SCHEMA, rule: "run_id", msg: `契约 run_id=${contract.run_id} 与请求 runId=${runId} 不一致` }],
        })
      }
      const metricsRead = readMetricsFile(metricsPath(root, runId))
      // G3 顺序：先用契约回填 metrics（内存），再按回填后的三方一致做门禁，最后一起落盘。
      const preBackfill = args.backfill && metricsRead.metrics
        ? backfillMetrics(metricsRead.metrics, contract)
        : null
      const findings = [
        ...metricsRead.findings,
        ...validateContract(contract, { metrics: preBackfill?.metrics ?? metricsRead.metrics, registryRoot: root }),
      ]
      if (preBackfill) findings.push(...preBackfill.findings)
      // 交付映射对账：短名/域码/分层未在契约中落地时给出 warning，便于 G3 当场修正。
      const run = getRun(root, runId)
      const loaded = readDelivery(root, run?.reqPath, run?.deliveryPath)
      findings.push(...loaded.findings)
      if (loaded.delivery) findings.push(...validateDeliveryInContract(contract, loaded.delivery))
      const passed = findings.every((finding) => finding.level !== "blocker")
      let path: string | null = null
      let artifact = null
      const backfilled: string[] = []
      const revisions: Array<{ kind: string; version: string; file: string }> = []
      let docsRender: {
        written: string[]
        chapters: Array<{ key: string; status: string; approvedAt: string | null }>
      } | null = null
      if (passed && args.write !== false) {
        path = contractPath(root, runId)
        const contractRevision = snapshotBeforeWrite(root, runId, "contract", path)
        if (contractRevision) revisions.push(contractRevision)
        writeTextAtomic(path, `${JSON.stringify(contract, null, 2)}\n`)
        artifact = registerArtifact(root, {
          runId,
          path: `${contractPath(root, runId).replace(`${root}/`, "")}`,
          kind: "contract",
          producedBy: args.producedBy ?? "dw-modeler",
        })
        if (args.backfill) {
          if (preBackfill) {
            const metricsFile = metricsPath(root, runId)
            const metricsRevision = snapshotBeforeWrite(root, runId, "metrics", metricsFile)
            if (metricsRevision) revisions.push(metricsRevision)
            writeTextAtomic(metricsFile, stringifyYaml(preBackfill.metrics))
            backfilled.push(metricsPath(root, runId).replace(`${root}/`, ""))
          }
          const reqFile = reqSpecPath(root, runId)
          if (fs.existsSync(reqFile)) {
            const reqRead = readReqSpec(reqFile)
            if (reqRead.reqSpec) {
              const result = backfillReqSpec(reqRead.reqSpec, contract)
              const reqRevision = snapshotBeforeWrite(root, runId, "req_spec", reqFile)
              if (reqRevision) revisions.push(reqRevision)
              writeTextAtomic(reqFile, stringifyYaml(result.spec))
              backfilled.push(reqFile.replace(`${root}/`, ""))
              findings.push(...result.findings)
            }
          }
        }
      }
      // 契约提交后立即渲染设计文档，让 G3.5 设计评审拿到与契约同步的 01/03 与章节索引。
      if (passed && args.write !== false) {
        try {
          const rendered = renderDocsForRun(root, runId)
          docsRender = {
            written: rendered.written,
            chapters: (rendered.chapters?.chapters ?? []).map((chapter) => ({
              key: chapter.key,
              status: chapter.status,
              approvedAt: chapter.approvedAt,
            })),
          }
        } catch (error) {
          // 渲染失败不阻断契约提交；G3.5 会因缺少章节索引/未批准而 fail-close。
          findings.push({
            level: "warning",
            code: CODES.DESIGN_REVIEW_INDEX,
            rule: "设计文档渲染",
            msg: `G3 契约提交后渲染失败：${(error as Error).message}`,
          })
        }
      }
      return ok({
        action: "submit_contract",
        passed: findings.every((finding) => finding.level !== "blocker"),
        verdict: verdictOf(findings),
        path,
        artifact,
        backfilled,
        revisions,
        docsRender,
        summary: contractSummary(contract),
        findings: findingSummary(findings, 50),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
