/**
 * dw_python_check：Python/PySpark 语法与未定义变量（设计文档 v2.4 / R25）。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { checkPython, pythonAvailable } from "../lib/external"
import { fail, findingSummary, ok, resolveRoot } from "../lib/toolkit"

function listPython(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const output: string[] = []
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".py")) output.push(full)
    }
  }
  walk(dir)
  return output.sort()
}

export default tool({
  description:
    "Python 校验：py_compile 语法 + ast 保守未定义变量扫描；dataforge 内置解释器缺失时返回 unverified。" +
    "可校验单文件或目录下全部 .py。",
  args: {
    file: z.string().optional(),
    dir: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      if (!pythonAvailable()) {
        return ok({
          action: "python_check",
          verdict: "unverified",
          reason: "未找到 python3（可用 DATAFORGE_PYTHON 指定 dataforge 内置解释器）",
        })
      }
      const files = args.file ? [args.file] : listPython(args.dir ? path.resolve(root, args.dir) : path.join(root, "code"))
      const results = files.map((file) => {
        const relative = path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join("/") : file
        const result = checkPython(path.isAbsolute(file) ? file : path.join(root, file))
        return { file: relative, status: result.status, findings: findingSummary(result.findings, 20), output: result.output }
      })
      const findings = results.flatMap((result) => result.findings)
      return ok({
        action: "python_check",
        checked: results.length,
        passed: results.filter((result) => result.status === "pass").length,
        verdict: results.some((result) => result.status === "fail")
          ? "fail"
          : results.some((result) => result.status === "unverified") || results.length === 0
            ? "unverified"
            : "pass",
        results,
        findings,
      })
    } catch (error) {
      return fail(error)
    }
  },
})
