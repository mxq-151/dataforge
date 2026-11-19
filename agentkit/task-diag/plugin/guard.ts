/**
 * 读写闸（task-diag）。
 *
 * 写盘闸：只允许写报告目录（{服务类型}/）与 .diag/，其余一律拒绝。
 * 读取闸：拒绝读日志原文与证据包正文（.diag/runs/<runId>/evidence/**、*.log/*.out/*.err），
 *         迫使 agent 走 diag_* 工具拿摘要，落实「编排器不读日志原文」的物理防线。
 *
 * 与 req-doc / dw-dev 的 guard 同机制，但允许目录不同：
 * 诊断不得污染需求文档、DDL、代码目录。
 *
 * 注意：写闸是"防误写"的最后一道；读闸只拦「日志原文/证据包正文」这一类，
 * 不是结论文件白名单——白名单由 diag-orchestrator 的 prompts 约束（opencode 的
 * frontmatter 只支持布尔 read，无法按路径声明）。
 */
import type { Plugin } from "@opencode-ai/plugin"
import path from "node:path"

const SERVICE_DIRS = [
  "spark",
  "flink",
  "doris",
  "starrocks",
  "clickhouse",
  "hbase",
  "hudi",
  "kafka",
  "pulsar",
]
const ALLOWED_DIRS = [...SERVICE_DIRS, ".diag", "diagnosis"]
const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
/** grep 也能读出文件内容；read 是主要入口，两者都拦。 */
const READ_TOOLS = new Set(["read", "grep"])
const EVIDENCE_DIR_RE = /^\.diag\/runs\/[^/]+\/evidence(?:\/|$)/
const RAW_LOG_RE = /\.(?:log|out|err)$/i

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
  if (relative.startsWith("..")) return null
  return relative.split(path.sep).join("/")
}

export function isWriteAllowed(root: string, target: string): boolean {
  const relative = relativeOf(root, target)
  if (!relative) return false
  const first = relative.split("/")[0]
  return ALLOWED_DIRS.includes(first)
}

/** 禁止读：证据包正文与日志原文。明确放行结论/元数据文件与项目源码。 */
export function isReadForbidden(root: string, target: string): boolean {
  const relative = relativeOf(root, target)
  if (!relative) return false
  if (EVIDENCE_DIR_RE.test(relative)) return true
  return RAW_LOG_RE.test(relative)
}

export default (async ({ directory }) => {
  return {
    "tool.execute.before": async (input: { tool: string; args?: unknown }, output?: { args?: unknown }) => {
      const args = (output?.args ?? input.args ?? {}) as Record<string, unknown>
      const target = normalize(args)
      if (WRITE_TOOLS.has(input.tool) && !isWriteAllowed(directory, target)) {
        throw new Error(
          `[D08_WRITE_FORBIDDEN] task-diag 只允许写 {服务类型}/ 与 .diag/，拒绝写入：${target || "(未提供路径)"}`,
        )
      }
      if (READ_TOOLS.has(input.tool) && isReadForbidden(directory, target)) {
        throw new Error(
          `[D15_READ_FORBIDDEN] task-diag 不允许读日志原文/证据包正文（应使用 diag_* 工具拿摘要）：${target}`,
        )
      }
    },
  }
}) satisfies Plugin
