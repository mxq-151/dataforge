/**
 * G2：本体发布版 → 交付契约 `contracts/{domain}/contract.json`。
 *
 * 契约是 DDL / ETL / 设计文档的唯一输入；G3 通过后 guard 会冻结这一层。
 */
import { tool } from "@opencode-ai/plugin"
import { instrumentTool } from "../../shared/lib/events"
import { z } from "zod"
import path from "node:path"
import fs from "node:fs"
import { nowIso, writeJsonAtomic } from "../../shared/lib/io"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { contractPath } from "../lib/constants"
import { datasetBlockers, datasetWarnings, domainOf, loadFromRun } from "../lib/access"
import { buildContract } from "../lib/contract"
import { evidenceDir, getRun, isFrozen, setStage, updateRun } from "../lib/state"

const def = tool({
  description:
    "G2：把主题域本体投影成交付契约（表/字段、指标计算契约、交付对象、质量、验收、待确认问题与缺口），写入 contracts/{domain}/contract.json。",
  args: {
    runId: z.string().min(1).describe("dw-dataset 返回的 runId"),
    dryRun: z.boolean().optional().describe("只预览契约与缺口，不落盘、不改 stage"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = getRun(root, args.runId)
      if (!run) return toolFail("E_RUN_NOT_FOUND", `未找到 run：${args.runId}`)
      if (isFrozen(run)) {
        return toolFail(
          "E_CONTRACT_FROZEN",
          `run ${run.runId} 的 G3 已通过，契约已冻结；如需重建请先 dw-reopen --approver <name> --reason "..."`,
        )
      }
      const loaded = await loadFromRun(root, run)
      if (!loaded.ok) return loaded.failure
      const dataset = loaded.dataset
      const domain = domainOf(dataset, run.domainCode)
      if (!domain) {
        return toolFail("E_DOMAIN_NOT_FOUND", `主题域 ${run.domainCode} 不在发布版 v${dataset.publishVersion} 中`)
      }

      const contract = buildContract(dataset, domain, run.dirName)
      const blocking = contract.gaps.filter((gap) => gap.blocking)
      const warnings = [...datasetWarnings(dataset), ...contract.gaps.filter((gap) => !gap.blocking).map((gap) => `${gap.code}: ${gap.question}`)]
      const blockingQuestions = contract.questions.filter((question) => question.blocking)
      const target = contractPath(root, run.dirName)

      if (args.dryRun === true) {
        return toolOk({
          dryRun: true,
          runId: run.runId,
          contractPath: target,
          contract,
          counts: {
            tables: contract.tables.length,
            fields: contract.tables.reduce((sum, table) => sum + table.fields.length, 0),
            metrics: contract.metrics.length,
            deliveryObjects: contract.deliveryObjects.length,
            qualityRules: contract.qualityRules.length,
            acceptance: contract.acceptance.length,
            questions: contract.questions.length,
            gaps: contract.gaps.length,
          },
          blockingGaps: blocking,
          blockingQuestions,
          warnings,
        })
      }

      fs.mkdirSync(path.dirname(target), { recursive: true })
      writeJsonAtomic(target, contract)
      const summaryPath = path.join(evidenceDir(root, run.runId), "contract.json")
      writeJsonAtomic(summaryPath, {
        at: nowIso(),
        runId: run.runId,
        contractPath: target,
        dataset: {
          publishVersion: dataset.publishVersion,
          contentHash: dataset.contentHash,
          status: dataset.status,
          integrity: dataset.integrity,
          gating: dataset.gating,
        },
        blockingGaps: blocking,
        warnings,
      })
      updateRun(root, run.runId, (next) => {
        next.artifacts.contractPath = target
      })
      setStage(root, run.runId, "G1", "passed", `发布版 v${dataset.publishVersion} 装载成功`)
      if (blocking.length > 0) {
        setStage(
          root,
          run.runId,
          "G2",
          "failed",
          `${blocking.length} 个阻断缺口`,
          blocking.map((gap) => `${gap.code}: ${gap.question}`),
        )
      } else {
        setStage(root, run.runId, "G2", "passed", "契约结构完整，无阻断缺口")
      }
      setStage(
        root,
        run.runId,
        "G3",
        "pending",
        "契约已更新，需重新运行 dw-check",
      )

      return toolOk({
        runId: run.runId,
        contractPath: target,
        contract,
        counts: {
          tables: contract.tables.length,
          fields: contract.tables.reduce((sum, table) => sum + table.fields.length, 0),
          metrics: contract.metrics.length,
          deliveryObjects: contract.deliveryObjects.length,
          qualityRules: contract.qualityRules.length,
          acceptance: contract.acceptance.length,
          questions: contract.questions.length,
          gaps: contract.gaps.length,
        },
        blockingGaps: blocking,
        blockingQuestions,
        datasetBlockers: datasetBlockers(dataset),
        warnings,
        next: blocking.length > 0 ? "先补齐阻断缺口（回到本体生成或由用户确认），再继续 dw-ddl" : "dw-ddl",
      })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-contract", def)
