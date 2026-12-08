// @ts-nocheck
/**
 * 从 DSH 会话日志读取 child finalize，替代进程内 tools/result 观察器。
 *
 * DSH 的 tool/call 事件保存模型原始 arguments，tool/result 保存正式结果；
 * 两者用 callId 配对。会话日志是权威来源，进程重启后仍可读。
 */

function parseArguments(raw) {
  if (typeof raw !== "string" || !raw) return undefined
  try {
    const value = JSON.parse(raw)
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * 读取 child 会话中最后一次成功的 finalize 调用。
 * 返回 null 表示没有可用的 finalize；返回 { error } 表示最后一次 finalize 失败。
 */
let boundQuery
let sessionApi

/** apply 阶段先绑定服务实例，避免运行期上下文拿不到可选服务。 */
export function bindSessionQuery(ctx) {
  boundQuery = ctx?.sessionQuery ?? ctx?.get?.("sessionQuery") ?? boundQuery
  return boundQuery
}

export function getSessionQuery(ctx) {
  return boundQuery ?? ctx?.get?.("sessionQuery") ?? ctx?.sessionQuery
}

export function loadedDshSessionApi() {
  return sessionApi
}

/**
 * 动态加载 DSH 的 session 模块。插件不能静态 import @deepseek-ai/*，
 * 也不能用 require 加载 ESM；只能从 DSH CLI 位置 resolve 后 import。
 */
export async function loadDshSessionApi() {
  if (sessionApi) return sessionApi
  try {
    const { createRequire } = await import("node:module")
    const { pathToFileURL } = await import("node:url")
    const requireFromDsh = createRequire(process.argv[1] || process.execPath)
    const resolved = requireFromDsh.resolve("@deepseek-ai/dsh-session")
    sessionApi = await import(pathToFileURL(resolved).href)
  } catch (error) {
    sessionApi = null
  }
  return sessionApi
}

function queryService(ctx) {
  return getSessionQuery(ctx)
}

export async function readChildFinalize(ctx, childSessionId, finalizeTool) {
  const query = queryService(ctx)
  if (!query || typeof query.readSession !== "function") {
    throw new Error("E_SESSION_QUERY_UNAVAILABLE: 当前 DSH 未提供 sessionQuery.readSession，无法读取 finalize")
  }
  const snapshot = await query.readSession(childSessionId)
  const calls = new Map()
  const results = new Map()
  for (const event of snapshot?.events ?? []) {
    const data = event?.data
    if (event?.type === "tool/call" && data?.name === finalizeTool) {
      calls.set(String(data.callId), data)
    } else if (event?.type === "tool/result" && data?.message?.toolCallId !== undefined) {
      results.set(String(data.message.toolCallId), data)
    }
  }
  for (const [callId, call] of [...calls.entries()].reverse()) {
    const result = results.get(callId)
    if (!result) continue
    if (result.message?.isError === true) {
      return {
        ok: false,
        callId,
        code: result.error?.code ?? "E_CHILD_FINALIZE_FAILED",
        message: result.error?.reason ?? result.error?.message ?? "finalize 工具返回失败",
      }
    }
    const args = parseArguments(call.arguments)
    if (!args) continue
    return { ok: true, callId, args }
  }
  return null
}

/** 找出父会话下的直接 child 会话 id，用于崩溃后按 childId 反查。 */
export async function listChildSessionIds(ctx, parentSessionId) {
  const query = queryService(ctx)
  if (!query || typeof query.listSessions !== "function") return []
  const records = await query.listSessions()
  return (records ?? [])
    .filter(record => String(record?.header?.parentSession ?? "") === parentSessionId)
    .map(record => String(record.header.id))
}
