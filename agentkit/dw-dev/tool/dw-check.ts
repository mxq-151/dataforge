/** G5 四向一致性：需求 ↔ 设计 ↔ 代码 ↔ 本体。 */
import fs from "node:fs"
import { loadRunSpec } from "../lib/handoff"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic } from "../../shared/lib/io"
import { insertRunEvent } from "../../shared/lib/runstore"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { getReasoningCapabilities, inferOntology } from "../../shared/lib/ontology"
import { runChecks } from "../lib/check"
import { ddlDir, dwEvidenceDir } from "../lib/constants"
import { DW_ERROR, blocker, warning, type DwIssue } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"
import type { RequirementSpec } from "../lib/types"

const def = tool({
  description:
    "G5 四向校验：contract schema/覆盖度/引用、DDL 反向解析、代码反向解析（表/列/公式/枚举/过滤）、"
    + "spec 条目覆盖与本体引用闭合（join 必须 RESOLVED）。无 blocker 才允许进入写回/finalize。"
    + "返回 pass、blockers、warnings、checks、reportPath。",
  args: {
    runId: z.string().min(1),
    checkGraph: z.boolean().optional(),
    checkReasoning: z.boolean().optional(),
    strict: z.boolean().optional(),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少 contract")
      const spec: RequirementSpec | null = loadRunSpec(root, run.sourceRunId, run.requirement.specArtifactId, run.requirement.specPath)
      if (!spec) {
        return toolFail(DW_ERROR.HANDOFF_SPEC_MISSING, "读取 req-doc spec 产物失败（SQLite kind=spec）；请重跑 req-doc")
      }

      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const ddlFiles = run.contract.targetTables
        .filter((table) => table.status === "proposed")
        .map((table) => {
          const file = path.join(ddlDir(root, domain), `${table.name}.sql`)
          return fs.existsSync(file) ? { tableId: table.tableId, content: fs.readFileSync(file, "utf8") } : null
        })
        .filter((file): file is { tableId: string; content: string } => Boolean(file))
      const codeFiles = run.contract.tasks
        .map((task) => {
          const file = path.join(root, task.codePath)
          return fs.existsSync(file) ? { taskId: task.taskId, content: fs.readFileSync(file, "utf8") } : null
        })
        .filter((file): file is { taskId: string; content: string } => Boolean(file))

      const ontologyIssues: DwIssue[] = []
      for (const join of run.contract.joins) {
        if (join.status !== "RESOLVED") {
          ontologyIssues.push(blocker(DW_ERROR.JOIN_UNRESOLVED, `join ${join.id} 未解析`, join.id))
        }
      }
      if (args.checkReasoning) {
        const caps = await getReasoningCapabilities()
        if (caps.status !== "ok") {
          ontologyIssues.push(warning(DW_ERROR.REASONING_UNAVAILABLE, `推理不可用：${caps.message}；引用闭合与 shape 检查仍阻断。`))
        } else if (!caps.data.intents.includes("constraint-closure")) {
          ontologyIssues.push(warning(DW_ERROR.REASONING_UNAVAILABLE, "推理后端未提供 constraint-closure；语义闭合降级为 warning。"))
        } else {
          const seeds = [
            ...run.contract.targetTables.map((table) => table.tableId),
            ...run.contract.metricBindings.map((binding) => binding.assetId),
          ]
          const inferred = await inferOntology({
            publishVersion: run.publishVersion,
            intent: "constraint-closure",
            seeds,
            depth: 1,
            limit: 200,
            minConfidence: 0.9,
          })
          if (inferred.status !== "ok") {
            ontologyIssues.push(warning(DW_ERROR.REASONING_UNAVAILABLE, `constraint-closure 调用失败：${inferred.message}`))
          } else {
            const fatal = new Set(["RDFS_DOMAIN", "RDFS_RANGE", "ENUM_NOT_MEMBER", "DANGLING_REFERENCE"])
            for (const inference of inferred.data.inferences ?? []) {
              if (fatal.has(inference.rule) && inference.confidence >= 0.9 && inference.origin === "rule") {
                ontologyIssues.push(
                  blocker(DW_ERROR.ONTOLOGY_SEMANTIC, `约束闭合失败（${inference.rule}）：${inference.explanation}`, inference.subject),
                )
              }
            }
            for (const seed of inferred.data.unknownSeeds ?? []) {
              ontologyIssues.push(warning(DW_ERROR.ONTOLOGY_SEMANTIC, `推理未知种子：${seed}`, seed))
            }
          }
        }
      }
      if (args.checkGraph) {
        // 图查询只作为补充：本版本以 contract 引用闭合 + join 状态为主。
        ontologyIssues.push(warning("E_GRAPH_SKIPPED", "graph/query 未在本版本执行；引用闭合由 contract 校验替代。"))
      }

      const result = runChecks({
        contract: run.contract,
        spec,
        ddlFiles,
        codeFiles,
        proposals: run.proposals,
        ontologyIssues,
        strict: args.strict,
      })
      const reportPath = path.join(dwEvidenceDir(root, args.runId), "check-report.json")
      fs.mkdirSync(path.dirname(reportPath), { recursive: true })
      const report = {
        schemaVersion: "dw-check-report/1.0",
        contractId: run.contract.contractId,
        contractHash: run.contract.trace.contractHash,
        pass: result.pass,
        checks: result.checks,
        blockers: result.blockers,
        warnings: result.warnings,
        createdAt: new Date().toISOString(),
      }
      writeJsonAtomic(reportPath, report)
      insertRunEvent(root, {
        runId: args.runId,
        kit: "dw-dev",
        type: result.pass ? "check.passed" : "check.failed",
        level: result.pass ? "info" : "error",
        detail: { blockers: result.blockers.length, warnings: result.warnings.length },
      })
      patchRun(root, args.runId, (state) => {
        const next = setStage(state, "G5", result.pass ? "passed" : "failed", `${result.blockers.length} blockers / ${result.warnings.length} warnings`)
        return {
          ...next,
          warnings: [...new Set([...state.warnings, ...result.warnings.map((issue) => issue.message)])],
          blockers: [...new Set([...state.blockers, ...result.blockers.map((issue) => issue.message)])],
        }
      })
      recordEvidence(root, args.runId, "check-report.json", report, "dw-check")

      const payload = {
        runId: args.runId,
        pass: result.pass,
        blockers: result.blockers,
        warnings: result.warnings.map((issue) => ({ code: issue.code, message: issue.message, ref: issue.ref })),
        checks: result.checks,
        reportPath: path.relative(root, reportPath),
        next: result.pass ? "dw-writeback-plan（可选写回）" : "回到 G2/G4 修复后重跑 dw-check",
      }
      if (!result.pass) return toolFail(result.blockers[0]?.code ?? DW_ERROR.TEST_FAILED, "四向一致性存在 blocker，禁止 finalize。", payload)
      return toolOk(payload, { maxBytes: 24 * 1024 })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-check", def)
