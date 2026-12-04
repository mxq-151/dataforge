/** G4 代码：只从冻结 contract 生成 ETL 程序与 codegen-manifest。 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { codeDir } from "../lib/constants"
import { mustBeFrozen } from "../lib/contract"
import { generateCode, type CodeEngine } from "../lib/codegen"
import { DW_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"

const def = tool({
  description:
    "G4 生成 ETL：由冻结 contract 的 tasks/columnMappings/joins 按模板生成 Spark SQL 或 PySpark 程序，"
    + "头部写入 @契约/@契约哈希/@需求/@需求条目/@数据源/@产出表；模板无法表达时报 gaps，不手写绕过。"
    + "返回 files、manifestPath、warnings、gaps。",
  args: {
    runId: z.string().min(1),
    engine: z.enum(["spark-sql", "pyspark"]).optional(),
    taskFilter: z.array(z.string()).optional().describe("可选任务 ID 列表"),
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
      const dir = codeDir(root, domain)
      fs.mkdirSync(dir, { recursive: true })
      const files = generateCode(run.contract, {
        engine: (args.engine ?? (run.contract.scope.targetEngine === "pyspark" ? "pyspark" : "spark-sql")) as CodeEngine,
        dir,
        taskFilter: args.taskFilter,
      })
      for (const file of files) writeTextAtomic(file.path, file.content)
      const manifestPath = path.join(dir, "codegen-manifest.json")
      writeJsonAtomic(manifestPath, {
        schemaVersion: "dw-codegen-manifest/1.0",
        contractId: run.contract.contractId,
        contractHash: run.contract.trace.contractHash,
        files: files.map((file) => ({ taskId: file.taskId, path: path.relative(root, file.path), hash: file.hash })),
      })
      patchRun(root, args.runId, (state) => setStage(state, "G4", "passed"))
      const evidencePath = recordEvidence(root, args.runId, "codegen.json", {
        files: files.map((file) => ({ taskId: file.taskId, path: path.relative(root, file.path), hash: file.hash })),
        manifestPath: path.relative(root, manifestPath),
      }, "dw-codegen")

      return toolOk(
        {
          runId: args.runId,
          files: files.map((file) => path.relative(root, file.path)),
          manifestPath: path.relative(root, manifestPath),
          warnings: [],
          gaps: run.contract.gaps,
          evidencePath,
          next: "dw-test / dw-check（静态测试与四向一致性）",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-codegen", def)
