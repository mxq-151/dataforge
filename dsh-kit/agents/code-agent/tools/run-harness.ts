/**
 * code-run-harness：受控执行 DataFrame 计划提取 harness。
 *
 * 只允许白名单构建命令（mvn/sbt/gradle/scala-cli/python/python3），无 shell
 * （execFile 数组传参，杜绝命令拼接）；cwd 锁定工作区；强制超时并 SIGKILL；
 * stdout/stderr 截尾返回。成功约定：harness 把计划报告写到 plans/plan-report.json
 * （契约见 lib/plan-contract.ts），随后用 code-plan-validate 校验。
 */
import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { successObjectSchema } from "../../../shared/lib/tool-output-contract"
import type { ToolDefinition } from "../../types"
import { toolFail, toolOk } from "../../../shared/lib/http"

const HARNESS_COMMANDS = new Set(["mvn", "sbt", "gradle", "scala-cli", "python", "python3"])

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const TAIL_CHARS = 10_000

function tail(text: string): string {
  const value = String(text ?? "")
  return value.length <= TAIL_CHARS ? value : `…[truncated]\n${value.slice(-TAIL_CHARS)}`
}

function execCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const timedOut = Boolean((error as (NodeJS.ErrnoException & { killed?: boolean }) | null)?.killed)
        resolve({
          exitCode: child.exitCode ?? (timedOut ? -1 : 1),
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut,
        })
      },
    )
    // 防 JSON 崩溃：stdin 关闭，harness 不应依赖交互输入。
    child.stdin?.end()
  })
}

export const runHarnessTool: ToolDefinition<
  { command: string; args?: string[]; timeoutMs?: number; planPath?: string },
  Record<string, unknown>
> = {
  name: "code-run-harness",
  description:
    "受控执行 DataFrame 计划提取 harness。命令白名单：mvn/sbt/gradle/scala-cli/python/python3（无 shell，数组传参）；cwd 锁定工作区，强制超时。约定：harness 把执行计划报告写 plans/plan-report.json，随后用 code-plan-validate 校验。",
  inputSchema: z.object({
    command: z.string().describe("构建命令，必须在白名单内"),
    args: z.array(z.string()).optional().describe("命令参数（如 test / run Main / -c 脚本）"),
    timeoutMs: z.number().int().optional().describe("超时毫秒；缺省 120000，上限 600000"),
    planPath: z.string().optional().describe("计划报告路径，缺省 plans/plan-report.json"),
  }),
  outputSchema: successObjectSchema({
    command: z.string(),
    exitCode: z.number(),
    planPath: z.string(),
    planReportFound: z.boolean(),
  }),
  async execute(args, ctx) {
    const command = args.command.trim()
    if (!HARNESS_COMMANDS.has(command)) {
      return toolFail(
        "E_HARNESS_COMMAND",
        `命令不在白名单：${command}；允许：${[...HARNESS_COMMANDS].sort().join(", ")}`,
        { command },
      )
    }
    const argList = (args.args ?? []).map((item) => String(item))
    if (argList.length > 64) {
      return toolFail("E_HARNESS_ARGS", `参数过多（${argList.length} > 64）`)
    }
    if (argList.some((item) => item.includes("\0"))) {
      return toolFail("E_HARNESS_ARGS", "参数包含非法字符")
    }
    const timeoutMs = Math.min(Math.max(args.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
    const cwd = ctx.workspace
    if (!fs.existsSync(cwd)) {
      return toolFail("E_HARNESS_CWD", `工作区不存在：${cwd}`)
    }
    const startedAt = Date.now()
    const result = await execCommand(command, argList, cwd, timeoutMs)
    const planPath = args.planPath ?? "plans/plan-report.json"
    const planReportFound = fs.existsSync(path.join(cwd, planPath))
    if (result.timedOut) {
      return toolFail(
        "E_HARNESS_TIMEOUT",
        `harness 执行超过 ${timeoutMs}ms 被终止；检查 build 入口是否包含 action/死循环`,
        { stdoutTail: tail(result.stdout), stderrTail: tail(result.stderr), durationMs: Date.now() - startedAt },
      )
    }
    if (result.exitCode !== 0) {
      return toolFail(
        "E_HARNESS_EXIT",
        `harness 非零退出（exit=${result.exitCode ?? "unknown"}），不能生成通过回执`,
        {
          exitCode: result.exitCode,
          stdoutTail: tail(result.stdout),
          stderrTail: tail(result.stderr),
          planReportFound,
          durationMs: Date.now() - startedAt,
        },
      )
    }
    return toolOk({
      command,
      args: argList,
      exitCode: result.exitCode,
      stdoutTail: tail(result.stdout),
      stderrTail: tail(result.stderr),
      durationMs: Date.now() - startedAt,
      planPath,
      planReportFound,
    })
  },
}
