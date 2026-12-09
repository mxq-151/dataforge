// @ts-nocheck
/** 把 docs 角色注册为 DSH 原生工具，并复用 guardTool 的状态硬闸门。 */
import { guardTool, allowedToolNames, loadStateRecord, markFinalized, assertStageReady } from "../tools/state-guard"
import { BackendContext, sanitizeForLlm } from "../lib/backend"
import { httpRequestScope, toolError } from "../lib/http"
import { withPublishVersionPin } from "../lib/ontology"
import { CODED_AGENT_IDS, getDshAgentSpec } from "../dsh-agent-spec"
import { zodToDshJsonSchema, parseWithZod } from "./schema"
import { bindingForAgent, loadBackendContext, ensurePinnedPublishVersion, publishPinError } from "./runtime-context"
import { postDshEvent } from "./bridge-client"
import { canonicalToolValue, outputOf } from "./tool-output"

const ROLE_IDS = CODED_AGENT_IDS
const PUBLISH_ASSET_READ_TOOLS = new Set([
  "docs-discover-context",
  "docs-ontology-relations",
  "docs-ontology-infer",
  "code-context",
  "onto-search-resources",
  "onto-infer",
])
/**
 * 这些工具自身负责缺版本降级（返回 warning + 空已有资产），不能在闸门处
 * 统一硬拦截，否则首次建模会永久停在 load-existing。
 */
const PUBLISH_VERSION_OPTIONAL_TOOLS = new Set(["onto-load-existing"])
/** 执行轨迹只需要标题摘要；避免把整篇文档/代码正文重复经事件桥发送。 */
function eventToolInput(input) {
  try {
    const text = JSON.stringify(input ?? {}, (_key, value) => {
      if (typeof value === "string" && value.length > 500) return `${value.slice(0, 500)}…`
      if (Array.isArray(value) && value.length > 20) {
        return [...value.slice(0, 20), `…另有 ${value.length - 20} 项`]
      }
      return value
    })
    return JSON.parse(text)
  } catch {
    return {}
  }
}

export function registerDocsTools(ctx, options) {
  const specs = Object.fromEntries(ROLE_IDS.map(id => [id, getDshAgentSpec(id)]))
  const allTools = new Map()
  for (const spec of Object.values(specs)) {
    for (const tool of spec.tools) {
      if (!allTools.has(tool.name)) allTools.set(tool.name, tool)
    }
  }

  // 每个名字只注册一次。执行时按 binding.agentId 选择当前角色的 schema/guard，
  // 避免同名工具在 root/child 多轮注册导致 DSH 重复定义。
  for (const [toolName, representative] of allTools) {
    const parameters = zodToDshJsonSchema(representative.inputSchema)
    const definition = {
      name: toolName,
      description: representative.description,
      parameters,
      output: outputOf(representative),
      isConcurrencySafe: () => false,
      async execute(rawArgs, exec) {
        const binding = bindingForAgent(exec.agent)
        if (!binding) throw new Error("E_AGENT_BINDING: 当前 agent 未绑定到 docs 角色")
        const spec = specs[binding.agentId]
        const tool = spec?.tools.find(item => item.name === toolName)
        if (!spec || !tool) throw new Error(`E_TOOL_ROLE: ${binding.agentId} 无权使用 ${toolName}`)
        const guarded = tool.finalize ? null : guardTool(spec.guard, tool.name, tool.legacy)
        const args = parseWithZod(tool.inputSchema, rawArgs)
        const sessionId = binding.dataforgeSessionId
        const state = loadStateRecord(sessionId, spec.guard).state
        const facts = loadStateRecord(sessionId, spec.guard).facts

        if (tool.dispatch === true) {
          // docs root 的首个动作通常就是 dispatch：先完成 current 初始化并持久化，
          // 否则新建 child 会继承不到版本。桥上下文不可用时不改变 dispatch 原有行为。
          try {
            const backendContext = await loadBackendContext(binding, binding.turnId)
            await httpRequestScope(
              {
                apiHost: backendContext.apiHost,
                authToken: backendContext.authToken,
                userKey: backendContext.identity?.userKey,
                hostKey: backendContext.identity?.hostKey ?? backendContext.apiHost,
                projectRoot: binding.workspace,
              },
              async () => {
                const backend = new BackendContext({
                  apiHost: backendContext.apiHost,
                  authToken: backendContext.authToken,
                  writeProcessEnv: false,
                })
                await ensurePinnedPublishVersion(binding, backend)
              },
            )
          } catch {
            // 真正的资产工具会返回统一错误；dispatch 自身仍按原状态机执行。
          }
          return canonicalToolValue(await options.dispatch(args, exec, binding, spec))
        }

        const backendContext = await loadBackendContext(binding, binding.turnId)
        const apiHost = backendContext.apiHost
        const authToken = backendContext.authToken
        const rootSessionId = binding.parentDataforgeSessionId ?? binding.dataforgeSessionId

        return httpRequestScope(
          {
            apiHost,
            authToken,
            userKey: backendContext.identity?.userKey,
            hostKey: backendContext.identity?.hostKey ?? apiHost,
            projectRoot: binding.workspace,
          },
          async () => {
            const backend = new BackendContext({ apiHost, authToken, writeProcessEnv: false })
            const pinned = await ensurePinnedPublishVersion(binding, backend)
            const publishVersion = typeof pinned === "number" && pinned > 0 ? pinned : undefined
            const resolutionError = pinned === undefined ? publishPinError(binding, pinned) : undefined
            if ((pinned === undefined || pinned === 0) && PUBLISH_ASSET_READ_TOOLS.has(tool.name) && !PUBLISH_VERSION_OPTIONAL_TOOLS.has(tool.name)) {
              return canonicalToolValue({
                ok: false,
                ...(pinned === 0
                  ? { code: "E_PUBLISH_VERSION_MISSING", message: "当前 run 尚未钉定可用发布版；请先发布本体，或新建任务并重新固定发布版。" }
                  : resolutionError),
              })
            }
            return withPublishVersionPin({ version: publishVersion, resolutionError }, async () => {
            const context = {
              sessionID: sessionId,
              messageID: String(exec.callId ?? ""),
              callID: String(exec.callId ?? ""),
              agent: binding.agentId,
              directory: binding.workspace,
              worktree: binding.workspace,
              input: options.runInputFor(binding),
              guardFacts: facts,
              signal: exec.signal,
              backend,
              publishVersion,
            }
            if (tool.finalize) {
              if (!allowedToolNames(spec.guard, state).includes(tool.name)) {
                return canonicalToolValue({ ok: false, code: "E_STATE_TOOL", message: `阶段 ${state} 不允许 ${tool.name}` })
              }
              if (!spec.root) {
                const problems = spec.guard.finalizeGuard?.(args, facts, {
                  sessionId, workspace: binding.workspace, directory: binding.workspace,
                }) ?? []
                if (problems.length > 0) {
                  return canonicalToolValue({ ok: false, code: "E_STATE_FACTS", message: `finalize 缺少条件：${problems.join(", ")}` })
                }
                // 业务 finalize 成功后才允许 child turn 结束。
                const finalized = await options.business?.childFinalize?.({
                  binding, args, facts, workspace: binding.workspace,
                })
                if (finalized && finalized.ok === false) return canonicalToolValue(finalized)
                const finalizeOutput = { ...args, ...(finalized?.output ?? {}) }
                markFinalized(sessionId, spec.guard)
                exec.concludeTurn?.()
                return canonicalToolValue({ ok: true, ...finalizeOutput })
              }
              // docs 走服务端契约 + hash 校验；其他 root agent 走通用阶段与业务 finalize。
              if (spec.id !== "docs-agent") {
                const problems = spec.guard.finalizeGuard?.(args, facts, {
                  sessionId, workspace: binding.workspace, directory: binding.workspace,
                }) ?? []
                if (problems.length > 0) {
                  return canonicalToolValue({ ok: false, code: "E_STATE_FACTS", message: `finalize 缺少条件：${problems.join(", ")}` })
                }
                const missing = assertStageReady(spec.guard, state, facts, true, binding.workspace, { sessionId })
                if (missing.length > 0) {
                  return canonicalToolValue({
                    ok: false,
                    code: "E_STATE_FACTS",
                    message: `finalize 缺少有效产物/审查证据：${[...new Set(missing)].join(", ")}`,
                  })
                }
                // onto 等 agent 的 finalize 需要读取会话态；业务 execute 仍是唯一事实源。
                const finalizeTool = spec.tools.find(item => item.finalize)
                let output = { ...args }
                if (finalizeTool?.legacy?.execute) {
                  // 与普通 raw 工具一致：尊重工具显式声明的大结果预算。
                  // onto-finalize 的完整 model 是宿主落库的权威产物，不能在这里截断。
                  const finalizeBudget = finalizeTool.raw?.maxResultBytes
                    ? { maxBytes: finalizeTool.raw.maxResultBytes }
                    : undefined
                  const raw = await finalizeTool.legacy.execute(args, {
                    sessionID: sessionId,
                    runId: sessionId,
                    agentId: binding.agentId,
                    state,
                    workspace: binding.workspace,
                    backend: null,
                    input: options.runInputFor(binding),
                    guardFacts: facts,
                    signal: exec.signal,
                    publishVersion,
                  })
                  // raw 可能是已按大预算序列化的字符串；直接解析，不能再次默认裁剪。
                  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
                  if (parsed?.ok === false) return canonicalToolValue(parsed)
                  output = { ...(parsed ?? {}) }
                }
                markFinalized(sessionId, spec.guard)
                const safeOutput = sanitizeForLlm(output)
                await options.onRootFinalized?.(binding, safeOutput)
                exec.concludeTurn?.()
                return canonicalToolValue({
                  ok: true,
                  ...(safeOutput && typeof safeOutput === "object" && !Array.isArray(safeOutput)
                    ? safeOutput
                    : { data: safeOutput }),
                })
              }
              if (!options.business?.rootFinalize) {
                return canonicalToolValue({ ok: false, code: "E_FINALIZE_UNAVAILABLE", message: "当前 Agent 未注册业务 finalize" })
              }
              const result = await options.business.rootFinalize({
                spec, sessionId, workspace: binding.workspace, input: args, publishVersion,
              })
              if (!result.ok) return canonicalToolValue(result)
              const safeOutput = sanitizeForLlm(result.output)
              await options.onRootFinalized?.(binding, safeOutput)
              exec.concludeTurn?.()
              return canonicalToolValue({
                ok: true,
                ...(safeOutput && typeof safeOutput === "object" && !Array.isArray(safeOutput)
                  ? safeOutput
                  : { data: safeOutput }),
              })
            }

            const envelope = options.envelopeOf(binding)
            await postDshEvent(envelope.bridgeUrl, sanitizeForLlm({
              type: "tool.started",
              dataforgeSessionId: rootSessionId,
              callId: String(exec.callId),
              tool: tool.name,
              agentId: binding.agentId,
              dispatchId: binding.dispatchId,
              childSessionId: binding.dataforgeSessionId,
              parentSessionId: binding.parentDataforgeSessionId,
              input: eventToolInput(args),
            }))
            let result
            try {
              result = await guarded.execute(args, context)
            } catch (error) {
              result = toolError(error)
            }
            let parsed
            try { parsed = typeof result === "string" ? JSON.parse(result) : result } catch { parsed = null }
            if (parsed?.ok !== false && /write|submit|merge|finalize/i.test(tool.name)) {
              options.markActivity?.(binding, { writeOccurred: true })
            }
            const safeResult = canonicalToolValue(result)
            // finalize 的完整模型只走宿主事件/终态回执，不把大JSON再次塞进模型时间线。
            // DSH 工具返回保留业务结果；事件桥的展示副本仍按 8KB 截断。
            await postDshEvent(envelope.bridgeUrl, sanitizeForLlm({
              type: parsed?.ok === false ? "tool.failed" : "tool.succeeded",
              dataforgeSessionId: rootSessionId,
              callId: String(exec.callId),
              tool: tool.name,
              agentId: binding.agentId,
              dispatchId: binding.dispatchId,
              childSessionId: binding.dataforgeSessionId,
              parentSessionId: binding.parentDataforgeSessionId,
              output: JSON.stringify(safeResult).slice(0, 8000),
              error: parsed?.ok === false ? parsed.message : undefined,
            }))
            return canonicalToolValue(result)
            })
          },
        )
      },
    }
    const execute = definition.execute
    definition.execute = async (rawArgs, exec) => {
      try {
        return await execute(rawArgs, exec)
      } catch (error) {
        return canonicalToolValue(toolError(error))
      }
    }
    ctx.tools.register(definition, {
      when: ({ agent }) => {
        const binding = bindingForAgent(agent)
        const spec = binding ? specs[binding.agentId] : null
        const tool = spec?.tools.find(item => item.name === toolName)
        if (!binding || !spec || !tool) return false
        const { state } = loadStateRecord(binding.dataforgeSessionId, spec.guard)
        return allowedToolNames(spec.guard, state).includes(toolName)
      },
    })
  }
}
