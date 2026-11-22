/**
 * dw_contract：契约校验、期望产物、G3 机械回填、指标规范校验。
 * 契约写入与冻结不走本工具（见 dw_submit_contract / guard）。
 */
import fs from "node:fs"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { writeTextAtomic } from "../../shared/lib/io"
import { contractPath, metricsPath, reqSpecPath } from "../lib/constants"
import {
  backfillMetrics,
  backfillReqSpec,
  contractSummary,
  expectedArtifacts,
  loadContract,
  readMetricsFile,
  readReqSpec,
  validateContract,
  validateMetricsSpec,
} from "../lib/contract"
import { verifyContractSources } from "../lib/metadata"
import { readDelivery, validateDeliveryInContract } from "../lib/delivery"
import { assertMetricActive } from "../lib/registry"
import { getRun } from "../lib/state"
import { stringifyYaml } from "../lib/yaml"
import { fail, findingSummary, ok, requireArg, resolveRoot, verdictOf } from "../lib/toolkit"

const ACTIONS = ["validate", "metrics", "expected", "backfill", "summary"] as const

export default tool({
  description:
    "契约与指标校验：validate（结构/FQN/period/分区/审计/绑定/三方一致）、metrics（G2 指标规范+注册）、" +
    "expected（G4 期望产物）、backfill（G3 机械回填 metrics/req_spec）、summary。",
  args: {
    action: z.enum(ACTIONS),
    runId: z.string().optional(),
    contractPath: z.string().optional(),
    metricsPath: z.string().optional(),
    reqSpecPath: z.string().optional(),
    checkRegistry: z.boolean().optional(),
    checkSources: z.boolean().optional(),
    write: z.boolean().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      const runId = args.runId ?? ""
      const file = args.contractPath ?? (runId ? contractPath(root, runId) : "")
      const metricsFile = args.metricsPath ?? (runId ? metricsPath(root, runId) : "")
      const reqFile = args.reqSpecPath ?? (runId ? reqSpecPath(root, runId) : "")

      if (args.action === "summary") {
        const { contract, findings } = loadContract(root, runId)
        if (!contract) return ok({ action: "summary", passed: false, findings: findingSummary(findings) })
        return ok({ action: "summary", summary: contractSummary(contract) })
      }

      if (args.action === "metrics") {
        if (!metricsFile || !fs.existsSync(metricsFile)) return ok({ action: "metrics", passed: false, error: "metrics.yaml 不存在" })
        const { metrics, findings } = readMetricsFile(metricsFile)
        if (!metrics) return ok({ action: "metrics", passed: false, findings: findingSummary(findings) })
        const specFindings = validateMetricsSpec(metrics)
        const metricFindings = metrics.metrics.flatMap((metric) => assertMetricActive(root, metric.metric_code))
        const all = [...findings, ...specFindings, ...metricFindings]
        return ok({ action: "metrics", passed: all.every((item) => item.level !== "blocker"), verdict: verdictOf(all), findings: findingSummary(all) })
      }

      if (!file) throw new Error("缺少 contractPath 或 runId")
      const { contract, findings: readFindings } = loadContract(root, runId)
      if (!contract) return ok({ action: args.action, passed: false, findings: findingSummary(readFindings) })

      if (args.action === "expected") {
        const items = expectedArtifacts(contract)
        return ok({ action: "expected", count: items.length, items })
      }

      if (args.action === "backfill") {
        if (!metricsFile || !fs.existsSync(metricsFile)) throw new Error("metrics.yaml 不存在，无法回填")
        const metricsRead = readMetricsFile(metricsFile)
        if (!metricsRead.metrics) return ok({ action: "backfill", passed: false, findings: findingSummary(metricsRead.findings) })
        const backfilledMetrics = backfillMetrics(metricsRead.metrics, contract)
        const written: string[] = []
        if (args.write !== false) {
          writeTextAtomic(metricsFile, stringifyYaml(backfilledMetrics.metrics))
          written.push(metricsFile)
        }
        let reqFindings: typeof backfilledMetrics.findings = []
        if (reqFile && fs.existsSync(reqFile)) {
          const reqRead = readReqSpec(reqFile)
          if (reqRead.reqSpec) {
            const backfilled = backfillReqSpec(reqRead.reqSpec, contract)
            reqFindings = backfilled.findings
            if (args.write !== false) {
              writeTextAtomic(reqFile, stringifyYaml(backfilled.spec))
              written.push(reqFile)
            }
          }
        }
        const all = [...backfilledMetrics.findings, ...reqFindings]
        return ok({ action: "backfill", passed: all.every((item) => item.level !== "blocker"), written, findings: findingSummary(all) })
      }

      const metricsRead = metricsFile && fs.existsSync(metricsFile) ? readMetricsFile(metricsFile) : { metrics: null, findings: [] }
      const validation = validateContract(contract, {
        metrics: metricsRead.metrics,
        registryRoot: args.checkRegistry === false ? undefined : root,
        requireRegistry: args.checkRegistry !== false,
      })
      const all = [...readFindings, ...metricsRead.findings, ...validation]
      // 交付映射对账：短名/域码/分层是否在契约中落地；缺失只告警，不替代契约门禁。
      const run = runId ? getRun(root, runId) : null
      const loaded = readDelivery(root, run?.reqPath, run?.deliveryPath)
      all.push(...loaded.findings)
      if (loaded.delivery) all.push(...validateDeliveryInContract(contract, loaded.delivery))
      if (args.checkSources) {
        const sourceCheck = await verifyContractSources(contract)
        all.push(...sourceCheck.findings)
      }
      return ok({
        action: "validate",
        passed: all.every((item) => item.level !== "blocker"),
        verdict: verdictOf(all),
        summary: contractSummary(contract),
        findings: findingSummary(all, 50),
      })
    } catch (error) {
      return fail(error)
    }
  },
})
