/**
 * 统一读写闸（四套 agentkit 共用，构建时写入每套的 fs/plugin/guard.js）。
 *
 * 为什么合并：docagent / diagagent / analysisagent 原先各自产出 plugin/guard.js，
 * 物化到同一个 ~/.dataforge/agents/plugin 目录时后写者覆盖前者，导致「最后同步哪套，
 * 就只剩那套的规则」。plugin hook 拿不到会话的 agent 身份，无法按套件分派，因此改为
 * **单一守卫 + 按目标路径分派**：四套产出的 guard.js 字节一致，顺序无关。
 *
 * 规则（保留三套原有关键约束）：
 * - 需求文档（*_开发需求.md）与 requirement-docs/**：**不再拦截**——req-doc 3.0.0 起由 doc-writer
 *   在写审循环中直接编辑文档，文档一致性由审查员与 req-render 归档机制保障；
 * - 证据包（`.diag/runs/<runId>/evidence/**`）：拒绝写（只能由 diag_* 工具落盘）与读（防绕过摘要）；
 * - 日志原文（*.log / *.out / *.err）：拒绝 read/grep；
 * - 套件实现（`~/.dataforge/agents/**`、`.opencode/{tool,plugin,chunks}/**`）：拒绝 read/grep/glob 与 shell 访问
 *   （模型会去反编译压缩 bundle 确认契约，实测一次 23 轮 / 179 秒；契约应走工具返回的 expected）；
 * - 状态目录（.docagent/.dwagent/.diagagent/.analysisagent）：拒绝直接写；
 * - 契约冻结（contracts/**.json 且 `~/.dataforge/<host>/procs/<project>/dw-dev/state.json` 显示 G3 passed 且无 pending reopen）：拒绝写；
 * - 代码/DDL（code|ddl/**.{sql,py,scala,java}）：拒绝含 `$[`；整文件写入时缺代码头必填键直接拦截；
 * - .git / node_modules / 越界路径：拒绝写；
 * - 其余路径（代码、DDL、诊断产物、analysis/ 等）：放行——各套件用工具层与 prompt 约束自己的产物域。
 * - 业务工具参数（req-* / dw-* / ana-* / diag-* / onto-* / tele-*）：拦截 schema 外的多余字段——
 *   opencode 把模型原始实参直接透传给 execute（zod schema 只生成工具描述，不做运行时 strip），
 *   多余字段会被静默忽略导致模型反复空转；这里在 execute.before 显式拒绝并回传 expected。
 *
 * 导出形态必须与运行时一致：opencode 的 PluginModule 要求 default export 是
 * `{ id?, server(input) => Hooks }` 对象，而不是裸函数。裸函数会被判定为无效插件并
 * 以 null 进入插件列表，导致启动期 `plugin config hook failed`（null.config），
 * 并在会话内 `Provider.list()` 迭代到 null 时抛 TypeError，最终所有 command 请求 500。
 */
import { Plugin } from "@opencode/plugin"
import fs from "node:fs"
import path from "node:path"
import { procsRoot } from "../lib/procs"
import { resolveSessionDirectory } from "../lib/opencode"

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
const READ_TOOLS = new Set(["read", "grep"])
const BROWSE_TOOLS = new Set(["read", "grep", "glob", "list"])
const SHELL_TOOLS = new Set(["bash", "shell"])

/**
 * 业务工具参数白名单（唯一事实源：agentkit/golden/contracts/*.json 的 args 清单 +
 * builder/lib/propose.ts 的 projectKey/requirement）。
 *
 * opencode 不按 zod schema 剥离参数，而是把模型原始实参原样交给 execute；
 * 因此 schema 外字段（实测需求工具收到过 question）会被静默忽略、模型反复空转。
 * 在 execute.before 拦下来，把 expected 回给模型，一次改对。
 */
const TOOL_ARGS: Record<string, readonly string[]> = {
  "onto-retrieve": ["businessName", "requirement", "keywords", "keyword", "cluster", "database"],
  "onto-overview": ["entityType", "limit"],
  "onto-context": ["runId", "detail"],
  "req-render": ["runId", "dryRun", "scope"],
  "req-artifact": ["runId", "kind", "name", "version", "artifactId", "offset", "limit"],
  "req-align": ["runId", "section", "items", "strict"],
  "req-spec-write": ["runId", "section", "payload", "mode", "expectedSpecHash"],
  "req-validate": ["runId", "checkGraph", "checkReasoning", "strict"],
  "onto-graph-check": ["query", "runId", "limit"],
  "onto-reason": ["runId", "intent", "seedAssetIds", "relations", "depth", "limit", "minConfidence"],
  "req-push": ["runId", "confirm", "projectName", "docName", "docVersion", "pushMode"],
  "req-finalize": ["runId", "allowPartial", "force"],
  "local-common-budget": ["runId", "action", "calls", "bytes", "label"],
  "tele-capabilities": ["engine", "mode", "cluster", "runId", "target"],
  "local-common-check-evidence": ["runId", "strict"],
  "tele-config": ["runId", "keys", "sections"],
  "tele-exceptions": ["runId", "componentId", "maxExceptions", "maxConcurrentExceptions", "includeStackTraces"],
  "tele-kafka-offsets": ["runId", "topic", "group", "timeRange", "step"],
  "tele-logs": ["runId", "channelId", "ref", "hostId", "keyword", "keywords", "excludeKeywords", "matchMode", "regex", "caseSensitive", "timeRange", "focusLevels", "maxBytes", "limit"],
  "tele-metrics": ["runId", "metrics", "families", "time"],
  "tele-task-definition": ["runId", "taskInstanceId", "taskCode", "taskName", "projectCode", "workflowInstanceId", "workflowDefinitionCode"],
  "tele-compare": ["runId", "metric", "timeRange", "step", "labelMatchers", "rate"],
  "tele-instances": ["runId", "mode", "taskName", "workflowName", "projectCode", "state", "timeRange", "matchProducerEndedAt", "excludeTaskNamePattern", "limit"],
  "local-common-record-evidence": ["runId", "kind", "step", "dedupeKey", "payload", "finding"],
  "tele-resolve": ["taskInstanceId", "integrationTaskId", "applicationId", "jobId", "engine", "taskType", "deployMode", "cluster", "taskName", "timeRange"],
  "local-diag-save-report": ["runId", "extraUnknowns", "nextSteps"],
  "tele-lineage": ["runId", "datasetType", "datasetName", "partition", "maxHops"],
  "local-diag-unsupported-report": ["engine", "mode", "runId", "cluster", "taskName", "taskRef", "reason"],
  "local-diag-upstream-context": ["runId"],
  "tele-upstream": ["runId", "datasetType", "datasetName", "partition", "upstreamWriterHint", "upstreamTaskInstanceId", "skipProducerLog"],
  "onto-load-existing": ["projectKey", "publishVersion", "intent"],
  "onto-search-resources": ["query", "entityType", "limit"],
  "onto-infer": ["intent", "seeds", "relations", "depth", "limit", "minConfidence"],
  "onto-stage-plan": [
    "ddlDigest",
    "context",
    "stage",
    "currentModel",
    "maxTablesPerUnit",
    "maxEntitiesPerUnit",
    "maxRelationTablesPerUnit",
  ],
  "onto-stage-context": ["ddlDigest", "context", "stage", "unitIndex", "units", "currentModel", "instruction"],
  "onto-merge-model": ["currentModel", "fragment", "stage", "unitIndex"],
  "onto-check-model": ["ddlDigest", "context", "model", "tableAssetIds", "projectKey"],
  "qa-scope": ["question", "publishVersion"],
  "qa-retrieve": ["runId", "keywords", "limit"],
  "qa-resolve": ["runId", "assetIds", "metricCodes"],
  "qa-reason": ["runId", "entityCodes", "values", "relations", "intents", "depth", "limit", "minConfidence"],
  "qa-plan": ["runId", "metricAssetId", "factTable", "filters", "timeRange", "groupBy", "orderBy", "limit", "requireTime"],
  "qa-sql": ["runId", "dialect", "plan"],
  "qa-validate": ["runId", "sql", "maxRows"],
  "qa-run": ["runId", "sql", "maxRows", "timeoutMs", "autoRetry"],
  "qa-answer": ["runId", "includeRows"],
  "dw-intake": ["reqRunId", "handoffArtifactId", "allowPartial", "expectedSpecHash"],
  "dw-context": ["runId", "detail", "entityTypes"],
  "dw-align": ["runId", "items", "strict", "resolveJoins"],
  "dw-model": ["runId", "layerPlan", "targetEngine", "namingPolicy", "grainDecisions"],
  "dw-contract": ["runId", "mode", "expectedContractHash", "force"],
  "dw-ddl": ["runId", "dialect", "includeComments"],
  "dw-codegen": ["runId", "engine", "taskFilter"],
  "dw-test": ["runId", "mode", "sourceSample"],
  "dw-check": ["runId", "checkGraph", "checkReasoning", "strict"],
  "dw-writeback-plan": ["runId", "scope", "mode"],
  "dw-writeback": ["runId", "manifestPath", "confirm", "mode", "batchId"],
  "dw-finalize": ["runId", "force", "owner"],
  "dw-reopen": ["runId", "reason", "confirm", "expectedContractHash"],
}

/** 返回参数违规信息：多余字段列表 + expected 清单；合法工具且参数干净返回 null。 */
export function toolArgsViolation(tool: string, args: unknown): { unknown: string[]; expected: string[] } | null {
  const allowed = TOOL_ARGS[tool]
  if (!allowed || !args || typeof args !== "object" || Array.isArray(args)) return null
  const unknown = Object.keys(args as Record<string, unknown>).filter((key) => !allowed.includes(key))
  return unknown.length ? { unknown, expected: [...allowed] } : null
}

const EVIDENCE_DIR_RE = /^\.diag\/runs\/[^/]+\/evidence(?:\/|$)/
const RAW_LOG_RE = /\.(?:log|out|err)$/i
const STATE_DIRS = [".docagent", ".dwagent", ".diagagent", ".analysisagent", ".qaagent"]
const BLOCKED_DIRS = [".git", "node_modules"]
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

/** 拒绝写的路径；返回拒绝原因分类，放行返回 null。 */
export function writeViolation(root: string, target: string): "evidence" | "state" | "blocked" | "escape" | null {
  const relative = relativeOf(root, target)
  if (relative === null) return "escape"
  if (relative === "..") return "escape"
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
 *
 * req-20261203-123655 教训：模型在 req-align issues 被截断后，用 shell 的 sed/grep
 * 直接读了开发仓库的 `agentkit/req-doc/lib/*.ts`（约 20 轮 bash）反推 schema——
 * built 产物（resources/<kit>）与源码目录（agentkit/）同属「套件实现」，一并拦截。
 *
 * 路径段边界用 `[^\w.-]` 而不是 `^|\/`：shell 命令里常见 `cd agentkit && sed ...`、
 * `--path=agentkit/...` 这类相对/等号拼接写法，只有前缀是 `/` 才匹配会漏拦。
 */
const KIT_SOURCE_RES = [
  /(?:^|[^\w.-])\.dataforge\/agents(?![\w.-])/,
  /(?:^|[^\w.-])\.opencode\/(?:tool|plugin|chunks)(?![\w.-])/,
  /(?:^|[^\w.-])resources\/(?:docagent|dwagent|diagagent|analysisagent|qaagent|entityagent|ontologyagent)(?![\w.-])/,
  /(?:^|[^\w.-])agentkit(?![\w.-])(?:\/(?:req-doc|dw-dev|task-diag|data-analysis|qa|shared|entity-extract|ontology-modeler)(?:\/|$))?/,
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

function writeError(reason: "evidence" | "state" | "blocked" | "escape", target: string): Error {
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

/** v2 execute.before 的 input.input 是模型原始实参；目录按 session 解析并缓存。 */
export async function guardBefore(
  ctx: Parameters<typeof resolveSessionDirectory>[0],
  input: { tool: string; input?: unknown; sessionID?: string },
): Promise<void> {
  const args = (input.input ?? {}) as Record<string, unknown>
  const directory = await resolveSessionDirectory(ctx, input.sessionID)

  const violation = toolArgsViolation(input.tool, args)
  if (violation) {
    throw new Error(
      `[E_ARG_UNKNOWN] 工具 ${input.tool} 收到不支持的参数：${violation.unknown.join("、")}。\n`
      + `expected: ${violation.expected.join(" / ")}\n`
      + "这些字段不会被工具使用，请按 expected 修正后重试；不要读套件源码确认契约。",
    )
  }

  if (WRITE_TOOLS.has(input.tool)) {
    const target = normalize(args)
    const reason = writeViolation(directory, target)
    if (reason) throw writeError(reason, target || "(未提供路径)")

    const relative = relativeOf(directory, target)
    if (relative && CONTRACT_RE.test(relative) && isDwdContractFrozen(directory)) {
      throw new Error(
        `[CONTRACT-FROZEN] 契约已冻结（G3 passed），禁止写入：${target}\n`
        + "唯一合法通道：dw-reopen --confirm --reason \"...\"（人工审批）后重新裁决 G3。",
      )
    }
    if (relative && CODE_RE.test(relative)) {
      const content = String(
        args.content ?? args.file_text ?? args.newString ?? args.patchText ?? args.text ?? "",
      )
      const codeViolation = codeWriteViolation(relative, content, input.tool === "write")
      if (codeViolation === "ds-var") {
        throw new Error(`[HEADER-BLOCKED] ${target} 含 $[...]：代码/DDL 只允许 \${变量}，DS 时间变量只能出现在 scheduling/`)
      }
      if (codeViolation === "header") {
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
}

export default Plugin.define({
  id: "dataforge-guard",
  async setup(ctx) {
    const registration = await ctx.tool.hook("execute.before", async (input) => {
      await guardBefore(ctx, input)
    })
    return async () => {
      await registration.dispose()
    }
  },
})
