/**
 * 被校验语言的运行时检查（设计文档 v2.4 / R25）。
 *
 * - Python：dataforge 基于 Theia，内置 Python 解释器；用 compile() 做语法检查，
 *   再用 ast 做一次保守的未定义变量扫描（未定义变量只给 warning，避免作用域误报）。
 * - JVM：mvn compile 需要运行环境提供 JDK/maven；缺失时返回 unverified，
 *   文档要求该项降级为测试集群侧校验，不阻塞本地判定。
 */
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { CODES, LIMITS } from "./constants"
import type { Finding } from "./schema"

export type RuntimeStatus = "pass" | "fail" | "unverified"
export type RuntimeResult = {
  status: RuntimeStatus
  tool: string
  command?: string
  output?: string
  findings: Finding[]
}

function run(command: string, args: string[], options: { cwd?: string; timeoutMs?: number } = {}): { ok: boolean; output: string; missing: boolean } {
  try {
    const output = execFileSync(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? LIMITS.apiTimeoutMs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    })
    return { ok: true, output, missing: false }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (err.code === "ENOENT") return { ok: false, output: "", missing: true }
    return { ok: false, output: `${err.stdout ?? ""}${err.stderr ?? ""}` || err.message, missing: false }
  }
}

const PYTHON_UNDEFINED_SCRIPT = `
import ast, builtins, sys
source = open(sys.argv[1], encoding="utf-8").read()
tree = ast.parse(source)
defined = set(dir(builtins)) | {"__name__", "__file__"}
for node in ast.walk(tree):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        defined.add(node.name)
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            args = node.args
            for arg in list(args.args) + list(args.kwonlyargs) + list(getattr(args, "posonlyargs", [])):
                defined.add(arg.arg)
            if args.vararg: defined.add(args.vararg.arg)
            if args.kwarg: defined.add(args.kwarg.arg)
    elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        defined.add(node.id)
    elif isinstance(node, (ast.Import, ast.ImportFrom)):
        for alias in node.names:
            defined.add((alias.asname or alias.name).split(".")[0])
missing = sorted({n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id not in defined})
print("\\n".join(missing))
`

/** Python 语法 + 未定义变量（python3/py 由 DATAFORGE_PYTHON 覆盖）。 */
export function checkPython(file: string): RuntimeResult {
  const absolute = path.resolve(file)
  if (!fs.existsSync(absolute)) {
    return {
      status: "fail",
      tool: "python",
      findings: [{ level: "blocker", code: CODES.RUNTIME_FAILED, rule: "Python 文件", msg: `文件不存在：${file}` }],
    }
  }
  const python = process.env.DATAFORGE_PYTHON?.trim() || "python3"
  const syntax = run(python, ["-c", "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec')", absolute], {
    timeoutMs: 30_000,
  })
  if (syntax.missing) {
    return {
      status: "unverified",
      tool: python,
      findings: [
        {
          level: "warning",
          code: CODES.RUNTIME_UNAVAILABLE,
          rule: "Python 解释器",
          msg: `未找到 ${python}（dataforge 内置解释器未注入），Python 语法校验降级为 unverified`,
        },
      ],
    }
  }
  if (!syntax.ok) {
    return {
      status: "fail",
      tool: python,
      command: `${python} -c compile(...)`,
      output: syntax.output.slice(0, 4000),
      findings: [
        {
          level: "blocker",
          code: CODES.RUNTIME_FAILED,
          rule: "py_compile",
          msg: `Python 语法错误：${syntax.output.split("\n").filter(Boolean).slice(-3).join(" | ")}`,
        },
      ],
    }
  }

  const findings: Finding[] = []
  const undefined = run(python, ["-c", PYTHON_UNDEFINED_SCRIPT, absolute], { timeoutMs: 30_000 })
  if (undefined.ok) {
    const names = undefined.output.split("\n").map((item) => item.trim()).filter(Boolean)
    for (const name of names.slice(0, 20)) {
      findings.push({
        level: "warning",
        code: CODES.RUNTIME_UNVERIFIED,
        rule: "ast 未定义变量",
        msg: `${file} 引用了可能未定义的名称 ${name}（ast 静态扫描，非权威）`,
      })
    }
  }
  return { status: "pass", tool: python, output: "py_compile 通过", findings }
}

/** JVM 编译（mvn compile）；maven/JDK 缺失时 unverified。 */
export function checkJvm(moduleDir: string, timeoutMs = 300_000): RuntimeResult {
  const absolute = path.resolve(moduleDir)
  const pom = path.join(absolute, "pom.xml")
  if (!fs.existsSync(pom)) {
    return {
      status: "unverified",
      tool: "mvn",
      findings: [
        {
          level: "warning",
          code: CODES.RUNTIME_UNAVAILABLE,
          rule: "pom.xml",
          msg: `${moduleDir} 下没有 pom.xml，无法执行 mvn compile`,
        },
      ],
    }
  }
  const mvn = process.env.DATAFORGE_MVN?.trim() || "mvn"
  const result = run(mvn, ["-q", "-DskipTests", "compile"], { cwd: absolute, timeoutMs })
  if (result.missing) {
    return {
      status: "unverified",
      tool: mvn,
      findings: [
        {
          level: "warning",
          code: CODES.RUNTIME_UNAVAILABLE,
          rule: "maven",
          msg: `未找到 ${mvn}（需要 JDK/maven），JVM 编译校验交测试集群侧执行`,
        },
      ],
    }
  }
  if (!result.ok) {
    return {
      status: "fail",
      tool: mvn,
      command: `${mvn} -q -DskipTests compile`,
      output: result.output.slice(0, 4000),
      findings: [
        {
          level: "blocker",
          code: CODES.RUNTIME_FAILED,
          rule: "mvn compile",
          msg: `JVM 编译失败：${result.output.split("\n").filter(Boolean).slice(-3).join(" | ")}`,
        },
      ],
    }
  }
  return { status: "pass", tool: mvn, output: "mvn compile 通过", findings: [] }
}

export function pythonAvailable(): boolean {
  const python = process.env.DATAFORGE_PYTHON?.trim() || "python3"
  return !run(python, ["--version"], { timeoutMs: 5_000 }).missing
}

export function jvmAvailable(): boolean {
  const mvn = process.env.DATAFORGE_MVN?.trim() || "mvn"
  return !run(mvn, ["-version"], { timeoutMs: 10_000 }).missing
}
