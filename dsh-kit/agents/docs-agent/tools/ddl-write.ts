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
import { successObjectSchema, ToolFileSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolContext, ToolDefinition } from "../../types"
import { readTextFile, writeTextFile } from "../../../shared/lib/util"
import { toolFail } from "../../../shared/lib/http"
import { codeHeaderIssues, resolveDdlPath } from "../../../shared/code-artifact/code-structure"
import { assertDocumentPath } from "./write"
import { validateDocument } from "./validate"

const FileSchema = z.object({ path: z.string().min(1), content: z.string().min(1) })

/** 指标编码形态：大写字母开头、至少两段下划线分隔。M001 这类无下划线编码不参与校验。 */
const METRIC_CODE_SHAPE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

/**
 * DDL 注释里引用的指标编码必须来自第 5 章指标表。
 * 只检查与第 5 章编码同前缀的 token，避免把表名/字段名等大写标识误判为指标编码。
 */
function metricCodeIssues(content: string, metricCodes: string[]): string[] {
  const known = new Set(metricCodes.filter((code) => METRIC_CODE_SHAPE.test(code)))
  if (known.size === 0) return []
  const prefixes = new Set([...known].map((code) => code.split("_").slice(0, 2).join("_")))
  const comments = [
    ...content.split(/\r?\n/).filter((line) => line.trim().startsWith("--")),
    ...[...content.matchAll(/COMMENT\s+'([^']*)'/gi)].map((match) => match[1]),
  ].join("\n")
  const unknown = new Set<string>()
  for (const match of comments.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) {
    const token = match[0]
    if (known.has(token)) continue
    if ([...prefixes].some((prefix) => token.startsWith(`${prefix}_`))) unknown.add(token)
  }
  return [...unknown]
}

function documentPathOf(ctx: ToolContext): string | undefined {
  const input = (ctx.input ?? {}) as Record<string, unknown>
  const candidate =
    (typeof ctx.guardFacts?.docPath === "string" ? ctx.guardFacts.docPath : undefined) ??
    (typeof input.artifactPath === "string" ? input.artifactPath : undefined) ??
    (typeof input.docPath === "string" ? input.docPath : undefined)
  if (!candidate) return undefined
  try {
    return assertDocumentPath(candidate)
  } catch {
    return undefined
  }
}

export const ddlWriteTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "ddl-write",
  description:
    "把数仓设计的 DDL 脚本写入工作区 ddls/<engine>/（engine 为小写标识：hive、doris、starrocks…）。路径与代码头四字段（@datasource/@engine/@upstream/@params）不符合规范直接失败；注释中引用了第 5 章指标表之外的指标编码也会失败。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: successObjectSchema({ ddls: z.array(ToolFileSchema.extend({ engine: z.string() })) }),
  fatalCodes: ["E_CODE_PATH"],
  execute(args, ctx) {
    const docPath = documentPathOf(ctx)
    let metricCodes: string[] = []
    if (docPath) {
      try {
        metricCodes = validateDocument(readTextFile(ctx.workspace, docPath)).metricCodes
      } catch {
        // 文档不可读时不做指标编码校验，避免把读取失败误报成 DDL 错误。
        metricCodes = []
      }
    }
    const ddls: Array<{ path: string; engine: string; hash: string; bytes: number }> = []
    // 先整体校验再落盘，避免批量提交时前面的文件已写入、后面文件才报错。
    const prepared: Array<{ normalized: string; engine: string; content: string }> = []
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
      const unknownCodes = metricCodeIssues(file.content, metricCodes)
      if (unknownCodes.length > 0) {
        return toolFail(
          "E_DDL_METRIC_CODE",
          `DDL 注释中的指标编码不在第 5 章指标表中：${unknownCodes.join(", ")}；请逐字引用第 5 章指标编码`,
          { path: info.normalized, unknownCodes },
        )
      }
      prepared.push({ normalized: info.normalized, engine: info.engine, content: file.content })
    }
    for (const { normalized, engine, content } of prepared) {
      const written = writeTextFile(ctx.workspace, normalized, content)
      ddls.push({ path: written.path, engine, hash: written.hash, bytes: written.bytes })
    }
    return { ddls }
  },
}
