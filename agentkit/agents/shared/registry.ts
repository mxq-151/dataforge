/**
 * 代码智能体注册表：把五个 agent 的定义、状态机、finalize 契约装配成可运行单元。
 */
import { z } from "zod"
import type { LegacyToolDefinition } from "./lib/opencode"
import { toolFail, toolOk } from "./lib/http"
import { dispatchToolName, guardTool, type GuardConfig } from "./state-guard"
import { BackendContext } from "./lib/backend"
import type { ToolDefinition } from "../types"
import { docsAgent, docsFinalize } from "../docs-agent/docs-agent"
import { docsGuard } from "../docs-agent/state"
import { DOCS_SUBAGENTS } from "../docs-agent/doc-subagents"
import { codeAgent, codeFinalize } from "../code-agent/code-agent"
import { codeGuard } from "../code-agent/state"
import { dataAgent, dataFinalize } from "../data-agent/data-agent"
import { dataGuard } from "../data-agent/state"
import { ontoAgent, ontoFinalize } from "../onto-agent/onto-agent"
import { ontoGuard } from "../onto-agent/state"
import { taskAgent, taskFinalize } from "../task-agent/task-agent"
import { taskGuard } from "../task-agent/state"
import { TASK_SUBAGENTS } from "../task-agent/task-subagents"
import { taskContextManager } from "../task-agent/context"
import { docsContextManager } from "../docs-agent/context"
import { CODE_SUBAGENTS } from "../code-agent/code-subagents"
import { defaultContextManager, type SubagentContextManager } from "./context-manager"
import type { SubAgentSpec } from "./subagent"

let backend: BackendContext | undefined
function getBackend(): BackendContext {
  if (!backend) {
    backend = new BackendContext({
      apiHost: process.env.DATAFORGE_API_HOST,
      authToken: process.env.DATAFORGE_AUTH_TOKEN,
    })
  }
  return backend
}

/**
 * 宿主在启动引擎时拿到的是渲染进程登录令牌，只注入了 sidecar 进程环境；
 * agents-core 由 Theia 后端进程动态加载，必须显式同步同一后端上下文。
 * 否则工具会报「未注入 DATAFORGE_API_HOST」或 401，模型只能反复重试。
 */
export function configureAgentBackend(options: { apiHost?: string; authToken?: string }): void {
  backend = new BackendContext(options)
}

/** 把 ToolDefinition 包成 guardTool 管控的 LegacyToolDefinition。 */
function coreTool(agentId: string, tools: ToolDefinition[], name: string): LegacyToolDefinition {
  const found = tools.find((item) => item.name === name)
  if (!found) throw new Error(`智能体 ${agentId} 未定义工具 ${name}`)
  const input = found.inputSchema as unknown as { shape?: z.ZodRawShape }
  if (!input.shape) {
    throw new Error(`工具 ${name} 的输入 schema 必须是 z.object`)
  }
  return {
    description: found.description,
    args: input.shape,
    async execute(args, ctx) {
      const context = {
        sessionId: ctx.sessionID,
        runId: ctx.sessionID,
        agentId,
        state: "",
        workspace: ctx.directory,
        backend: getBackend(),
        input: ctx.input,
        signal: ctx.signal,
        publishVersion: await getBackend().ensurePublishVersion(),
      }
      const result = await found.execute(args as never, context)
      if (typeof result === "string") return result
      if (result && typeof result === "object" && !Array.isArray(result)) {
        return toolOk(result as Record<string, unknown>)
      }
      return toolOk({ data: result })
    },
  }
}

function entry(name: string, definition: LegacyToolDefinition, guard: GuardConfig) {
  return { name, definition: guardTool(guard, name, definition) }
}

/**
 * 虚拟派发工具：runner 识别 `<parent>-dispatch` 后递归执行子 agent，
 * 不会真正调用这个 execute；它的 zod args 用于给编排器生成结构化决策 schema。
 */
function dispatchEntry(parentId: string, subAgents: string[]): CodedToolEntry {
  const name = dispatchToolName(parentId)
  return {
    name,
    definition: {
      description: `把当前阶段的工作派发给子智能体。可用 agentId：${subAgents.join(", ")}。子 agent 完成后返回其结构化 finalize 输出。`,
      args: {
        agentId: z.string().describe(`子智能体 ID，可选：${subAgents.join(", ")}`),
        instruction: z.unknown().optional().describe("交给子智能体的任务说明；缺省沿用父 agent 的输入"),
      },
      execute: async () => toolFail("E_DISPATCH_VIRTUAL", `${name} 应由 runner 的派发分支执行`),
    },
  }
}

export { docsGuard, codeGuard, dataGuard, ontoGuard, taskGuard }

export interface CodedToolEntry {
  name: string
  definition: LegacyToolDefinition
}

export interface CodedAgentSpec {
  id: string
  prompt: string
  guard: GuardConfig
  tools: CodedToolEntry[]
  /** 可由 `<parent>-dispatch` 调用的子 agent ID。 */
  subAgents?: string[]
  /** 子 agent 所属顶层 agent；用于复用父级工具实现与服务端契约。 */
  parentId?: string
  /** 子 agent 上下文管理策略；缺省用 defaultContextManager（通用时间线）。 */
  contextManager?: SubagentContextManager
}

const docsTools: CodedToolEntry[] = [
  dispatchEntry("docs-agent", Object.keys(DOCS_SUBAGENTS)),
  entry("docs-validate", coreTool("docs-agent", docsAgent.tools, "docs-validate"), docsGuard),
  entry("docs-submit", coreTool("docs-agent", docsAgent.tools, "docs-submit"), docsGuard),
  entry("docs-finalize", docsFinalize, docsGuard),
]

const codeTools: CodedToolEntry[] = [
  // 编排器工具集：不包含 code-write/code-run-harness（归 job-developer 子 agent）。
  dispatchEntry("code-agent", Object.keys(CODE_SUBAGENTS)),
  entry("code-load-doc", coreTool("code-agent", codeAgent.tools, "code-load-doc"), codeGuard),
  entry("code-context", coreTool("code-agent", codeAgent.tools, "code-context"), codeGuard),
  entry("code-plan", coreTool("code-agent", codeAgent.tools, "code-plan"), codeGuard),
  entry("code-check", coreTool("code-agent", codeAgent.tools, "code-check"), codeGuard),
  entry("code-plan-validate", coreTool("code-agent", codeAgent.tools, "code-plan-validate"), codeGuard),
  entry("code-finalize", codeFinalize, codeGuard),
]

const dataTools: CodedToolEntry[] = [
  entry("data-resolve-term", coreTool("data-agent", dataAgent.tools, "data-resolve-term"), dataGuard),
  entry("data-query-targets", coreTool("data-agent", dataAgent.tools, "data-query-targets"), dataGuard),
  entry("data-validate-sql", coreTool("data-agent", dataAgent.tools, "data-validate-sql"), dataGuard),
  entry("data-run-sql", coreTool("data-agent", dataAgent.tools, "data-run-sql"), dataGuard),
  entry("data-finalize", dataFinalize, dataGuard),
]

const ontoTools: CodedToolEntry[] = [
  entry("onto-stage-plan", coreTool("onto-agent", ontoAgent.tools, "onto-stage-plan"), ontoGuard),
  entry("onto-stage-context", coreTool("onto-agent", ontoAgent.tools, "onto-stage-context"), ontoGuard),
  entry("onto-merge-model", coreTool("onto-agent", ontoAgent.tools, "onto-merge-model"), ontoGuard),
  entry("onto-check-model", coreTool("onto-agent", ontoAgent.tools, "onto-check-model"), ontoGuard),
  entry("onto-finalize", ontoFinalize, ontoGuard),
]

const taskTools: CodedToolEntry[] = [
  ...taskAgent.tools.map((tool: ToolDefinition) =>
    entry(tool.name, coreTool("task-agent", taskAgent.tools, tool.name), taskGuard),
  ),
  dispatchEntry("task-agent", Object.keys(TASK_SUBAGENTS)),
  entry("task-finalize", taskFinalize, taskGuard),
]

/** code-agent 编排器的子 agent 输入构造：交接文档指纹/计划/指标编码/设计表。 */
const codeAgentContextManager: SubagentContextManager = {
  ...defaultContextManager,
  id: "code-agent",
  buildInput: ({ parentInput, instruction, facts }) => {
    const base =
      parentInput && typeof parentInput === "object" && !Array.isArray(parentInput)
        ? (parentInput as Record<string, unknown>)
        : { docPath: parentInput }
    return {
      ...base,
      instruction,
      docPath: facts.docPath ?? base.docPath,
      docHash: facts.docHash,
      domain: facts.domain,
      plan: facts.plan,
      metricCodes: facts.metricCodes,
      files: facts.files,
      expectedTables: Array.isArray(base.expectedTables) ? base.expectedTables : [],
    }
  },
}

export const CODED_AGENTS: Record<string, CodedAgentSpec> = {
  "docs-agent": {
    id: "docs-agent",
    prompt: docsAgent.systemPrompt({ agent: docsAgent, state: docsGuard.initial }),
    guard: docsGuard,
    tools: docsTools,
    subAgents: Object.keys(DOCS_SUBAGENTS),
    contextManager: docsContextManager,
  },
  "code-agent": {
    id: "code-agent",
    prompt: codeAgent.systemPrompt({ agent: codeAgent, state: codeGuard.initial }),
    guard: codeGuard,
    tools: codeTools,
    subAgents: Object.keys(CODE_SUBAGENTS),
    contextManager: codeAgentContextManager,
  },
  "data-agent": { id: "data-agent", prompt: dataAgent.systemPrompt({ agent: dataAgent, state: dataGuard.initial }), guard: dataGuard, tools: dataTools },
  "onto-agent": { id: "onto-agent", prompt: ontoAgent.systemPrompt({ agent: ontoAgent, state: ontoGuard.initial }), guard: ontoGuard, tools: ontoTools },
  "task-agent": {
    id: "task-agent",
    prompt: taskAgent.systemPrompt({ agent: taskAgent, state: taskGuard.initial }),
    guard: taskGuard,
    tools: taskTools,
    subAgents: Object.keys(TASK_SUBAGENTS),
    contextManager: taskContextManager,
  },
}

const PARENT_TOOLS: Record<SubAgentSpec["parentId"], ToolDefinition[]> = {
  "task-agent": taskAgent.tools,
  "docs-agent": docsAgent.tools,
  "code-agent": codeAgent.tools,
}

// 子 agent 也注册到查找表，但不出现在顶层任务下拉里；只能由父 agent 的 dispatch 调用。
const allSubAgents: SubAgentSpec[] = [
  ...Object.values(TASK_SUBAGENTS),
  ...Object.values(DOCS_SUBAGENTS),
  ...Object.values(CODE_SUBAGENTS),
]
for (const sub of allSubAgents) {
  const parentTools = PARENT_TOOLS[sub.parentId]
  const tools: CodedToolEntry[] = sub.toolNames.map((name) =>
    entry(name, coreTool(sub.parentId, parentTools, name), sub.guard),
  )
  tools.push(
    entry(
      sub.finalizeTool,
      {
        description: sub.finalizeDescription,
        args: sub.finalizeArgs,
        execute: async (input) => toolOk(input as Record<string, unknown>),
      },
      sub.guard,
    ),
  )
  CODED_AGENTS[sub.id] = {
    id: sub.id,
    prompt: sub.prompt,
    guard: sub.guard,
    tools,
    parentId: sub.parentId,
  }
}

export const CODED_AGENT_IDS = [
  "docs-agent",
  "code-agent",
  "data-agent",
  "onto-agent",
  "task-agent",
] as const

export function getCodedAgent(agentId: string): CodedAgentSpec | undefined {
  return CODED_AGENTS[agentId]
}
