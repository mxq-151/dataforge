/** G4 DDL：只从冻结 contract 生成建表语句与 ddl-manifest。 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "../../shared/lib/opencode"
import { z } from "zod"
import { writeJsonAtomic, writeTextAtomic } from "../../shared/lib/io"
import { instrumentTool } from "../../shared/lib/events"
import { toolError, toolFail, toolOk } from "../../shared/lib/http"
import { ddlDir } from "../lib/constants"
import { mustBeFrozen } from "../lib/contract"
import { generateDdl, type Dialect } from "../lib/ddl"
import { DW_ERROR } from "../lib/errors"
import { patchRun, readRun, recordEvidence, setStage } from "../lib/run"

const def = tool({
  description:
    "G4 生成 DDL：由冻结 contract 的 targetTables 按方言模板生成建表语句，写 ddl/{table}.sql 与 ddl-manifest.json。"
    + "只允许模板生成；命名/类型/分区/生命周期与 contract 不一致由 dw-check 阻断。返回 files、manifestPath、warnings。",
  args: {
    runId: z.string().min(1),
    dialect: z.enum(["hive", "spark", "starrocks", "mysql"]).optional(),
    includeComments: z.boolean().optional().describe("是否保留列注释（默认 true）"),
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
      const dir = ddlDir(root, domain)
      fs.mkdirSync(dir, { recursive: true })
      const files = generateDdl(run.contract, {
        dialect: (args.dialect ?? run.contract.scope.targetEngine) as Dialect,
        root,
        dir,
        includeComments: args.includeComments !== false,
      })
      if (!files.length) return toolFail(DW_ERROR.DDL_DRIFT, "contract 没有 proposed 表，未生成 DDL")
      for (const file of files) writeTextAtomic(file.path, file.content)
      const manifestPath = path.join(dir, "ddl-manifest.json")
      writeJsonAtomic(manifestPath, {
        schemaVersion: "dw-ddl-manifest/1.0",
        contractId: run.contract.contractId,
        contractHash: run.contract.trace.contractHash,
        files: files.map((file) => ({ tableId: file.tableId, name: file.name, path: path.relative(root, file.path), hash: file.hash })),
      })
      patchRun(root, args.runId, (state) => setStage(state, "G4", "passed"))
      const evidencePath = recordEvidence(root, args.runId, "ddl.json", {
        files: files.map((file) => ({ tableId: file.tableId, path: path.relative(root, file.path), hash: file.hash })),
        manifestPath: path.relative(root, manifestPath),
      }, "dw-ddl")

      return toolOk(
        {
          runId: args.runId,
          files: files.map((file) => path.relative(root, file.path)),
          manifestPath: path.relative(root, manifestPath),
          warnings: [],
          evidencePath,
          next: "dw-codegen（生成 ETL 代码）",
        },
        { maxBytes: 16 * 1024 },
      )
    } catch (error) {
      return toolError(error)
    }
  },
})

export default instrumentTool("dw-dev", "dw-ddl", def)
