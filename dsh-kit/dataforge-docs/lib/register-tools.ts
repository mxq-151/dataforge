// @ts-nocheck
/** 把 docs 角色注册为 DSH 原生工具，并复用 guardTool 的状态硬闸门。 */
import { guardTool, allowedToolNames, loadStateRecord, markFinalized } from "../../../agentkit/agents/shared/state-guard"
import { BackendContext } from "../../../agentkit/agents/shared/lib/backend"
import { httpRequestScope } from "../../../agentkit/agents/shared/lib/http"
import { getDshDocsAgentSpec } from "../../../agentkit/agents/shared/dsh-docs-spec"
import { zodToDshJsonSchema, parseWithZod } from "./schema"
import { bindingForAgent, loadBackendContext, cachedPublishVersion } from "./runtime-context"
import { rememberFinalizeArgs } from "./finalize-capture"
import { validateFinalize } from "./finalize"
import { postDshEvent } from "./bridge-client"

const ROLE_IDS = ["docs-agent", "req-writer", "req-reviewer", "data-designer", "design-reviewer"]
const OUTPUT = {
  // RC.5 的 output schema 不接受 type:'json'；execute 返回规范 JSON 字符串。
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: String(value) }],
}

function resultText(result) {
  if (typeof result === "string") return result
  return JSON.stringify(result)
}

export function registerDocsTools(ctx, options) {
  const specs = Object.fromEntries(ROLE_IDS.map(id => [id, getDshDocsAgentSpec(id)]))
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
      output: OUTPUT,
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

        if (tool.name === "docs-dispatch") {
          return resultText(await options.dispatch(args, exec, binding, spec))
        }
        if (tool.finalize && !spec.root) rememberFinalizeArgs(exec.callId, args)

        const backendContext = await loadBackendContext(binding, binding.turnId)
        const apiHost = backendContext.apiHost
        const authToken = backendContext.authToken
        const rootSessionId = binding.parentDataforgeSessionId ?? binding.dataforgeSessionId
        let publishVersion = cachedPublishVersion(rootSessionId) ?? binding.publishVersion

        return httpRequestScope(
          {
            apiHost,
            authToken,
            userKey: backendContext.identity?.userKey,
            hostKey: backendContext.identity?.hostKey ?? apiHost,
            projectRoot: binding.workspace,
          },
          async () => {
            const backend = new BackendContext({ apiHost, authToken, publishVersion, writeProcessEnv: false })
            if (publishVersion === undefined && apiHost) {
              publishVersion = await backend.ensurePublishVersion()
              if (publishVersion !== undefined) cachedPublishVersion(rootSessionId, publishVersion)
            }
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
                return resultText({ ok: false, code: "E_STATE_TOOL", message: `阶段 ${state} 不允许 ${tool.name}` })
              }
              if (!spec.root) {
                const problems = spec.guard.finalizeGuard?.(args, facts, {
                  sessionId, workspace: binding.workspace, directory: binding.workspace,
                }) ?? []
                if (problems.length > 0) {
                  return resultText({ ok: false, code: "E_STATE_FACTS", message: `finalize 缺少条件：${problems.join(", ")}` })
                }
                // 与旧 runner 一致：业务 finalize 成功后才允许 child turn 结束。
                markFinalized(sessionId, spec.guard)
                return resultText({ ok: true, ...args })
              }
              const result = await validateFinalize({
                spec, sessionId, workspace: binding.workspace, input: args, publishVersion,
              })
              if (!result.ok) return resultText(result)
              await options.onRootFinalized?.(binding, result.output)
              return resultText({ ok: true, ...result.output })
            }

            const envelope = options.envelopeOf(binding)
            await postDshEvent(envelope.bridgeUrl, {
              type: "tool.started",
              dataforgeSessionId: rootSessionId,
              callId: String(exec.callId),
              tool: tool.name,
              agentId: binding.agentId,
            })
            const result = await guarded.execute(args, context)
            let parsed
            try { parsed = typeof result === "string" ? JSON.parse(result) : result } catch { parsed = null }
            if (parsed?.ok !== false && /write|submit|merge|finalize/i.test(tool.name)) {
              options.markActivity?.(binding, { writeOccurred: true })
            }
            await postDshEvent(envelope.bridgeUrl, {
              type: parsed?.ok === false ? "tool.failed" : "tool.succeeded",
              dataforgeSessionId: rootSessionId,
              callId: String(exec.callId),
              tool: tool.name,
              agentId: binding.agentId,
              output: resultText(result).slice(0, 8000),
              error: parsed?.ok === false ? parsed.message : undefined,
            })
            return resultText(result)
          },
        )
      },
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
