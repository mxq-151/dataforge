/**
 * dw_jvm_check：Scala/Java 编译校验（设计文档 v2.4 / R25）。
 * mvn/JDK 缺失返回 unverified，降级为测试集群侧校验。
 */
import fs from "node:fs"
import path from "node:path"
import { tool } from "@opencode-ai/plugin"
import { z } from "zod"
import { checkJvm, jvmAvailable } from "../lib/external"
import { fail, findingSummary, ok, resolveRoot } from "../lib/toolkit"

function findModules(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const output: string[] = []
  const walk = (current: string) => {
    if (fs.existsSync(path.join(current, "pom.xml"))) output.push(current)
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== "target") walk(path.join(current, entry.name))
    }
  }
  walk(dir)
  return output.sort()
}

export default tool({
  description: "JVM 校验：对包含 pom.xml 的 maven 模块执行 mvn -q compile；mvn/JDK 缺失返回 unverified。",
  args: {
    moduleDir: z.string().optional(),
    dir: z.string().optional(),
  },
  async execute(args, context) {
    const root = resolveRoot(context)
    try {
      if (!jvmAvailable()) {
        return ok({
          action: "jvm_check",
          verdict: "unverified",
          reason: "未找到 mvn/JDK（可用 DATAFORGE_MVN 指定），JVM 编译校验交测试集群侧执行",
        })
      }
      const modules = args.moduleDir
        ? [path.resolve(root, args.moduleDir)]
        : findModules(args.dir ? path.resolve(root, args.dir) : path.join(root, "code"))
      if (modules.length === 0) {
        return ok({ action: "jvm_check", verdict: "unverified", reason: "没有找到包含 pom.xml 的模块" })
      }
      const results = modules.map((module) => {
        const result = checkJvm(module)
        return {
          module: path.relative(root, module).split(path.sep).join("/"),
          status: result.status,
          output: result.output,
          findings: findingSummary(result.findings, 20),
        }
      })
      return ok({
        action: "jvm_check",
        checked: results.length,
        verdict: results.some((result) => result.status === "fail")
          ? "fail"
          : results.some((result) => result.status === "unverified")
            ? "unverified"
            : "pass",
        results,
      })
    } catch (error) {
      return fail(error)
    }
  },
})
