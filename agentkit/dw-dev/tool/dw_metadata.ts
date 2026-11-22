/**
 * dw_metadata：只读元数据查询与 catalog 映射（设计文档 3.1A / 5.1 / 7-4）。
 */
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { contractPath } from "../lib/constants"
import { loadContract } from "../lib/contract"
import {
  datasourceOf,
  engineOf,
  fetchTableColumns,
  fetchTableDetail,
  fetchTables,
  probeMetadata,
  replicaOf,
  verifyContractSources,
} from "../lib/metadata"
import { fail, findingSummary, ok, requireArg, resolveRoot } from "../lib/toolkit"

const ACTIONS = ["probe", "columns", "detail", "tables", "engine", "verify_sources"] as const

export default tool({
  description:
    "元数据只读通道：probe 可用性、columns/detail 查真实字段、tables 列表、engine/datasource 由 catalog 映射推导、" +
    "verify_sources 校验契约 sources 是否存在。不可达/无权限返回 unverified 状态码，不伪造结果。",
  args: {
    action: z.enum(ACTIONS),
    databaseName: z.string().optional(),
    tableName: z.string().optional(),
    fqn: z.string().optional(),
    datasourceId: z.string().optional(),
    runId: z.string().optional(),
    contractPath: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      switch (args.action) {
        case "probe": {
          const probe = await probeMetadata()
          return ok({ action: "probe", ...probe })
        }
        case "columns": {
          const result = await fetchTableColumns(requireArg(args.databaseName, "databaseName"), requireArg(args.tableName, "tableName"))
          return ok({ action: "columns", status: result.status, columns: result.data ?? [], error: result.error })
        }
        case "detail": {
          const result = await fetchTableDetail(requireArg(args.databaseName, "databaseName"), requireArg(args.tableName, "tableName"))
          return ok({ action: "detail", status: result.status, detail: result.data ?? null, error: result.error })
        }
        case "tables": {
          const result = await fetchTables({ datasourceId: args.datasourceId, databaseName: args.databaseName, tableName: args.tableName })
          return ok({ action: "tables", status: result.status, data: result.data ?? null, error: result.error })
        }
        case "engine": {
          const fqn = requireArg(args.fqn, "fqn")
          return ok({ action: "engine", fqn, engine: engineOf(fqn), datasource: datasourceOf(fqn), replica: replicaOf(fqn) })
        }
        case "verify_sources": {
          const runId = args.runId ?? ""
          const contractFile = args.contractPath ?? (runId ? contractPath(root, runId) : "")
          const { contract, findings } = loadContract(root, runId)
          if (!contract) return ok({ action: "verify_sources", passed: false, findings: findingSummary(findings) })
          void contractFile
          const result = await verifyContractSources(contract)
          return ok({
            action: "verify_sources",
            verdict: result.result.unverified.length > 0 ? "unverified" : result.result.missing.length > 0 ? "fail" : "pass",
            result: result.result,
            findings: findingSummary(result.findings, 30),
          })
        }
      }
    } catch (error) {
      return fail(error)
    }
    return fail(new Error("未知 action"))
  },
})
