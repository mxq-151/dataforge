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
 * - 状态目录（.docagent/.dwagent/.diagagent/.analysisagent）：拒绝直接写；
 * - .git / node_modules / 越界路径：拒绝写；
 * - 其余路径（代码、DDL、诊断产物、analysis/ 等）：放行——各套件用工具层与 prompt 约束自己的产物域。
 */
import type { Plugin } from "@opencode-ai/plugin"
import path from "node:path"

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
const READ_TOOLS = new Set(["read", "grep"])
const SHELL_TOOLS = new Set(["bash", "shell"])

const DOC_RE = /_开发需求\.md$/
const EVIDENCE_DIR_RE = /^\.diag\/runs\/[^/]+\/evidence(?:\/|$)/
const RAW_LOG_RE = /\.(?:log|out|err)$/i
const STATE_DIRS = [".docagent", ".dwagent", ".diagagent", ".analysisagent"]
const BLOCKED_DIRS = [".git", "node_modules"]
const SHELL_WRITE = /(^|\s)(>|>>|tee|mv|cp|sed\s+-i|truncate)\s*/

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

export default (async ({ directory }) => {
  return {
    "tool.execute.before": async (
      input: { tool: string; sessionID?: string; callID?: string; args?: unknown },
      output?: { args?: unknown },
    ) => {
      const args = (output?.args ?? input.args ?? {}) as Record<string, unknown>

      if (WRITE_TOOLS.has(input.tool)) {
        const target = normalize(args)
        const reason = writeViolation(directory, target)
        if (reason) throw writeError(reason, target || "(未提供路径)")
        return
      }

      if (SHELL_TOOLS.has(input.tool)) {
        const command = String(args.command ?? "")
        if (DOC_RE.test(command) && SHELL_WRITE.test(command)) throw writeError("doc", "shell 重定向")
        return
      }

      if (READ_TOOLS.has(input.tool)) {
        const target = normalize(args)
        if (isReadForbidden(directory, target)) {
          throw new Error(
            `[D15_READ_FORBIDDEN] 不允许读日志原文/证据包正文（应使用 diag_* 工具拿摘要）：${target}`,
          )
        }
      }
    },
  }
}) satisfies Plugin
