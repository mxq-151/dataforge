/** df-vds 插件壳：VdsStore 服务暴露 + vds_* 工具注册（00 文档 §10 vds 服务目录）。 */
import fs from "node:fs"
import path from "node:path"
import { VdsStore } from "../../core/vds/store"
import type { Patch, PatchOutcome, VersionAuthor } from "../../shared/model"
import { arrayOf, defineTool, lineRange, num, objSchema, registerTools, str } from "../../sdk/define-tool"
import type { DshContext, DshPlugin } from "../../sdk/types"
import { canExecuteCode, canExecuteDocs, isCodeAgent, isDocsAgent } from "../../sdk/mode"
import { sessionConfig, sessionEventLog, sessionStore, setRuntimeEventContext } from "../../runtime/session-runtime"
import { hasDataForgeRuntime, requireSession, sessionContextForAgent } from "../../sdk/session-context"
import { ToolFailure } from "../../shared/errors"
import { assertSafeWorkspaceDirectory, isCodeArtifactPath, resolveInsideWorkspace } from "../../shared/workspace-paths"
import { deriveDependenciesForFile } from "../../core/code/dependencies"
import { fillHeaderDependency, parseSchedulingHeader } from "../../core/code/scheduling-header"

const patchSchema = {
  type: "object",
  properties: {
    blockId: { type: "string" },
    op: { type: "string", enum: ["replace", "insert", "delete"] },
    lineStart: { type: "number" },
    lineEnd: { type: "number" },
    oldFingerprint: { type: "string" },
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
  /** 受管写入前确定性回填代码头 @依赖：不覆盖已有显式依赖，无上下文/无上游时保持原值。 */
  const syncFileDependencies = (
    workspaceRoot: string,
    file: string,
    content: string,
    agent?: Parameters<typeof sessionContextForAgent>[0],
  ): string => {
    const normalized = String(file ?? "").replaceAll("\\", "/")
    if (!isCodeArtifactPath(normalized)) return content
    if (/^ddl\//i.test(normalized)) return content
    if (!/\.(?:sql|java|scala)$/i.test(normalized)) return content
    const header = parseSchedulingHeader(content)
    if (header.style === "block") {
      const current = (header.fields["依赖"] ?? "").trim()
      if (current && current !== "无") return content
    }
    let session: ReturnType<typeof sessionContextForAgent> | undefined
    try {
      session = sessionContextForAgent(agent)
    } catch {
      session = undefined
    }
    const derived = deriveDependenciesForFile({
      workspaceRoot,
      file: normalized,
      content,
      ...(session?.projectCode ? { projectCode: session.projectCode } : {}),
      ...(session?.deployEnv ? { deployEnv: session.deployEnv } : {}),
    })
    if (derived.dependencies.length === 0) return content
    return fillHeaderDependency(content, derived.dependencies.join(",")).content
  }
  const assertDocArtifact = (artifact: string): void => {
    if (!artifact.endsWith(".md")) {
      throw new ToolFailure("E_TOOL_FORBIDDEN", `E_TOOL_FORBIDDEN: 文档通道仅接受 markdown 文档，拒绝访问: ${artifact}`)
    }
  }

  return [
    defineTool<{ artifact: string }>({
      name: "vds_readOutline",
      description: "读取文档/代码工件的模块-块大纲（含行区间与 provenance 统计）",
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
    defineTool<{ artifact: string; pattern: string; flags?: string; maxMatches?: number }>({
      name: "vds_searchBlocks",
      description: "在工件内按正则检索命中的块与行号（默认最多返回 80 条命中，可用 maxMatches 调整）",
      parameters: objSchema({ artifact: str, pattern: str, flags: str, maxMatches: num }, ["artifact", "pattern"]),
      concurrencySafe: true,
      execute: (args) => ok(store.searchBlocks(args.artifact, args.pattern, args.flags).slice(0, clampMatchLimit(args.maxMatches))),
    }),
    defineTool<{ patches: Patch[] }>({
      name: "vds_patchLines",
      description: "文档行级 patch（指纹/上下文失配返回当前内容重对齐；覆盖 user 行需放行）",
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
      description: "提交文档暂存 patch 为版本节点",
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
      description: "读取用户手改版本（watcher 记录）",
      parameters: objSchema({ artifact: str, sinceVersion: num }, ["artifact"]),
      concurrencySafe: true,
      execute: (args) => ok(store.getUserEdits(args.artifact, args.sinceVersion)),
    }),
    defineTool<{ artifact: string; reason: string; approvedBy?: string }>({
      name: "vds_approveUserOverride",
      description: "记录用户回复放行后的覆盖授权；随后带 overrideReason 的 patch 才可覆盖 user 行",
      parameters: objSchema({ artifact: str, reason: str, approvedBy: str }, ["artifact", "reason"]),
      execute: (args) => {
        const artifact = String(args.artifact ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
        if (!artifact.endsWith(".md") && !isCodeArtifactPath(artifact)) {
          throw new ToolFailure("E_TOOL_FORBIDDEN", `E_TOOL_FORBIDDEN: 仅允许为文档或代码工件记录放行授权，拒绝访问: ${artifact}`)
        }
        const approval = store.approveUserLineOverride(artifact, {
          ...(args.approvedBy ? { approvedBy: args.approvedBy } : {}),
          reason: args.reason,
        })
        return ok({ artifact, ...approval })
      },
    }),
    // ── 代码侧 ────────────────────────────────────────────────────
    defineTool<{ file: string }>({
      name: "vds_codeOutline",
      description: "代码文件段大纲（@segment 锚定 + @publish 基准）",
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
    defineTool<{ file: string; pattern: string; flags?: string; maxMatches?: number }>({
      name: "vds_searchCode",
      description: "代码文件正则检索（默认 80 条命中，maxMatches 可调）",
      parameters: objSchema({ file: str, pattern: str, flags: str, maxMatches: num }, ["file", "pattern"]),
      concurrencySafe: true,
      execute: (args) => ok(store.searchCode(args.file, args.pattern, args.flags).slice(0, clampMatchLimit(args.maxMatches))),
    }),
    defineTool<{ file: string; patches: Patch[] }>({
      name: "vds_patchCode",
      description: "代码段行锚定批量 patch（段结构破坏时拒绝）",
      parameters: objSchema({ file: str, patches: arrayOf(patchSchema) }, ["file", "patches"]),
      execute: (args, exec) => {
        const root = workspaceRootOf(config, exec.agent)
        const blockPatches = args.patches.map((p) => ({ ...p, blockId: p.blockId.startsWith(`${args.file}#`) ? p.blockId : `${args.file}#C0#${p.blockId}` }))
        return ok(store.patchCode(args.file, blockPatches, {
          runId: runIdOf(exec),
          transformContent: (next) => syncFileDependencies(root, args.file, next, exec.agent),
        }))
      },
    }),
    defineTool<{ file: string; content: string }>({
      name: "vds_newCodeFile",
      description: "新建代码文件并入版本链 v1",
      parameters: objSchema({ file: str, content: str }, ["file", "content"]),
      execute: (args, exec) => {
        const root = workspaceRootOf(config, exec.agent)
        const content = syncFileDependencies(root, args.file, args.content, exec.agent)
        return ok(store.newCodeFile(args.file, content, { runId: runIdOf(exec), author: "agent" }))
      },
    }),
    defineTool<{ file: string; designDocId?: string; entitiesCommitted?: string[] }>({
      name: "vds_commitCodeVersion",
      description: "提交代码暂存 patch 为版本（强制三绿门与规范校验，未通过返回 VDS_COMMIT_GATE_FAILED）",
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
      description: "跨工件批量 patch：groups 按 artifact/file 分组，单次调用完成多文件修改",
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
              const root = workspaceRootOf(config, exec.agent)
              const blockPatches = group.patches.map((p) => ({ ...p, blockId: p.blockId.startsWith(`${group.file}#`) ? p.blockId : `${group.file}#C0#${p.blockId}` }))
              results.push({
                target,
                outcomes: store.patchCode(group.file, blockPatches, {
                  runId: runIdOf(exec),
                  transformContent: (next) => syncFileDependencies(root, group.file!, next, exec.agent),
                }),
              })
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
    defineTool<{ path?: string; depth?: number; maxEntries?: number }>({
      name: "workspace_list",
      description: "只读列举工作区目录与文件（相对路径/类型/大小；depth 1-4，maxEntries 上限 1000）",
      parameters: objSchema({ path: str, depth: num, maxEntries: num }, []),
      concurrencySafe: true,
      execute: (args, exec) => {
        const root = workspaceRootOf(config, exec.agent)
        const depth = Math.max(1, Math.min(4, Math.trunc(args.depth ?? 1)))
        const maxEntries = Math.max(1, Math.min(1000, Math.trunc(args.maxEntries ?? 200)))
        const listed = listWorkspaceEntries(root, args.path ?? ".", depth, maxEntries)
        return ok(listed)
      },
    }),
    defineTool<{ file: string; range?: [number, number] }>({
      name: "workspace_read",
      description: "只读读取工作区文本文件（可传 range 行区间；文件没有此工具无法写入）",
      parameters: objSchema({ file: str, range: lineRange }, ["file"]),
      concurrencySafe: true,
      execute: (args, exec) => ok(readWorkspaceFile(workspaceRootOf(config, exec.agent), args.file, args.range)),
    }),
    defineTool<{ pattern: string; path?: string; include?: string; maxMatches?: number }>({
      name: "workspace_search",
      description: "只读按正则检索工作区文件内容（可限定 path/include，默认最多 80 条命中）",
      parameters: objSchema({ pattern: str, path: str, include: str, maxMatches: num }, ["pattern"]),
      concurrencySafe: true,
      execute: (args, exec) => ok(searchWorkspace(workspaceRootOf(config, exec.agent), args)),
    }),
  ]
}

function clampMatchLimit(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 80
  return Math.max(1, Math.min(400, Math.trunc(value)))
}

function workspaceRootOf(config: Record<string, unknown> | undefined, agent?: Parameters<typeof sessionContextForAgent>[0]): string {
  if (hasDataForgeRuntime()) return requireSession(agent).workspaceRoot
  // 独立测试/本地 CLI：由 runtimeFor 解析显式 workspaceRoot
  const root = (sessionConfig(config) as { workspaceRoot?: unknown }).workspaceRoot
  if (typeof root !== "string" || !root.trim()) throw new ToolFailure("E_ARGS", "E_WORKSPACE_REQUIRED: 缺少显式 workspaceRoot")
  return root
}

function listWorkspaceEntries(
  root: string,
  rawPath: string,
  depth: number,
  maxEntries: number,
): { path: string; entries: Array<{ path: string; type: "dir" | "file" | "symlink"; size?: number }>; truncated: boolean } {
  const normalized = String(rawPath ?? ".").replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
  if (normalized.includes("..")) throw new ToolFailure("E_PATH_TRAVERSAL", `E_PATH_TRAVERSAL: 只允许工作区内相对路径：${rawPath}`)
  const relativeDir = normalized === "" || normalized === "." ? "" : normalized
  const absDir = relativeDir ? assertSafeWorkspaceDirectory(root, relativeDir) : root
  const entries: Array<{ path: string; type: "dir" | "file" | "symlink"; size?: number }> = []
  let truncated = false

  const walk = (abs: string, rel: string, level: number): void => {
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((left, right) => {
      const leftDir = left.isDirectory() ? 0 : 1
      const rightDir = right.isDirectory() ? 0 : 1
      return leftDir - rightDir || left.name.localeCompare(right.name)
    })
    for (const entry of dirents) {
      if (entry.name.startsWith(".")) continue
      if (entries.length >= maxEntries) {
        truncated = true
        return
      }
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const childAbs = path.join(abs, entry.name)
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(childAbs)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) {
        entries.push({ path: childRel, type: "symlink" })
        continue
      }
      if (stat.isDirectory()) {
        entries.push({ path: childRel, type: "dir" })
        if (level < depth) walk(childAbs, childRel, level + 1)
      } else if (stat.isFile()) {
        entries.push({ path: childRel, type: "file", size: stat.size })
      }
    }
  }
  walk(absDir, relativeDir, 1)
  return { path: relativeDir || ".", entries, truncated }
}

/** 原生只读探索工具（保留兼容；DataForge profile 默认裁剪原生工具目录）。 */
const NATIVE_READONLY_TOOLS = new Set(["read", "glob", "grep"])

function normalizeWorkspacePath(raw: string, label = "path"): string {
  const normalized = String(raw ?? "").replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
  if (normalized.includes("\0")) throw new ToolFailure("E_PATH_INVALID", `${label} 包含 NUL`)
  if (normalized.split("/").includes("..")) {
    throw new ToolFailure("E_PATH_TRAVERSAL", `E_PATH_TRAVERSAL: 只允许工作区内相对路径：${raw}`)
  }
  return normalized
}

function readWorkspaceFile(
  root: string,
  rawFile: string,
  range?: [number, number],
): { file: string; totalLines: number; lineStart: number; lineEnd: number; lines: string[]; truncated: boolean } {
  const file = normalizeWorkspacePath(rawFile, "file")
  if (!file || file === ".") throw new ToolFailure("E_ARGS", "file 不能为空")
  const absolute = resolveInsideWorkspace(root, file)
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(absolute)
  } catch {
    throw new ToolFailure("VDS_NOT_FOUND", `文件不存在: ${file}`)
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new ToolFailure("E_PATH_ESCAPE", `E_PATH_ESCAPE: 仅允许读取工作区内普通文件：${file}`)
  }
  const lines = fs.readFileSync(absolute, "utf8").split("\n")
  const maxLines = 800
  let [s, e] = range ?? [1, Math.min(lines.length, maxLines)]
  if (s < 1 || e < s || e > lines.length) {
    throw new ToolFailure("VDS_BAD_RANGE", `行区间非法: [${s}, ${e}]，文件共 ${lines.length} 行`)
  }
  if (s < 1) s = 1
  if (e - s + 1 > maxLines) e = s + maxLines - 1
  return {
    file,
    totalLines: lines.length,
    lineStart: s,
    lineEnd: e,
    lines: lines.slice(s - 1, e),
    truncated: e < lines.length,
  }
}

function includeMatcher(include: string | undefined): (file: string) => boolean {
  const raw = String(include ?? "").trim()
  if (!raw) return () => true
  if (!raw.includes("*") && !raw.includes("?")) return (file) => file.endsWith(raw)
  const pattern = raw
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
  const regex = new RegExp(`^${pattern}$`)
  return raw.includes("/") ? (file) => regex.test(file) : (file) => regex.test(path.basename(file))
}

function searchWorkspace(
  root: string,
  args: { pattern: string; path?: string; include?: string; maxMatches?: number },
): { matches: Array<{ file: string; line: number; text: string }>; totalMatches: number; truncated: boolean } {
  let regex: RegExp
  try {
    regex = new RegExp(String(args.pattern ?? ""))
  } catch (error) {
    throw new ToolFailure("E_ARGS", `pattern 正则非法: ${error instanceof Error ? error.message : String(error)}`)
  }
  const maxMatches = Math.max(1, Math.min(300, Math.trunc(args.maxMatches ?? 80)))
  const matches: Array<{ file: string; line: number; text: string }> = []
  let truncated = false
  let scannedFiles = 0
  const maxFiles = 2000
  const includes = includeMatcher(args.include)
  const visitFile = (absolute: string, rel: string): boolean => {
    if (scannedFiles >= maxFiles) {
      truncated = true
      return false
    }
    scannedFiles += 1
    if (!includes(rel)) return true
    let text: string
    try {
      const stat = fs.lstatSync(absolute)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2_000_000) return true
      text = fs.readFileSync(absolute, "utf8")
    } catch {
      return true
    }
    const lines = text.split("\n")
    for (let i = 0; i < lines.length; i += 1) {
      if (regex.test(lines[i] ?? "")) {
        if (matches.length >= maxMatches) {
          truncated = true
          return false
        }
        matches.push({ file: rel, line: i + 1, text: (lines[i] ?? "").slice(0, 400) })
      }
    }
    return true
  }
  const walk = (absoluteDir: string, relDir: string): boolean => {
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(absoluteDir, { withFileTypes: true })
    } catch {
      return true
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of dirents) {
      if (entry.name.startsWith(".")) continue
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name
      const childAbs = path.join(absoluteDir, entry.name)
      let stat: fs.Stats
      try {
        stat = fs.lstatSync(childAbs)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        if (!walk(childAbs, childRel)) return false
      } else if (stat.isFile()) {
        if (!visitFile(childAbs, childRel)) return false
      }
    }
    return true
  }

  const normalized = normalizeWorkspacePath(args.path ?? ".", "path")
  if (normalized === "" || normalized === ".") {
    walk(root, "")
  } else {
    const absolute = resolveInsideWorkspace(root, normalized)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(absolute)
    } catch {
      throw new ToolFailure("VDS_NOT_FOUND", `检索路径不存在: ${normalized}`)
    }
    if (stat.isSymbolicLink()) throw new ToolFailure("E_PATH_ESCAPE", `E_PATH_ESCAPE: 检索路径不能是符号链接: ${normalized}`)
    if (stat.isDirectory()) {
      assertSafeWorkspaceDirectory(root, normalized)
      walk(absolute, normalized)
    } else if (stat.isFile()) {
      visitFile(absolute, normalized)
    }
  }
  return { matches, totalMatches: matches.length, truncated }
}

function nativeReadonlyDenied(workspaceRoot: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined
  const record = args as Record<string, unknown>
  for (const key of ["file_path", "path"]) {
    const raw = record[key]
    if (typeof raw !== "string" || !raw.trim()) continue
    const value = raw.trim()
    if (value.includes("\0")) return `E_PATH_INVALID: ${key} 包含 NUL`
    const resolved = path.resolve(workspaceRoot, value)
    const relative = path.relative(workspaceRoot, resolved)
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return `E_PATH_TRAVERSAL: ${key} 只能访问工作区内路径: ${value}`
    }
  }
  return undefined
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

const MANAGED_TOOL_PREFIXES = ["df-", "vds_", "docs_", "code_", "onto_", "data_", "sandbox_", "semspec_", "compile_", "struct_", "watcher_", "orchestrator_", "analyzer_", "workspace_"]

/** data_* 为 df-data-mode 注册的受管工具（data-agent/data 模式），与 vds 前缀、df 前缀同等放行；
 * 其执行层仍由 requiresMode="data" 复查，不会泄漏到 docs/code/onto 会话。 */
export function isManagedTool(name: string): boolean {
  return MANAGED_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
}

/** 模式白名单（01/02 §1 硬约束的物理隔离点）：
 * docs 模式无代码工具；code 模式物理无 markdown 文档读取/写入工具。 */
const DOCS_ONLY_TOOLS = new Set(["vds_readOutline", "vds_readBlock", "vds_searchBlocks", "vds_patchLines", "vds_insertModule", "vds_insertFence", "vds_commitVersion", "vds_getUserEdits"])
const CODE_ONLY_TOOLS = new Set(["vds_codeOutline", "vds_readCodeRange", "vds_searchCode", "vds_patchCode", "vds_newCodeFile", "vds_commitCodeVersion"])
/** 只读工作区工具：除 docs/code 外还向 review 只读会话开放（review 不继承任何写工具）。 */
const REVIEW_READONLY_TOOLS = new Set(["workspace_list", "workspace_read", "workspace_search"])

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
    const exec = rawExec as { name?: string; agent?: Parameters<typeof requireSession>[0]; arguments?: unknown }
    const name = String(exec?.name ?? "")
    if (!hasDataForgeRuntime()) return undefined
    if (isManagedTool(name)) return undefined
    let session: ReturnType<typeof requireSession>
    try {
      session = requireSession(exec.agent)
    } catch (error) {
      return `E_SESSION_CONTEXT_MISSING: ${error instanceof Error ? error.message : String(error)}`
    }
    if (NATIVE_READONLY_TOOLS.has(name)) {
      const allowed = isDocsAgent({ agent: exec.agent }) || isCodeAgent({ agent: exec.agent })
      if (!allowed) return `E_TOOL_FORBIDDEN: 当前会话无权使用原生 ${name}（仅 docs/code 轮次允许只读探索）`
      const denied = nativeReadonlyDenied(session.workspaceRoot, exec.arguments)
      if (denied) return denied
      return undefined
    }
    // 写入/执行类原生工具一律禁用，避免绕过版本链、规范校验与审计。
    return `E_TOOL_FORBIDDEN: DataForge 会话仅允许受管 vds_*/df-* 工具与只读 read/glob/grep/workspace_list；原生 ${name} 不可用`
  })

  const all = buildTools(store, config)
  // patchBatch 为共享工具，但执行层会再按 artifact/file 类型复查模式。
  const shared = all.filter((t) => !DOCS_ONLY_TOOLS.has(t.name) && !CODE_ONLY_TOOLS.has(t.name))
  registerTools(ctx, shared.filter((t) => !REVIEW_READONLY_TOOLS.has(t.name)), {
    requiresMode: "docs-or-code",
  })
  // 只读工作区工具额外开放给 review 只读会话；docs/code 的可见集合与执行行为保持不变。
  registerTools(ctx, shared.filter((t) => REVIEW_READONLY_TOOLS.has(t.name)), {
    requiresMode: "docs-or-code-or-review",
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
