/** df-vds 插件壳：VdsStore 服务暴露 + vds_* 工具注册（00 文档 §10 vds 服务目录）。 */
import { VdsStore } from "../../core/vds/store"
import type { Patch, PatchOutcome, VersionAuthor } from "../../shared/model"
import { arrayOf, defineTool, lineRange, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { canExecuteCode, canExecuteDocs } from "../../sdk/mode"
import { sessionConfig, sessionEventLog, sessionStore, setRuntimeEventContext } from "../../runtime/session-runtime"
import { hasDataForgeRuntime, requireSession, sessionContextForAgent } from "../../sdk/session-context"
import { ToolFailure } from "../../shared/errors"
import { isCodeArtifactPath } from "../../shared/workspace-paths"

const patchSchema = {
  type: "object",
  properties: {
    blockId: { type: "string", description: "{artifact}#{module}#{block}" },
    op: { type: "string", enum: ["replace", "insert", "delete"] },
    lineStart: { type: "number" },
    lineEnd: { type: "number" },
    oldFingerprint: { type: "string", description: "区间首行内容 hash（sha256:…）" },
    contextBefore: { type: "string" },
    contextAfter: { type: "string" },
    newContent: arrayOf(str),
    overrideReason: { type: "string" },
  },
  required: ["blockId", "op", "lineStart", "lineEnd"],
} as const

function buildTools(store: VdsStore, config?: Record<string, unknown>) {
  const runIdOf = (exec: { agent?: { name?: string } }): string | undefined =>
    typeof exec.agent?.name === "string" ? exec.agent.name : undefined
  const assertDocArtifact = (artifact: string): void => {
    if (!artifact.endsWith(".md")) {
      throw new ToolFailure("E_TOOL_FORBIDDEN", `E_TOOL_FORBIDDEN: 文档通道仅接受 markdown 文档，拒绝访问: ${artifact}`)
    }
  }

  return [
    defineTool<{ artifact: string }>({
      name: "vds_readOutline",
      description: "读取文档/代码工件的模块-块大纲（含行区间与 provenance 统计），全文档不进上下文",
      parameters: objSchema({ artifact: str }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(store.outline(args.artifact)),

    }),
    defineTool<{ blockId: string; lineRange?: [number, number] }>({
      name: "vds_readBlock",
      description: "按 blockId 读取块内容（可限行区间），行级可寻址",
      parameters: objSchema({ blockId: str, lineRange }, ["blockId"]),
      concurrencySafe: true,
      execute: (args) => ok(store.readBlock(args.blockId, args.lineRange)),
    }),
    defineTool<{ artifact: string; pattern: string; flags?: string }>({
      name: "vds_searchBlocks",
      description: "在工件内按正则检索命中的块与行号",
      parameters: objSchema({ artifact: str, pattern: str, flags: str }, ["artifact", "pattern"]),
      concurrencySafe: true,
      execute: (args) => ok(store.searchBlocks(args.artifact, args.pattern, args.flags)),
    }),
    defineTool<{ patches: Patch[] }>({
      name: "vds_patchLines",
      description:
        "行锚定批量 patch：批次坐标以应用前状态为基准，引擎按 lineStart 降序应用；指纹/上下文失配回传当前内容供重对齐；覆盖用户手改行会被拒绝",
      parameters: objSchema({ patches: arrayOf(patchSchema) }, ["patches"]),
      execute: (args, exec) => {
        if (args.patches.length === 0) return ok([])
        const artifact = args.patches[0]?.blockId?.slice(0, args.patches[0].blockId.indexOf("#")) ?? ""
        assertDocArtifact(artifact)
        return ok(store.patchLines(args.patches, { runId: runIdOf(exec) }))
      },
    }),
    defineTool<{ artifact: string; moduleId: string; title: string; afterModule?: string; contentLines?: string[] }>({
      name: "vds_insertModule",
      description: "在文档中插入新的二级标题模块（默认追加到末尾，或置于 afterModule 之后）",
      parameters: objSchema({ artifact: str, moduleId: str, title: str, afterModule: str, contentLines: arrayOf(str) }, ["artifact", "moduleId", "title"]),
      execute: (args, exec) => ok(store.insertModule(args.artifact, args, { runId: runIdOf(exec) })),
    }),
    defineTool<{ artifact: string; module: string; entityType: string; entityId: string; yamlLines: string[] }>({
      name: "vds_insertFence",
      description: "在指定模块末尾插入 df-entity 围栏块，返回新块 blockId",
      parameters: objSchema({ artifact: str, module: str, entityType: str, entityId: str, yamlLines: arrayOf(str) }, ["artifact", "module", "entityType", "entityId", "yamlLines"]),
      execute: (args, exec) => ok(store.insertFence(args.artifact, args, { runId: runIdOf(exec) })),
    }),
    defineTool<{ artifact: string; author?: VersionAuthor; designDocId?: string; entitiesCommitted?: string[]; overrideApprovedBy?: string }>({
      name: "vds_commitVersion",
      description: "run 末提交：把本次运行全部暂存 patch 原子化为一个版本节点（author=user 禁入）",
      parameters: objSchema(
        {
          artifact: str,
          author: { type: "string", enum: ["agent", "platform"] },
          designDocId: str,
          entitiesCommitted: arrayOf(str),
          overrideApprovedBy: str,
        },
        ["artifact"],
      ),
      execute: (args) => {
        assertDocArtifact(args.artifact)
        return ok(store.commitVersion(args.artifact, args))
      },
    }),
    defineTool<{ artifact: string; sinceVersion?: number }>({
      name: "vds_getUserEdits",
      description: "读取用户手改产生的版本（watcher 记录），用于感知外部编辑",
      parameters: objSchema({ artifact: str, sinceVersion: num }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(store.getUserEdits(args.artifact, args.sinceVersion)),
    }),
    // ── 代码侧 ────────────────────────────────────────────────────
    defineTool<{ file: string }>({
      name: "vds_codeOutline",
      description: "代码文件段大纲（@segment 锚定 + @publish 基准 + 结构破坏检测）",
      parameters: objSchema({ file: str }, ["file"]),
      concurrencySafe: true,
      execute: (args) => ok(store.codeOutline(args.file)),
    }),
    defineTool<{ file: string; range: [number, number] }>({
      name: "vds_readCodeRange",
      description: "按行区间读取代码文件",
      parameters: objSchema({ file: str, range: lineRange }, ["file", "range"]),
      concurrencySafe: true,
      execute: (args) => ok(store.readCodeRange(args.file, args.range)),
    }),
    defineTool<{ file: string; pattern: string; flags?: string }>({
      name: "vds_searchCode",
      description: "代码文件内正则检索（命中行带段 blockId 定位）",
      parameters: objSchema({ file: str, pattern: str, flags: str }, ["file", "pattern"]),
      concurrencySafe: true,
      execute: (args) => ok(store.searchCode(args.file, args.pattern, args.flags)),
    }),
    defineTool<{ file: string; patches: Patch[] }>({
      name: "vds_patchCode",
      description: "代码段行锚定批量 patch（段结构破坏时拒绝）",
      parameters: objSchema({ file: str, patches: arrayOf(patchSchema) }, ["file", "patches"]),
      execute: (args, exec) => {
        const blockPatches = args.patches.map((p) => ({ ...p, blockId: p.blockId.startsWith(`${args.file}#`) ? p.blockId : `${args.file}#C0#${p.blockId}` }))
        return ok(store.patchCode(args.file, blockPatches, { runId: runIdOf(exec) }))
      },
    }),
    defineTool<{ file: string; content: string }>({
      name: "vds_newCodeFile",
      description: "创建代码文件（含 @segment 锚定模板内容）并入版本链 v1",
      parameters: objSchema({ file: str, content: str }, ["file", "content"]),
      execute: (args, exec) => ok(store.newCodeFile(args.file, args.content, { runId: runIdOf(exec), author: "agent" })),
    }),
    defineTool<{ file: string; designDocId?: string; entitiesCommitted?: string[] }>({
      name: "vds_commitCodeVersion",
      description: "run 末提交代码文件暂存 patch 为一个版本；强制代码提交门禁（三绿门）：@publish 必须等于会话钉定发布版本、文件锚定实体不得 stale、当前内容 hash 的 dry-run/样例执行（quality 文件为 DQ 样例）验证记录均 verified=true；未通过返回 VDS_COMMIT_GATE_FAILED",
      parameters: objSchema({ file: str, designDocId: str, entitiesCommitted: arrayOf(str) }, ["file"]),
      execute: (args) => {
        const pinned = (sessionConfig(config) as { publishVersion?: unknown }).publishVersion
        return ok(store.commitVersion(args.file, {
          ...args,
          ...(typeof pinned === "number" ? { publishVersion: pinned } : {}),
        }))
      },
    }),
    // ── PTC 批量编排（00 P6：多块修改单轮收敛；无 PTC 时本工具即为降级的单次批量入口）──
    defineTool<{ groups: Array<{ artifact?: string; file?: string; patches: Patch[] }> }>({
      name: "vds_patchBatch",
      description:
        "跨工件批量 patch（单轮工具调用）：groups 按文件分组（文档 artifact 或代码 file），内部逐组走行锚定协议；配合 run_code/PTC 可在一次模型轮次内编排全部多块修改",
      parameters: objSchema(
        {
          groups: arrayOf({
            type: "object",
            properties: {
              artifact: str,
              file: str,
              patches: arrayOf(patchSchema),
            },
            required: ["patches"],
          }),
        },
        ["groups"],
      ),
      execute: (args, exec) => {
        const docsAllowed = canExecuteDocs(exec.agent)
        const codeAllowed = canExecuteCode(exec.agent)
        const results: Array<{ target: string; outcomes?: PatchOutcome[]; error?: { code: string; message: string } }> = []
        for (const group of args.groups) {
          const target = group.artifact ?? group.file ?? ""
          try {
            if (group.artifact) {
              if (!docsAllowed) throw new Error("E_TOOL_FORBIDDEN: 当前会话不能写入文档")
              assertDocArtifact(group.artifact)
              results.push({ target, outcomes: store.patchLines(group.patches, { runId: runIdOf(exec) }) })
            } else if (group.file) {
              if (!codeAllowed) throw new Error("E_TOOL_FORBIDDEN: 当前会话不能写入代码")
              if (!isCodeArtifactPath(group.file)) {
                throw new ToolFailure("E_TOOL_FORBIDDEN", `E_TOOL_FORBIDDEN: 代码通道仅接受代码工件，拒绝访问: ${group.file}`)
              }
              const blockPatches = group.patches.map((p) => ({ ...p, blockId: p.blockId.startsWith(`${group.file}#`) ? p.blockId : `${group.file}#C0#${p.blockId}` }))
              results.push({ target, outcomes: store.patchCode(group.file, blockPatches, { runId: runIdOf(exec) }) })
            } else {
              results.push({ target, error: { code: "E_ARGS", message: "groups[i] 需要 artifact 或 file" } })
            }
          } catch (error) {
            const err = error as { code?: string; message?: string }
            results.push({ target, error: { code: err.code ?? "E_INTERNAL", message: err.message ?? String(error) } })
          }
        }
        return ok({ results })
      },
    }),
  ]
}

function ok(data: unknown) {
  return { ok: true as const, data }
}

export const name = "df-vds"
export const inject = ["tools"]

/** 非 docs/code 业务轮次（元问题身份说明、诊断/分析）的提示由会话绑定按轮次携带。 */
const TASK_PROFILE_PROMPT = {
  name: "df-task-profile",
  order: 70,
  text: (context: { agent?: Parameters<typeof sessionContextForAgent>[0] }) => {
    const session = sessionContextForAgent(context.agent)
    if (!session?.taskPrompt) return ""
    return [
      session.taskPrompt,
      session.outputContract ? `输出要求：${session.outputContract}` : "",
    ].filter(Boolean).join("\n")
  },
}

const MANAGED_TOOL_PREFIXES = ["df-", "vds_", "docs_", "code_", "onto_", "data_", "sandbox_", "ontology_", "compile_", "struct_", "watcher_", "orchestrator_", "analyzer_"]

/** data_* 为 df-data-mode 注册的受管工具（data-agent/data 模式），与 vds 前缀、df 前缀同等放行；
 * 其执行层仍由 requiresMode="data" 复查，不会泄漏到 docs/code/onto 会话。 */
export function isManagedTool(name: string): boolean {
  return MANAGED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** 模式白名单（01/02 §1 硬约束的物理隔离点）：
 * docs 模式无代码工具；code 模式物理无 markdown 文档读取/写入工具。 */
const DOCS_ONLY_TOOLS = new Set(["vds_readOutline", "vds_readBlock", "vds_searchBlocks", "vds_patchLines", "vds_insertModule", "vds_insertFence", "vds_commitVersion", "vds_getUserEdits"])
const CODE_ONLY_TOOLS = new Set(["vds_codeOutline", "vds_readCodeRange", "vds_searchCode", "vds_patchCode", "vds_newCodeFile", "vds_commitCodeVersion"])

export function apply(ctx: DshContext, config?: Record<string, unknown>): void {
  const systemPrompt = typeof ctx.get === "function" ? ctx.get("systemPrompt") : ctx.systemPrompt
  ;(systemPrompt as { section(input: typeof TASK_PROFILE_PROMPT): void } | undefined)?.section(TASK_PROFILE_PROMPT)
  setRuntimeEventContext(ctx)
  const store = sessionStore(config)
  const log = sessionEventLog(config)
  if (typeof ctx.provide === "function") {
    ctx.provide("vds", store)
    ctx.provide("__eventLog", log)
  } else {
    ;(ctx as Record<string, unknown>).vds = store
    ;(ctx as Record<string, unknown>).__eventLog = log
  }
  // dsh 原生工具不经过本插件的 registerTools/when；用全局 monotonic guard
  // 在 pre-execute 审批后、真正 dispatch 前统一收口：DataForge 只允许受管工具。
  const toolsService = (ctx as unknown as { tools?: { guard?: (guard: (exec: unknown) => unknown) => unknown } }).tools
  toolsService?.guard?.((rawExec: unknown) => {
    const exec = rawExec as { name?: string; agent?: Parameters<typeof requireSession>[0] }
    const name = String(exec?.name ?? "")
    if (!hasDataForgeRuntime()) return undefined
    if (isManagedTool(name)) return undefined
    try {
      requireSession(exec.agent)
    } catch (error) {
      return `E_SESSION_CONTEXT_MISSING: ${error instanceof Error ? error.message : String(error)}`
    }
    // docs/code 的唯一文件接口是受管 vds_*：原生工具一律禁用，避免绕过版本链与审计。
    return `E_TOOL_FORBIDDEN: DataForge 会话仅允许受管 vds_*/df-* 工具；原生 ${name} 不可用`
  })

  const all = buildTools(store, config)
  // patchBatch 为共享工具，但执行层会再按 artifact/file 类型复查模式。
  registerTools(ctx, all.filter((t) => !DOCS_ONLY_TOOLS.has(t.name) && !CODE_ONLY_TOOLS.has(t.name)), {
    requiresMode: "docs-or-code",
  })
  registerTools(
    ctx,
    all.filter((t) => DOCS_ONLY_TOOLS.has(t.name)),
    { requiresMode: "docs" },
  )
  registerTools(
    ctx,
    all.filter((t) => CODE_ONLY_TOOLS.has(t.name)),
    { requiresMode: "code" },
  )
}

const plugin: DshPlugin = { name, inject, apply }
export default plugin
