/**
 * 代码语法/构建验证：静态检查之外的可选运行证据。
 *
 * - Python：python3/python -m py_compile；解释器缺失为 unavailable，不冒充 passed。
 * - JVM：仅当工作区存在对应 mvnw/pom.xml 或 gradlew/build.gradle 时尝试 compile；
 *   构建工具缺失/依赖不可解析为 unavailable，由调用方决定是否阻断。
 * - SQL 由 code-check 的静态规则覆盖，不要求 JVM 构建。
 */
import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export type VerificationStatus = "passed" | "failed" | "unavailable" | "not-required"

export interface VerificationIssue {
  code: string
  severity: "error" | "warning"
  message: string
  status: VerificationStatus
  path?: string
}

export interface VerificationResult {
  status: VerificationStatus
  issues: VerificationIssue[]
  checks: Array<{ kind: string; command?: string; exitCode?: number; status: VerificationStatus }>
}

export type VerificationRunner = (command: string, args: string[], cwd: string, timeoutMs?: number) => Promise<{
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: NodeJS.ErrnoException
}>

const defaultRunner: VerificationRunner = run

function run(command: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<{
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: NodeJS.ErrnoException
}> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const spawnError = error && (error as NodeJS.ErrnoException).code === "ENOENT" ? error as NodeJS.ErrnoException : undefined
      resolve({
        exitCode: child.exitCode,
        stdout: String(stdout ?? "").slice(-6000),
        stderr: String(stderr ?? "").slice(-6000),
        timedOut: Boolean(error && (error as NodeJS.ErrnoException).killed),
        ...(spawnError ? { spawnError } : {}),
      })
    })
    child.stdin?.end()
  })
}

/**
 * 只报告测试是否存在于约定位置，绝不把“未执行”说成通过。
 * 未发现约定目录时返回 no-tests；发现测试目录但 code-check 不执行测试时返回 not-run。
 */
export function inspectProjectTests(workspace: string, files: string[]): {
  status: "no-tests" | "not-run"
  basis: string
} {
  const candidates = new Set<string>(["test", "tests", "src/test", "python/tests"])
  for (const file of files) {
    const normalized = file.replace(/\\/g, "/")
    const parts = normalized.split("/")
    if (parts[0] === "spark-app" || parts[0] === "flink-app") {
      candidates.add(`${parts[0]}/src/test`)
      candidates.add(`${parts[0]}/tests`)
    }
    if (parts[0] === "python") {
      candidates.add("python/test")
      candidates.add("python/tests")
      candidates.add(`${parts.slice(0, 2).join("/")}/tests`)
    }
    if (/\.(scala|java|kt)$/i.test(normalized)) candidates.add(path.posix.join(path.dirname(normalized), "../../src/test"))
  }
  const found = [...candidates].some(candidate => {
    try {
      return fs.statSync(path.resolve(workspace, candidate)).isDirectory()
    } catch {
      return false
    }
  })
  return found
    ? { status: "not-run", basis: "检测到约定测试目录，但 code-check 不执行项目测试；测试未运行" }
    : { status: "no-tests", basis: "未发现约定测试目录；这不是测试通过结论" }
}

export async function verifyCodeSyntax(input: {
  workspace: string
  files: string[]
  timeoutMs?: number
  runner?: VerificationRunner
}): Promise<VerificationResult> {
  const runCommand = input.runner ?? defaultRunner
  const python = input.files.filter((file) => file.endsWith(".py"))
  const jvm = input.files.filter((file) => /\.(scala|java|kt)$/i.test(file))
  const issues: VerificationIssue[] = []
  const checks: VerificationResult["checks"] = []
  if (python.length > 0) {
    const command = fs.existsSync("/usr/bin/python3") ? "python3" : "python"
    const result = await runCommand(command, ["-m", "py_compile", ...python], input.workspace, input.timeoutMs)
    if (result.spawnError) {
      checks.push({ kind: "python-syntax", command, status: "unavailable" })
      issues.push({
        code: "W_PYTHON_INTERPRETER_UNAVAILABLE", severity: "warning", status: "unavailable",
        message: "未找到 Python 解释器，Python 语法检查未执行；这不代表语法验证通过。",
      })
    } else if (result.timedOut || result.exitCode !== 0) {
      checks.push({ kind: "python-syntax", command, exitCode: result.exitCode ?? undefined, status: "failed" })
      issues.push({
        code: "E_PYTHON_SYNTAX", severity: "error", status: "failed",
        message: `Python 语法编译失败：${result.stderr || result.stdout || (result.timedOut ? "超时" : `exit=${result.exitCode}`)}`,
      })
    } else {
      checks.push({ kind: "python-syntax", command, exitCode: 0, status: "passed" })
    }
  }
  if (jvm.length > 0) {
    const hasMaven = fs.existsSync(path.join(input.workspace, "pom.xml")) ||
      fs.existsSync(path.join(input.workspace, "mvnw"))
    const hasGradle = fs.existsSync(path.join(input.workspace, "build.gradle")) ||
      fs.existsSync(path.join(input.workspace, "build.gradle.kts")) ||
      fs.existsSync(path.join(input.workspace, "gradlew"))
    if (!hasMaven && !hasGradle) {
      checks.push({ kind: "jvm-build", status: "unavailable" })
      issues.push({
        code: "W_JVM_BUILD_UNAVAILABLE", severity: "warning", status: "unavailable",
        message: "作业工程没有 pom.xml/build.gradle，未执行 JVM 编译；这不代表构建通过。",
      })
    } else {
      const command = hasMaven ? "mvn" : "gradle"
      const args = hasMaven ? ["-q", "-DskipTests", "compile"] : ["compileKotlin", "compileJava"]
      const result = await runCommand(command, args, input.workspace, input.timeoutMs)
      if (result.spawnError) {
        checks.push({ kind: "jvm-build", command, status: "unavailable" })
        issues.push({
          code: "W_JVM_BUILD_TOOL_UNAVAILABLE", severity: "warning", status: "unavailable",
          message: `未找到 ${command}，JVM 编译未执行；请在具备构建工具的环境补跑。`,
        })
      } else if (result.timedOut || result.exitCode !== 0) {
        checks.push({ kind: "jvm-build", command, exitCode: result.exitCode ?? undefined, status: "failed" })
        issues.push({
          code: "E_JVM_COMPILE", severity: "error", status: "failed",
          message: `JVM 编译失败：${result.stderr || result.stdout || (result.timedOut ? "超时" : `exit=${result.exitCode}`)}`,
        })
      } else {
        checks.push({ kind: "jvm-build", command, exitCode: 0, status: "passed" })
      }
    }
  }
  const status: VerificationStatus = issues.some((issue) => issue.severity === "error")
    ? "failed"
    : issues.some((issue) => issue.status === "unavailable") ? "unavailable" : checks.length > 0 ? "passed" : "not-required"
  return { status, issues, checks }
}
