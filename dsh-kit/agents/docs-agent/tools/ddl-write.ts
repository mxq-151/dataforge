/**
 * ddl-write：数仓设计子 agent（data-designer）把 DDL 脚本写入 ddls/<engine>/。
 *
 * 结构规范与 code-agent 共用（lib/code-structure.ts）：
 * - 路径必须为 ddls/<engine>/<name>.sql（engine 为小写标识：hive/doris/starrocks…）；
 * - 代码头四字段（@datasource/@engine/@upstream/@params）缺一即失败——
 *   失败以 toolFail 返回（ok=false），子 agent 在 work 阶段修复后重写；
 * - 目录 engine（数据库方言）与代码头 @engine（执行引擎）是两个概念，不交叉校验。
 *
 * 写入结果 {ddls: [{path, engine, hash, bytes}]} 会被 data-designer 带进
 * finalize，经父编排器 observe 进入 facts（facts.ddls），并随 docs-finalize
 * 输出——下游 code-agent 交接时可拿到 DDL 清单。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { writeTextFile } from "../../../shared/lib/util"
import { toolFail } from "../../../shared/lib/http"
import { codeHeaderIssues, resolveDdlPath } from "../../code-agent/lib/code-structure"

const FileSchema = z.object({ path: z.string().min(1), content: z.string().min(1) })

export const ddlWriteTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "ddl-write",
  description:
    "把数仓设计的 DDL 脚本写入工作区 ddls/<engine>/（engine 为小写标识：hive、doris、starrocks…）。路径与代码头四字段（@datasource/@engine/@upstream/@params）不符合规范直接失败。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: z.any(),
  fatalCodes: ["E_CODE_PATH"],
  execute(args, ctx) {
    const ddls: Array<{ path: string; engine: string; hash: string; bytes: number }> = []
    for (const file of args.files) {
      const info = resolveDdlPath(file.path)
      if (!info || !info.engine) {
        return toolFail(
          "E_CODE_PATH",
          `DDL 路径不合法：${file.path}；必须为 ddls/<engine>/<name>.sql（engine 为小写标识，如 hive/doris）`,
          { path: file.path },
        )
      }
      const headerProblems = codeHeaderIssues(info.normalized, file.content)
      if (headerProblems.length > 0) {
        return toolFail(
          "E_CODE_HEADER",
          `DDL 代码头不符合约定：${headerProblems.map((issue) => `${issue.code}:${issue.message}`).join("；")}`,
          { path: info.normalized, issues: headerProblems },
        )
      }
      const written = writeTextFile(ctx.workspace, info.normalized, file.content)
      ddls.push({ path: written.path, engine: info.engine, hash: written.hash, bytes: written.bytes })
    }
    return { ddls }
  },
}
