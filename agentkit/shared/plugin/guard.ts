/**
 * 统一读写闸（四套 agentkit 共用，构建时写入每套的 fs/plugin/guard.js）。
 *
 * 为什么合并：docagent / diagagent / analysisagent 原先各自产出 plugin/guard.js，
 * 物化到同一个 ~/.dataforge/agents/plugin 目录时后写者覆盖前者，导致「最后同步哪套，
 * 就只剩那套的规则」。plugin hook 拿不到会话的 agent 身份，无法按套件分派，因此改为
 * **单一守卫 + 按目标路径分派**：四套产出的 guard.js 字节一致，顺序无关。
 *
 * 规则（保留三套原有关键约束）：
 * - 需求文档（*_开发需求.md）：拒绝 write/edit/patch/shell 重定向直接写，必须走 finalize-doc（R17）；
 * - 证据包（`.diag/runs/<runId>/evidence/**`）：拒绝写（只能由 diag_* 工具落盘）与读（防绕过摘要）；
 * - 日志原文（*.log / *.out / *.err）：拒绝 read/grep；
 * - 套件实现（`~/.dataforge/agents/**`、`.opencode/{tool,plugin,chunks}/**`）：拒绝 read/grep/glob 与 shell 访问
 *   （模型会去反编译压缩 bundle 确认契约，实测一次 23 轮 / 179 秒；契约应走工具返回的 expected）；
 * - 状态目录（.docagent/.dwagent/.diagagent/.analysisagent）：拒绝直接写；
 * - 契约冻结（contracts/**.json 且 `~/.dataforge/<host>/procs/<project>/dw-dev/state.json` 显示 G3 passed 且无 pending reopen）：拒绝写；
 * - 代码/DDL（code|ddl/**.{sql,py,scala,java}）：拒绝含 `$[`；整文件写入时缺代码头必填键直接拦截；
 * - .git / node_modules / 越界路径：拒绝写；
 * - 其余路径（代码、DDL、诊断产物、analysis/ 等）：放行——各套件用工具层与 prompt 约束自己的产物域。
 *
 * 导出形态必须与运行时一致：opencode 的 PluginModule 要求 default export 是
 * `{ id?, server(input) => Hooks }` 对象，而不是裸函数。裸函数会被判定为无效插件并
 * 以 null 进入插件列表，导致启动期 `plugin config hook failed`（null.config），
 * 并在会话内 `Provider.list()` 迭代到 null 时抛 TypeError，最终所有 command 请求 500。
 */
import type { Hooks, PluginModule } from "@opencode-ai/plugin"
import fs from "node:fs"
import path from "node:path"
import { procsRoot } from "../lib/procs"

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
const READ_TOOLS = new Set(["read", "grep"])
const BROWSE_TOOLS = new Set(["read", "grep", "glob", "list"])
const SHELL_TOOLS = new Set(["bash", "shell"])

const DOC_RE = /_开发需求\.md$/
const REQ_DOCS_RE = /^requirement-docs(?:\/|$)/
const EVIDENCE_DIR_RE = /^\.diag\/runs\/[^/]+\/evidence(?:\/|$)/
const RAW_LOG_RE = /\.(?:log|out|err)$/i
const STATE_DIRS = [".docagent", ".dwagent", ".diagagent", ".analysisagent"]
const BLOCKED_DIRS = [".git", "node_modules"]
const SHELL_WRITE = /(^|\s)(>|>>|tee|mv|cp|sed\s+-i|truncate)\s*/
const CONTRACT_RE = /^contracts\/.*\.json$/
const CODE_RE = /^(?:code|ddl)\/.*\.(?:sql|py|scala|java)$/
const REQUIRED_HEADER_KEYS = ["@备注", "@引擎", "@依赖", "@数据源", "@产出表"]

function normalize(input: unknown): string {
  if (typeof input === "string") return input
  if (input && typeof input === "object") {
    const record = input as Record<string, unknown>
    for (const key of ["filePath", "path", "file_path", "target"]) {
      const value = record[key]
      if (typeof value === "string") return value
    }
  }
  return ""
}

function relativeOf(root: string, target: string): string | null {
  if (!target) return null
  const absolute = path.isAbsolute(target) ? target : path.resolve(root, target)
  const relative = path.relative(root, absolute)
  if (relative.startsWith("..")) return ".."
  return relative.split(path.sep).join("/")
}

export function isDocTarget(target: string): boolean {
  return DOC_RE.test(target)
}

/** 拒绝写的路径；返回拒绝原因分类，放行返回 null。 */
export function writeViolation(root: string, target: string): "doc" | "evidence" | "state" | "blocked" | "escape" | null {
  const relative = relativeOf(root, target)
  if (relative === null) return "escape"
  if (relative === "..") return "escape"
  if (DOC_RE.test(relative)) return "doc"
  if (REQ_DOCS_RE.test(relative)) return "doc"
  if (EVIDENCE_DIR_RE.test(relative)) return "evidence"
  if (STATE_DIRS.includes(relative.split("/")[0])) return "state"
  if (BLOCKED_DIRS.includes(relative.split("/")[0])) return "blocked"
  return null
}

export function isWriteAllowed(root: string, target: string): boolean {
  return writeViolation(root, target) === null
}

/** 拒绝读的路径（日志原文 / 证据包正文）。 */
export function isReadForbidden(root: string, target: string): boolean {
  const relative = relativeOf(root, target)
  if (!relative) return false
  if (EVIDENCE_DIR_RE.test(relative)) return true
  return RAW_LOG_RE.test(relative)
}

/**
 * 套件实现不是契约来源：模型读 `tool/chunks/*.js` 反编译字段与枚举，
 * 既烧 token（实测 23 轮 / 179 秒）又会得到与提示词不一致的第二套契约。
 * 这里只挡读，写由 writeViolation 单独判；路径可能是 ~、绝对路径或工作区相对的 .opencode。
 */
const KIT_SOURCE_RES = [
  /(?:^|\/)\.dataforge\/agents(?![\w.-])/,
  /(?:^|\/)\.opencode\/(?:tool|plugin|chunks)(?![\w.-])/,
]

export function isKitSourceForbidden(value: string): boolean {
  if (!value) return false
  const normalized = value.replace(/\\/g, "/")
  return KIT_SOURCE_RES.some((re) => re.test(normalized))
}

/** G3 冻结判定：读机器级 procs 下 dw-dev/state.json 的 active run；状态缺失/损坏按未冻结处理（工具层会再判一次）。 */
export function isDwdContractFrozen(root: string): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(procsRoot(root), "dw-dev", "state.json"), "utf8")) as {
      activeRunId?: string | null
      runs?: Record<string, { stages?: Record<string, { status?: string }>; reopen?: { pending?: boolean } | null }>
    }
    const runId = state.activeRunId
    if (!runId || !state.runs?.[runId]) return false
    const run = state.runs[runId]
    return run.stages?.G3?.status === "passed" && !run.reopen?.pending
  } catch {
    return false
  }
}

function headerBlock(content: string): string | null {
  const lines = content.replace(/\r\n?/g, "\n").split("\n")
  const start = lines.slice(0, 3).findIndex((line) => line.includes("/*") || line.includes('"""'))
  if (start < 0) return null
  const python = lines[start].includes('"""')
  const open = python ? '"""' : "/*"
  const close = python ? '"""' : "*/"
  const collected: string[] = []
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]
    if (index > start && line.includes(close)) return collected.join("\n")
    const stripped = index === start ? line.slice(line.indexOf(open) + open.length) : line
    if (stripped.trim() !== "" || index > start) collected.push(stripped)
  }
  return collected.join("\n")
}

/** 代码/DDL 写入判定：$[ 一律拦截；整文件写入时缺代码头必填键拦截。 */
export function codeWriteViolation(target: string, content: string, fullFile: boolean): "ds-var" | "header" | null {
  if (!CODE_RE.test(target)) return null
  if (content.includes("$[")) return "ds-var"
  if (!fullFile || content.trim() === "") return null
  const block = headerBlock(content)
  if (!block) return "header"
  const missing = REQUIRED_HEADER_KEYS.filter((key) => !new RegExp(`${key}\\s*[:：]`).test(block))
  return missing.length > 0 ? "header" : null
}

function writeError(reason: "doc" | "evidence" | "state" | "blocked" | "escape", target: string): Error {
  if (reason === "doc") {
    return new Error(
      `[E17_WRITE_FORBIDDEN] 禁止直接写入需求文档：${target}\n`
      + "唯一合法写盘路径是 finalize-doc（渲染 → R01–R07/R10/R15 校验 → A/B 与 C 类门禁 → 增量合并 → 原子写盘）。\n"
      + "如需修改内容：第 1/2/4~9 章用 submit-chapter，第 3 章用 submit-metrics-batch，然后重新调用 finalize-doc。",
    )
  }
  const hints: Record<typeof reason, string> = {
    evidence: "证据包只能由 diag_* 工具落盘，禁止直接改写。",
    state: "套件状态目录只能由物化/工具维护，禁止直接写。",
    blocked: "禁止写 .git / node_modules。",
    escape: "拒绝写入工作区之外的路径。",
  }
  return new Error(`[D08_WRITE_FORBIDDEN] 拒绝写入：${target}。${hints[reason]}`)
}

function kitSourceError(target: string): Error {
  return new Error(
    `[D16_KIT_SOURCE_FORBIDDEN] 禁止读取套件实现：${target}\n`
    + "工具契约只来自 agent 提示词与工具返回的 expected / issues。被拒时按 expected 修正；仍不清楚就把错误码转给编排器，不要反编译 bundle。",
  )
}

export default {
  id: "dataforge-guard",
  server: async ({ directory }): Promise<Hooks> => {
    return {
      "tool.execute.before": async (input, output) => {
        // opencode 把工具实参放在 output.args；input.args 仅作旧版兜底
        const args = ((output?.args ?? (input as { args?: unknown }).args ?? {}) as Record<string, unknown>)

        if (WRITE_TOOLS.has(input.tool)) {
          const target = normalize(args)
          const reason = writeViolation(directory, target)
          if (reason) throw writeError(reason, target || "(未提供路径)")

          const relative = relativeOf(directory, target)
          if (relative && CONTRACT_RE.test(relative) && isDwdContractFrozen(directory)) {
            throw new Error(
              `[CONTRACT-FROZEN] 契约已冻结（G3 passed），禁止写入：${target}\n`
              + "唯一合法通道：dw_state reopen --approver <name> --reason \"...\"（人工审批）后重新裁决 G3。",
            )
          }
          if (relative && CODE_RE.test(relative)) {
            const record = args as Record<string, unknown>
            const content = String(
              record.content ?? record.file_text ?? record.newString ?? record.patchText ?? record.text ?? "",
            )
            const violation = codeWriteViolation(relative, content, input.tool === "write")
            if (violation === "ds-var") {
              throw new Error(`[HEADER-BLOCKED] ${target} 含 $[...]：代码/DDL 只允许 \${变量}，DS 时间变量只能出现在 scheduling/`)
            }
            if (violation === "header") {
              throw new Error(
                `[HEADER-BLOCKED] ${target} 缺少合规代码头：首 3 行块注释（SQL/Scala/Java 用 /*，Python 用 \"\"\"），`
                + "且必须含 @备注 @引擎 @依赖 @数据源 @产出表。",
              )
            }
          }
          return
        }

        if (SHELL_TOOLS.has(input.tool)) {
          const command = String(args.command ?? "")
          if (isKitSourceForbidden(command)) throw kitSourceError(command)
          if ((DOC_RE.test(command) || REQ_DOCS_RE.test(command)) && SHELL_WRITE.test(command)) {
            throw writeError("doc", "shell 重定向")
          }
          return
        }

        if (BROWSE_TOOLS.has(input.tool)) {
          const target = normalize(args)
          if (isKitSourceForbidden(target) || isKitSourceForbidden(JSON.stringify(args))) {
            throw kitSourceError(target || String(args.pattern ?? args.query ?? ""))
          }
          if (READ_TOOLS.has(input.tool) && isReadForbidden(directory, target)) {
            throw new Error(
              `[D15_READ_FORBIDDEN] 不允许读日志原文/证据包正文（应使用 diag_* 工具拿摘要）：${target}`,
            )
          }
        }
      },
    }
  },
} satisfies PluginModule
