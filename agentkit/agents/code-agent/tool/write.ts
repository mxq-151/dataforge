/**
 * code-write / code-check：白名单写入与自检。
 */
import { z } from "zod"
import type { ToolDefinition } from "../../types"
import { fileExists, readTextFile, writeTextFile } from "../../shared/lib/util"

export const WRITE_PREFIXES = ["sql/", "ddl/", "warehouse/", "src/", "scripts/", "etl/"]

export function assertWritable(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "")
  if (normalized.startsWith("/") || normalized.includes("..")) {
    throw Object.assign(new Error(`路径越界：${path}`), { code: "E_CODE_PATH" })
  }
  const allowed = WRITE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  if (!allowed) {
    throw Object.assign(new Error(`路径不在允许目录（${WRITE_PREFIXES.join(", ")}）：${path}`), {
      code: "E_CODE_PATH",
    })
  }
  return normalized
}

const FileSchema = z.object({ path: z.string().min(1), content: z.string() })

export const writeTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "code-write",
  description:
    "把生成的文件写入工作区。只允许 sql/、ddl/、warehouse/、src/、scripts/、etl/ 前缀；越界路径直接失败。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: z.any(),
  fatalCodes: ["E_CODE_PATH"],
  execute(args, ctx) {
    const files = args.files.map((file) => {
      const target = assertWritable(file.path)
      return writeTextFile(ctx.workspace, target, file.content)
    })
    return { files }
  },
}

export const checkTool: ToolDefinition<{ files: z.infer<typeof FileSchema>[] }, Record<string, unknown>> = {
  name: "code-check",
  description: "自检已写入文件：存在性、SQL 基本只读/危险语句检查、空文件检查。",
  inputSchema: z.object({ files: z.array(FileSchema).min(1) }),
  outputSchema: z.any(),
  execute(args, ctx) {
    const issues: Array<{ code: string; message: string; severity: string }> = []
    for (const file of args.files) {
      const target = assertWritable(file.path)
      if (!fileExists(ctx.workspace, target)) {
        issues.push({ code: "E_FILE_MISSING", message: `文件不存在：${target}`, severity: "error" })
        continue
      }
      const content = readTextFile(ctx.workspace, target)
      if (!content.trim()) {
        issues.push({ code: "E_FILE_EMPTY", message: `文件为空：${target}`, severity: "error" })
      }
      if (/\.sql$/i.test(target)) {
        if (!/\b(select|insert|create|with)\b/i.test(content)) {
          issues.push({ code: "E_SQL_NO_STATEMENT", message: `SQL 文件没有可识别语句：${target}`, severity: "error" })
        }
        if (/\b(drop\s+database|truncate\s+table)\b/i.test(content)) {
          issues.push({ code: "E_SQL_DANGEROUS", message: `SQL 含危险语句：${target}`, severity: "error" })
        }
      }
    }
    return { ok: !issues.some((issue) => issue.severity === "error"), issues }
  },
}
