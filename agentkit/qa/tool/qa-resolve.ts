/**
 * S2 指标锁定（qa-resolve）。
 *
 * 只读发布资产：指标口径以 Metric.payload 的 caliber/computation/timeBinding
 * 与 relations.sliceableBy 为准，禁止改写或编造。同名多口径 → 澄清；
 * 未登记/缺计算口径 → E_QA_METRIC_UNDEFINED，给替代指标与临时口径两条去向。
 */
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getAsset, semanticContext } from "../../shared/lib/ontology"
import { QA_ERROR, VERSION_EXPIRED_MESSAGE, isVersionGone } from "../lib/errors"
import { contractGaps, extractMetricContract } from "../lib/metric"
import { addWarnings, patchRun, readRun, recordEvidence, spendRunBudget } from "../lib/run"

const MAX_ASSETS = 10

const def = tool({
  description:
    "S2 指标锁定：按候选指标 assetId（或 metricCodes）读取发布资产，返回指标契约 MetricContract（口径原文、computation、timeBinding、"
    + "sourceTables/sourceFields、dimensionCodes）。口径文本禁止改写；同名多口径返回 E_QA_METRIC_CONFLICT 并列差异，"
    + "未登记/缺计算口径返回 E_QA_METRIC_UNDEFINED，需要用户选择替代指标或确认临时口径。",
  args: {
    runId: z.string().min(1).describe("qa-scope 返回的 runId"),
    assetIds: z
      .array(z.string().min(1))
      .max(MAX_ASSETS)
      .optional()
      .describe("qa-retrieve 候选中的指标 assetId（优先）；多指标会要求澄清"),
    metricCodes: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("已知 metricCode 时可直接按 code 读取（走 semantic/context）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const state = readRun(root, args.runId)
      if (!state) return toolFail(QA_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if ((args.assetIds?.length ?? 0) === 0 && (args.metricCodes?.length ?? 0) === 0) {
        return toolFail(QA_ERROR.INVALID_REQUEST, "请至少提供 assetIds 或 metricCodes 之一。", {
          expected: ["assetIds", "metricCodes"],
        })
      }

      const cost = spendRunBudget(root, args.runId, { calls: 1 }, "qa-resolve")
      if (!cost.ok) {
        return toolFail(QA_ERROR.BUDGET_EXCEEDED, "本次问数的工具调用预算已用尽，请汇总已完成结论或拆解问题。", {
          exceeded: cost.exceeded,
        })
      }

      const warnings: string[] = []
      const contracts = []
      const missing: Array<{ assetId: string; reason: string }> = []

      for (const assetId of [...new Set(args.assetIds ?? [])]) {
        const detail = await getAsset(assetId, state.publishVersion)
        if (detail.status !== "ok") {
          if (isVersionGone(detail.code)) {
            return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
          }
          missing.push({ assetId, reason: detail.message })
          continue
        }
        const contract = extractMetricContract(detail.data)
        if (!contract) {
          missing.push({ assetId, reason: `资产类型是 ${detail.data.entityType}，不是 Metric` })
          continue
        }
        contracts.push(contract)
      }

      if ((args.metricCodes?.length ?? 0) > 0) {
        const result = await semanticContext({
          publishVersion: state.publishVersion,
          metricCodes: args.metricCodes,
          include: ["metric"],
          limit: Math.max(args.metricCodes?.length ?? 1, 1),
        })
        if (result.status !== "ok") {
          if (isVersionGone(result.code)) {
            return toolFail(QA_ERROR.VERSION_EXPIRED, VERSION_EXPIRED_MESSAGE)
          }
          return toolFail(QA_ERROR.UPSTREAM, `读取 semantic/context 失败：${result.message}`, {
            retryable: result.retryable,
          })
        }
        contracts.push(...result.data.metrics)
        warnings.push(...(result.data.warnings ?? []))
      }

      const unique = new Map<string, (typeof contracts)[number]>()
      for (const contract of contracts) unique.set(contract.assetId, contract)
      const all = [...unique.values()]

      if (all.length === 0) {
        return toolFail(
          QA_ERROR.METRIC_UNDEFINED,
          "所选资产不是发布版内已登记的指标，或读取失败；不会编造口径。",
          {
            missing,
            options: [
              "改用 qa-retrieve 命中的已登记指标",
              "若确实需要按字段计算，请显式确认「临时口径」，答案会标注非登记口径",
            ],
          },
        )
      }

      const byCode = new Map<string, typeof all>()
      for (const contract of all) {
        const list = byCode.get(contract.metricCode) ?? []
        list.push(contract)
        byCode.set(contract.metricCode, list)
      }
      const conflicts = [...byCode.entries()]
        .filter(([, list]) => list.length > 1)
        .map(([metricCode, list]) => ({
          metricCode,
          candidates: list.map((item) => ({ assetId: item.assetId, name: item.name, caliber: item.caliber })),
        }))
      if (conflicts.length > 0) {
        return toolFail(
          QA_ERROR.METRIC_CONFLICT,
          "发布版内存在同名指标的多套口径，必须由用户选择，不能合并或改写口径。",
          { conflicts },
        )
      }

      if (all.length > 1) {
        return toolFail(
          QA_ERROR.AMBIGUOUS_TERM,
          `本次命中 ${all.length} 个不同指标，请先确认要查询的指标。`,
          {
            candidates: all.slice(0, 3).map((item) => ({
              assetId: item.assetId,
              metricCode: item.metricCode,
              name: item.name,
              caliber: item.caliber,
            })),
          },
        )
      }

      const contract = all[0]
      const gaps = contractGaps(contract)
      if (gaps.length > 0) {
        return toolFail(
          QA_ERROR.METRIC_UNDEFINED,
          `指标 ${contract.metricCode} 缺少可执行口径：${gaps.join("；")}。`,
          {
            metricAssetId: contract.assetId,
            gaps,
            options: ["改用已登记且口径完整的指标", "显式确认「临时口径」后再按字段计算"],
          },
        )
      }

      patchRun(root, args.runId, (current) =>
        addWarnings(
          {
            ...current,
            stage: "S2",
            metricAssetId: contract.assetId,
            metricContracts: { ...current.metricContracts, [contract.assetId]: contract },
          },
          warnings,
        ),
      )

      let evidencePath: string | null = null
      try {
        evidencePath = recordEvidence(
          root,
          args.runId,
          "metric-contract.json",
          { at: new Date().toISOString(), publishVersion: state.publishVersion, contract, warnings },
          "qa-resolve",
        )
      } catch (error) {
        warnings.push(`指标契约证据落盘失败：${error instanceof Error ? error.message : String(error)}`)
      }

      return toolOk(
        {
          runId: args.runId,
          metricAssetId: contract.assetId,
          contract,
          missing,
          warnings,
          evidencePath,
          next: "qa-reason（实体/关系/枚举值补全）→ qa-plan",
          note: "口径原文必须原样引用到答案；禁止改写或合并口径。",
        },
        { maxBytes: 24 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("qa", "qa-resolve", def)
