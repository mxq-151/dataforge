/** DataForge v3 ACP 会话绑定读取、桥上下文与工作区路径安全。 */
import fs from "node:fs"
import path from "node:path"
import { agentSessionId, currentAgent, type AgentLike } from "./execution"
import { DATAFORGE_SESSION_CONTEXT_VERSION, type DshSessionContext } from "../../../theia-ext/src/common/agent/dsh-session-context"
import { ToolFailure, ErrCodes } from "../shared/errors"

export interface ResolvedSession {
  context: DshSessionContext
  workspaceRoot: string
}

const CONTEXT_DIR = "dataforge-session-contexts"
const cache = new Map<string, { mtimeMs: number; context: DshSessionContext }>()
const runContextCache = new Map<string, { expiresAt: number; value: BackendRunContext }>()

export interface BackendRunContext {
  apiHost?: string
  authToken?: string
  identity?: Record<string, unknown>
}

function contextHome(): string {
  const explicit = process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR?.trim()
  if (explicit) return explicit
  const dshHome = process.env.DSH_HOME?.trim()
  if (dshHome) return path.join(dshHome, CONTEXT_DIR)
  throw new ToolFailure(ErrCodes.E_ARGS, "E_SESSION_CONTEXT_UNAVAILABLE: 缺少 DSH_HOME/会话上下文目录")
}

function validate(raw: unknown, acpSessionId: string): DshSessionContext {
  const value = raw as Partial<DshSessionContext> | null
  if (!value || value.schemaVersion !== DATAFORGE_SESSION_CONTEXT_VERSION) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_SESSION_CONTEXT_VERSION: ${acpSessionId} 缺少 v3 会话绑定，请新建会话后重试`)
  }
  if (value.acpSessionId !== acpSessionId || typeof value.dataforgeSessionId !== "string" ||
      typeof value.turnId !== "string" || typeof value.workspace !== "string" ||
      !["docs", "code", "onto", "data"].includes(value.mode ?? "") || typeof value.bridgeUrl !== "string") {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_SESSION_CONTEXT_INVALID: ${acpSessionId} 的会话绑定不完整或与当前 ACP 会话不一致`)
  }
  // data 模式的数据源上下文由数据探索页选择框写入；形状错误必须 fail closed，
  // 不能静默降级成“未选择数据源”而让插件误报。
  const datasource = value.datasource
  if (datasource !== undefined && (
    typeof datasource !== "object" || datasource === null ||
    typeof datasource.name !== "string" || !datasource.name.trim() ||
    typeof datasource.engineType !== "string" || !datasource.engineType.trim()
  )) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_SESSION_CONTEXT_INVALID: ${acpSessionId} 的数据源上下文缺少 name/engineType`)
  }
  return value as DshSessionContext
}

export function readSessionContext(acpSessionId: string): DshSessionContext | null {
  if (!acpSessionId) return null
  const file = path.join(contextHome(), `s-${encodeURIComponent(acpSessionId)}.json`)
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    cache.delete(acpSessionId)
    return null
  }
  const cached = cache.get(acpSessionId)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.context
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_SESSION_CONTEXT_INVALID: 无法读取 ${acpSessionId} 的会话绑定：${error instanceof Error ? error.message : String(error)}`)
  }
  const context = validate(raw, acpSessionId)
  cache.set(acpSessionId, { mtimeMs: stat.mtimeMs, context })
  return context
}

/** 有绑定返回绑定；明确无绑定返回 null。真实 DataForge 调用方必须 require。 */
export function sessionContextForAgent(agent?: AgentLike): DshSessionContext | null | undefined {
  const id = agentSessionId(agent)
  if (!id) return undefined
  try {
    return readSessionContext(id)
  } catch (error) {
    // 版本/形状错误必须 fail closed，不能被误当成独立宿主而回退 cwd。
    if (error instanceof ToolFailure && error.code === ErrCodes.E_ARGS && String(error.message).includes("E_SESSION_CONTEXT_VERSION")) {
      return null
    }
    throw error
  }
}

export function requireSession(agent?: AgentLike): ResolvedSession {
  const actual = agent ?? currentAgent()
  const acpSessionId = agentSessionId(actual)
  if (!acpSessionId) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_AGENT_SESSION: 当前工具调用缺少 ACP session id")
  }
  const context = readSessionContext(acpSessionId)
  if (!context) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_SESSION_CONTEXT_MISSING: ${acpSessionId} 尚未绑定 DataForge 工作区，请新建会话后重试`)
  }
  const cwd = actual?.session?.header?.cwd
  if (cwd && path.resolve(cwd) !== path.resolve(context.workspace)) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_SESSION_WORKSPACE_MISMATCH: ACP cwd 与 DataForge 会话工作区不一致，拒绝跨目录访问")
  }
  return { context, workspaceRoot: path.resolve(context.workspace) }
}

/** 独立测试/本地 CLI 的显式配置；绝不在 DataForge 绑定缺失时作为回退。 */
export function resolveWorkspaceForAgent(config?: Record<string, unknown>, agent?: AgentLike): string {
  if (hasDataForgeRuntime()) return requireSession(agent).workspaceRoot
  const configured = config?.workspaceRoot
  if (typeof configured === "string" && configured.trim()) return path.resolve(configured)
  const session = sessionContextForAgent(agent)
  if (session) return path.resolve(session.workspace)
  throw new ToolFailure(ErrCodes.E_ARGS, "E_WORKSPACE_REQUIRED: 缺少 DataForge 会话绑定或显式 workspaceRoot")
}

export function hasDataForgeRuntime(): boolean {
  return Boolean(process.env.DATAFORGE_DSH_BRIDGE_URL || process.env.DATAFORGE_DSH_SESSION_CONTEXT_DIR)
}

export async function fetchBackendRunContext(context: DshSessionContext): Promise<BackendRunContext> {
  const key = `${context.dataforgeSessionId}:${context.turnId}`
  const cached = runContextCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  const bridgeToken = process.env.DATAFORGE_DSH_BRIDGE_TOKEN
  if (!bridgeToken) throw new ToolFailure(ErrCodes.ONT_403_ROLE, "E_CONTEXT_BRIDGE_AUTH: 缺少 DataForge 上下文桥能力 token")
  const url = new URL("/v1/run-context", context.bridgeUrl)
  url.searchParams.set("dataforgeSessionId", context.dataforgeSessionId)
  url.searchParams.set("turnId", context.turnId)
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${bridgeToken}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    throw new ToolFailure(ErrCodes.ONT_BACKEND_ERROR, `E_CONTEXT_BRIDGE: 读取本轮后端上下文失败（HTTP ${response.status}）`)
  }
  const value = await response.json() as BackendRunContext
  runContextCache.set(key, { value, expiresAt: Date.now() + 60 * 60_000 })
  return value
}

export async function backendForCurrentSession(config?: Record<string, unknown>, agent?: AgentLike): Promise<{ apiHost: string; authToken?: string; publishVersion?: number }> {
  if (hasDataForgeRuntime()) {
    const { context } = requireSession(agent)
    const backend = await fetchBackendRunContext(context)
    return {
      apiHost: backend.apiHost ?? "http://localhost:8082",
      ...(backend.authToken ? { authToken: backend.authToken } : {}),
      ...(typeof config?.publishVersion === "number" ? { publishVersion: config.publishVersion } : {}),
    }
  }
  const apiHost = typeof config?.apiHost === "string" && config.apiHost
    ? config.apiHost
    : process.env.DATAFORGE_API_HOST || "http://localhost:8082"
  const authToken = typeof config?.docsAuthToken === "string"
    ? config.docsAuthToken
    : typeof config?.codeAuthToken === "string"
      ? config.codeAuthToken
      : process.env.DATAFORGE_AUTH_TOKEN
  const publishRaw = config?.publishVersion ?? process.env.DF_PUBLISH_VERSION
  return {
    apiHost,
    ...(authToken ? { authToken } : {}),
    publishVersion: typeof publishRaw === "number" ? publishRaw : typeof publishRaw === "string" && publishRaw ? Number(publishRaw) : undefined,
  }
}

/** 内部状态目录：每个已存在组件都必须是工作区内真实目录，拒绝任何符号链接。 */
export function assertSafeWorkspaceDirectory(root: string, relativePath: string): string {
  const absolute = resolveInsideWorkspace(root, relativePath)
  const realRoot = fs.realpathSync(root)
  const relParts = path.relative(path.resolve(root), absolute).split(path.sep).filter(Boolean)
  let cursor = realRoot
  for (const part of relParts) {
    cursor = path.join(cursor, part)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(cursor)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区内部目录包含符号链接或非目录组件：${relativePath}`)
    }
    const real = fs.realpathSync(cursor)
    const rel = path.relative(realRoot, real)
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区目录指向外部：${relativePath}`)
    }
  }
  return absolute
}

/** 内部普通文件：父目录必须安全，目标若已存在则不能是符号链接或非普通文件。 */
export function assertSafeWorkspaceFile(root: string, relativePath: string): string {
  const absolute = resolveInsideWorkspace(root, relativePath)
  const rel = path.relative(path.resolve(root), absolute)
  const parent = path.dirname(rel)
  if (parent && parent !== ".") assertSafeWorkspaceDirectory(root, parent)
  let stat: fs.Stats | undefined
  try { stat = fs.lstatSync(absolute) } catch { stat = undefined }
  if (stat?.isSymbolicLink() || (stat && !stat.isFile())) {
    throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区文件不允许符号链接或非普通文件：${relativePath}`)
  }
  return absolute
}

/** 安全递归列出工作区文件：任何符号链接、非普通文件或父目录逃逸都 fail closed。 */
export function listWorkspaceFiles(root: string, relativeDir: string): string[] {
  const directory = assertSafeWorkspaceDirectory(root, relativeDir)
  const realRoot = fs.realpathSync(root)
  const output: string[] = []
  const walk = (absoluteDir: string, relative: string): void => {
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const childRel = relative ? `${relative}/${entry.name}` : entry.name
      const childAbs = path.join(absoluteDir, entry.name)
      const stat = fs.lstatSync(childAbs)
      if (stat.isSymbolicLink()) {
        throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 工作区扫描拒绝符号链接：${childRel}`)
      }
      if (stat.isDirectory()) {
        assertSafeWorkspaceDirectory(realRoot, childRel)
        walk(childAbs, childRel)
      } else if (stat.isFile()) {
        assertSafeWorkspaceFile(realRoot, childRel)
        output.push(childAbs)
      }
    }
  }
  walk(directory, relativeDir)
  return output
}

export function resolveInsideWorkspace(root: string, relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath || relativePath.includes("\0")) {
    throw new ToolFailure(ErrCodes.E_ARGS, "E_PATH_INVALID: 文件路径不能为空或包含 NUL")
  }
  const normalized = relativePath.replaceAll("\\", "/")
  if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized) || normalized.split("/").includes("..")) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_TRAVERSAL: 只允许工作区内相对路径：${relativePath}`)
  }
  const absolute = path.resolve(root, normalized)
  const relative = path.relative(path.resolve(root), absolute)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_TRAVERSAL: 路径越过工作区：${relativePath}`)
  }
  const realRoot = fs.realpathSync(root)
  let cursor = absolute
  const missing: string[] = []
  while (true) {
    let stat: fs.Stats | undefined
    try { stat = fs.lstatSync(cursor) } catch { stat = undefined }
    // existsSync 会把悬空符号链接当成“不存在”；这里必须识别并拒绝。
    if (stat?.isSymbolicLink()) {
      throw new ToolFailure(ErrCodes.E_PATH_ESCAPE, `E_PATH_ESCAPE: 路径包含悬空或外部符号链接：${relativePath}`)
    }
    if (stat) break
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    missing.unshift(path.basename(cursor))
    cursor = parent
  }
  const realParent = fs.realpathSync(cursor)
  const realTarget = path.resolve(realParent, ...missing)
  const realRelative = path.relative(realRoot, realTarget)
  if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new ToolFailure(ErrCodes.E_ARGS, `E_PATH_ESCAPE: 符号链接目标越过工作区：${relativePath}`)
  }
  return absolute
}
