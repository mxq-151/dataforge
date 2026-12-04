/** G5 静态测试：代码头/写入表/分区、DDL 可解析，并生成对账模板（不执行生产）。 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { ddlDir, testsDir } from "../lib/constants"
import { mustBeFrozen, physicalTable } from "../lib/contract"
import { parseCode } from "../lib/codegen"
import { parseDdl } from "../lib/ddl"
import { DW_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"

type Check = { name: string; status: "passed" | "failed" | "skipped"; detail?: string }

const def = tool({
  description:
    "G5 静态测试：检查每个任务代码头（@契约/@契约哈希/@需求/@需求条目）、写入表与分区过滤，DDL 是否可解析；"
    + "mode=reconcile-template 时生成源侧/目标侧汇总对账 SQL 模板（不执行生产）。返回 passed/failed/skipped 与 reportPath。",
  args: {
    runId: z.string().min(1),
    mode: z.enum(["static", "reconcile-template"]).optional(),
    sourceSample: z.string().optional().describe("可选源侧抽样条件（仅写入模板注释）"),
  },
  async execute(args, context) {
    try {
      const root = context.directory
      const run = readRun(root, args.runId)
      if (!run) return toolFail(DW_ERROR.RUN_NOT_FOUND, `未找到 run：${args.runId}`)
      if (!run.contract) return toolFail(DW_ERROR.INVALID_REQUEST, "run 缺少 contract")
      const frozen = mustBeFrozen(run.contract)
      if (frozen) return toolFail(frozen.code, frozen.message)
      const domain = run.requirement.domainCodes[0] ?? run.requirement.businessName
      const checks: Check[] = []
      const templates: string[] = []

      for (const task of run.contract.tasks) {
        const file = path.join(root, task.codePath)
        if (!fs.existsSync(file)) {
          checks.push({ name: `${task.taskId}:code-exists`, status: "failed", detail: task.codePath })
          continue
        }
        const parsed = parseCode(fs.readFileSync(file, "utf8"))
        const missing = ["契约", "契约哈希", "需求", "需求条目", "产出表"].filter((key) => !parsed.header[key])
        checks.push({
          name: `${task.taskId}:header`,
          status: missing.length ? "failed" : "passed",
          detail: missing.length ? `缺少 @${missing.join(", @")}` : undefined,
        })
        const expected = physicalTable(run.contract, task.writes[0] ?? "")
        checks.push({
          name: `${task.taskId}:write-table`,
          status: parsed.write === expected ? "passed" : "failed",
          detail: parsed.write === expected ? undefined : `${parsed.write} ≠ ${expected}`,
        })
        checks.push({
          name: `${task.taskId}:partition`,
          status: fs.readFileSync(file, "utf8").includes("${bizdate}") ? "passed" : "failed",
          detail: "缺少 ${bizdate} 分区过滤",
        })
        if (args.mode === "reconcile-template") {
          const target = physicalTable(run.contract, task.writes[0] ?? "")
          const source = task.reads[0] ? physicalTable(run.contract, task.reads[0]) : target
          const dir = testsDir(root, domain)
          fs.mkdirSync(dir, { recursive: true })
          const filePath = path.join(dir, `${task.jobName}.test.sql`)
          const sql = [
            `-- @task ${task.taskId}`,
            `-- @契约 ${run.contract.contractId} v${run.contract.contractVersion}`,
            `-- @对账模板：只读，不执行生产；sourceSample=${args.sourceSample ?? "-"}`,
            `SELECT COUNT(*) AS cnt FROM ${source} WHERE ${run.contract.scope.defaultPartition} = '\${bizdate}';`,
            `SELECT COUNT(*) AS cnt FROM ${target} WHERE ${run.contract.scope.defaultPartition} = '\${bizdate}';`,
          ].join("\n")
          writeTextAtomic(filePath, sql)
          templates.push(path.relative(root, filePath))
        }
      }
      for (const table of run.contract.targetTables.filter((item) => item.status === "proposed")) {
        const file = path.join(ddlDir(root, domain), `${table.name}.sql`)
        if (!fs.existsSync(file)) {
          checks.push({ name: `${table.name}:ddl-exists`, status: "failed" })
          continue
        }
        const parsed = parseDdl(fs.readFileSync(file, "utf8"))
        checks.push({ name: `${table.name}:ddl-parse`, status: parsed.ok ? "passed" : "failed", detail: parsed.ok ? undefined : parsed.message })
      }

      const passed = checks.filter((check) => check.status === "passed").length
      const failed = checks.filter((check) => check.status === "failed").length
      const skipped = checks.filter((check) => check.status === "skipped").length
      const reportPath = path.join(testsDir(root, domain), "test-report.json")
      fs.mkdirSync(path.dirname(reportPath), { recursive: true })
      writeJsonAtomic(reportPath, {
        schemaVersion: "dw-test-report/1.0",
        contractId: run.contract.contractId,
        contractHash: run.contract.trace.contractHash,
        mode: args.mode ?? "static",
        passed,
        failed,
        skipped,
        checks,
        templates,
        createdAt: new Date().toISOString(),
      })
      patchRun(root, args.runId, (state) => setStage(state, "G5", failed ? "failed" : "passed", `${passed} passed / ${failed} failed`))
      const evidencePath = recordEvidence(root, args.runId, "test-report.json", {
        passed,
        failed,
        skipped,
        checks,
        templates,
      }, "dw-test")

      const payload = {
        runId: args.runId,
        passed,
        failed,
        skipped,
        reportPath: path.relative(root, reportPath),
        templates,
        warnings: failed ? ["静态测试存在失败项，禁止 finalize。"] : [],
        evidencePath,
        next: "dw-check（四向一致性）",
      }
      if (failed) return toolFail(DW_ERROR.TEST_FAILED, `静态测试失败 ${failed} 项`, payload)
      return toolOk(payload, { maxBytes: 16 * 1024 })
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-test", def)
