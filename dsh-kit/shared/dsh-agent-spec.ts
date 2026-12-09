/**
 * coded agent 的 DSH 规格。
 *
 * 五个 agent 共用同一形态：状态图、工具、finalize 都来自 agent 自有定义，
 * 插件只做注册与闸门。state-guard 仍作为插件运行时，不依赖 DSH 声明式状态图。
 *
 * docs 的规格从 docsGuard / DOCS_SUBAGENTS / docs tools 派生，不复制阶段、
 * 工具名或 finalize 参数；其余 agent 走统一的 root/child 装配。
 */
import { z } from "zod"
import { docsAgent, docsFinalize } from "../agents/docs-agent/docs-agent"
import { DOCS_SUBAGENTS } from "../agents/docs-agent/doc-subagents"
import { docsGuard } from "../agents/docs-agent/state"
import { dataAgent, dataFinalize } from "../agents/data-agent/data-agent"
import { dataGuard } from "../agents/data-agent/state"
import { ontoAgent, ontoFinalize } from "../agents/onto-agent/onto-agent"
import { ontoGuard } from "../agents/onto-agent/state"
import { codeAgent, codeFinalize } from "../agents/code-agent/code-agent"
import { codeGuard } from "../agents/code-agent/state"
import { CODE_SUBAGENTS } from "../agents/code-agent/code-subagents"
import { taskAgent, taskFinalize } from "../agents/task-agent/task-agent"
import { taskGuard } from "../agents/task-agent/state"
import { TASK_SUBAGENTS } from "../agents/task-agent/task-subagents"
import { docsContextManager } from "../agents/docs-agent/context"
import { codeContextManager } from "../agents/code-agent/context"
import { taskContextManager } from "../agents/task-agent/context"
import { defaultContextManager, type SubagentContextManager } from "./context-manager"
import type { ToolDefinition } from "../agents/types"
import type { LegacyToolDefinition } from "./legacy-tool"
import { dispatchToolName, type GuardConfig } from "./tools/state-guard"

export const DOCS_ROOT_ID = "docs-agent"
export const DOCS_CHILD_IDS = ["req-writer", "req-reviewer", "data-designer", "design-reviewer"] as const
export type DocsChildId = (typeof DOCS_CHILD_IDS)[number]
export type DocsAgentId = typeof DOCS_ROOT_ID | DocsChildId

export interface DshToolSpec {
  name: string
  description: string
  inputSchema: z.ZodType
  /** 原始业务工具；finalize 是身份函数，由 DSH 层补契约校验和 done。 */
  raw?: ToolDefinition
  legacy: LegacyToolDefinition
  finalize: boolean
  /** 虚拟派发工具：execute 由 DispatchService 接管。 */
  dispatch?: boolean
}

export interface DshAgentSpec {
  id: string
  root: boolean
  prompt: string
  guard: GuardConfig
  tools: DshToolSpec[]
  finalizeTool: string
}

export const DSH_PROTOCOL = [
  "",
  "## DSH 工具调用协议",
  "你运行在 DSH 原生工具循环中：需要操作时直接调用工具，不要输出 {\"action\":\"tool\"} 形式的 JSON 决策信封。",
  "只能调用当前阶段可见工具；完成任务后必须调用本角色的 finalize 工具，不要用普通文本代替结构化结果。",
].join("\n")

export function legacyFromRaw(raw: ToolDefinition, agentId: string): LegacyToolDefinition {
  const shape = (raw.inputSchema as unknown as { shape?: z.ZodRawShape }).shape
  if (!shape) throw new Error(`E_DSH_TOOL_SCHEMA: ${raw.name} 必须是 z.object`)
  return {
    description: raw.description,
    args: shape,
    ...(raw.maxResultChars ? { maxResultChars: raw.maxResultChars } : {}),
    ...(raw.outputSchema ? { outputSchema: raw.outputSchema } : {}),
    execute: async (args, ctx) => {
      const result = await raw.execute(args as never, {
        sessionId: ctx.sessionID,
        runId: ctx.sessionID,
        agentId,
        state: "",
        workspace: ctx.directory,
        backend: (ctx as { backend?: unknown }).backend,
        input: ctx.input,
        guardFacts: ctx.guardFacts,
        signal: ctx.signal,
        publishVersion: (ctx as { publishVersion?: number }).publishVersion,
      })
      const budget = raw.maxResultBytes ? { maxBytes: raw.maxResultBytes } : undefined
      if (typeof result === "string") return result
      if (result && typeof result === "object" && !Array.isArray(result)) {
        const { toolOk } = await import("./lib/http")
        return toolOk(result as Record<string, unknown>, budget)
      }
      const { toolOk } = await import("./lib/http")
      return toolOk({ data: result }, budget)
    },
  }
}

export function fromLegacy(name: string, legacy: LegacyToolDefinition, finalize: boolean): DshToolSpec {
  return {
    name,
    description: legacy.description,
    inputSchema: z.object(legacy.args),
    legacy,
    finalize,
  }
}

// ─── docs 角色 ────────────────────────────────────────────────

const docsRawTools = new Map(docsAgent.tools.map((tool) => [tool.name, tool]))

function docsChildSpec(id: DocsChildId): DshAgentSpec {
  const sub = DOCS_SUBAGENTS[id]
  if (!sub) throw new Error(`未知 docs 子 agent: ${id}`)
  const tools = sub.toolNames.map((name) => {
    const raw = docsRawTools.get(name)
    if (!raw) throw new Error(`docs 子 agent ${id} 引用了未定义工具 ${name}`)
    const legacy = legacyFromRaw(raw, id)
    return {
      name,
      description: raw.description,
      inputSchema: raw.inputSchema,
      raw,
      legacy,
      finalize: false,
    }
  })
  const finalize = fromLegacy(
    sub.finalizeTool,
    {
      description: sub.finalizeDescription,
      args: sub.finalizeArgs,
      execute: async (input) => ({ ok: true, ...(input as Record<string, unknown>) }),
    },
    true,
  )
  return {
    id,
    root: false,
    prompt: `${sub.prompt}\n${DSH_PROTOCOL}`,
    guard: sub.guard,
    // 每个 child 使用独立业务 sessionId（含 dispatchId），由插件在执行时注入；
    // guard 的 agentId 仍为 child ID，这里不改变其状态机配置。
    tools: [...tools, finalize],
    finalizeTool: sub.finalizeTool,
  }
}

let cachedDocsRoot: DshAgentSpec | undefined
const cachedDocsChildren = new Map<string, DshAgentSpec>()

export function getDshDocsAgentSpec(agentId: string): DshAgentSpec | null {
  if (agentId === DOCS_ROOT_ID) {
    if (cachedDocsRoot) return cachedDocsRoot
    const business = ["docs-validate", "docs-submit"].map((name) => {
      const raw = docsRawTools.get(name)
      if (!raw) throw new Error(`缺少 root 工具 ${name}`)
      const legacy = legacyFromRaw(raw, DOCS_ROOT_ID)
      return {
        name,
        description: raw.description,
        inputSchema: raw.inputSchema,
        raw,
        legacy,
        finalize: false,
      } satisfies DshToolSpec
    })
    const finalize = fromLegacy("docs-finalize", docsFinalize, true)
    const dispatch: DshToolSpec = {
      name: "docs-dispatch",
      description: "把当前阶段的工作派发给 req-writer / req-reviewer / data-designer / design-reviewer。调用后等待其结构化结论。",
      inputSchema: z.object({
        agentId: z.enum(DOCS_CHILD_IDS),
        instruction: z.unknown().optional(),
      }),
      legacy: {
        description: "docs dispatch",
        args: {
          agentId: z.enum(DOCS_CHILD_IDS),
          instruction: z.unknown().optional(),
        },
        execute: async () => {
          throw new Error("docs-dispatch 必须由 DshDispatchService 执行")
        },
      },
      finalize: false,
      dispatch: true,
    }
    cachedDocsRoot = {
      id: DOCS_ROOT_ID,
      root: true,
      prompt: `${docsAgent.systemPrompt()}\n${DSH_PROTOCOL}`,
      guard: docsGuard,
      tools: [dispatch, ...business, finalize],
      finalizeTool: "docs-finalize",
    }
    return cachedDocsRoot
  }
  if ((DOCS_CHILD_IDS as readonly string[]).includes(agentId)) {
    const cached = cachedDocsChildren.get(agentId)
    if (cached) return cached
    const spec = docsChildSpec(agentId as DocsChildId)
    cachedDocsChildren.set(agentId, spec)
    return spec
  }
  return null
}

// ─── data / onto / code / task 角色 ───────────────────────────

export const CODED_AGENT_IDS = [
  DOCS_ROOT_ID,
  "data-agent",
  "onto-agent",
  "code-agent",
  "task-agent",
  "req-writer",
  "req-reviewer",
  "data-designer",
  "design-reviewer",
  "sql-developer",
  "job-developer",
] as const

const ROOT_AGENTS = {
  "data-agent": { agent: dataAgent, guard: dataGuard, finalize: dataFinalize, subAgents: {} },
  "onto-agent": { agent: ontoAgent, guard: ontoGuard, finalize: ontoFinalize, subAgents: {} },
  "code-agent": { agent: codeAgent, guard: codeGuard, finalize: codeFinalize, subAgents: CODE_SUBAGENTS },
  "task-agent": { agent: taskAgent, guard: taskGuard, finalize: taskFinalize, subAgents: TASK_SUBAGENTS },
} as const

const specCache = new Map<string, DshAgentSpec>()

function toolSpecs(rawTools: ToolDefinition[], agentId: string, names?: string[]): DshToolSpec[] {
  const allowed = names ? new Set(names) : undefined
  return rawTools
    .filter((raw) => !allowed || allowed.has(raw.name))
    .map((raw) => ({
      name: raw.name,
      description: raw.description,
      inputSchema: raw.inputSchema,
      raw,
      legacy: legacyFromRaw(raw, agentId),
      finalize: false,
    }))
}

function dispatchSpec(parentId: string, childIds: string[]): DshToolSpec {
  const name = dispatchToolName(parentId)
  const args = {
    agentId: z.enum(childIds as [string, ...string[]]),
    instruction: z.unknown().optional(),
  }
  return {
    name,
    description: `把当前阶段的工作派发给子智能体。可用 agentId：${childIds.join(", ")}。调用后等待其结构化结论。`,
    inputSchema: z.object(args),
    legacy: {
      description: `${parentId} dispatch`,
      args,
      execute: async () => {
        throw new Error(`${name} 必须由 DshDispatchService 执行`)
      },
    },
    finalize: false,
    dispatch: true,
  }
}

function rootSpec(id: keyof typeof ROOT_AGENTS): DshAgentSpec {
  const cached = specCache.get(id)
  if (cached) return cached
  const { agent, guard, finalize, subAgents } = ROOT_AGENTS[id]
  const childIds = Object.keys(subAgents)
  const tools = toolSpecs(agent.tools as ToolDefinition[], id)
  if (childIds.length > 0) tools.unshift(dispatchSpec(id, childIds))
  const finalizeSpec = fromLegacy(guard.finalizeTool, finalize, true)
  if (id === "onto-agent") {
    // finalize 的 model 是宿主落库的权威产物，不能按普通工具 8KB 预算裁剪；
    // 该结果仍会进入 DSH 日志，但不会作为下一步提示词再次发给模型。
    finalizeSpec.legacy = { ...finalizeSpec.legacy, maxResultChars: Number.MAX_SAFE_INTEGER }
  }
  tools.push(finalizeSpec)
  const spec: DshAgentSpec = {
    id,
    root: true,
    prompt: `${agent.systemPrompt()}\n${DSH_PROTOCOL}`,
    guard: guard as GuardConfig,
    tools,
    finalizeTool: guard.finalizeTool,
  }
  specCache.set(id, spec)
  return spec
}

function childSpec(id: string): DshAgentSpec | null {
  const cached = specCache.get(id)
  if (cached) return cached
  const entry = Object.values(ROOT_AGENTS).find((item) => id in item.subAgents)
  if (!entry) return null
  const sub = (entry.subAgents as Record<string, (typeof CODE_SUBAGENTS)[string]>)[id]
  if (!sub) return null
  const rawTools = toolSpecs(entry.agent.tools as ToolDefinition[], id, sub.toolNames)
  const finalize = fromLegacy(
    sub.finalizeTool,
    { description: sub.finalizeDescription, args: sub.finalizeArgs, execute: async (input) => input as Record<string, unknown> },
    true,
  )
  const spec: DshAgentSpec = {
    id,
    root: false,
    prompt: `${sub.prompt}\n${DSH_PROTOCOL}`,
    guard: sub.guard,
    tools: [...rawTools, finalize],
    finalizeTool: sub.finalizeTool,
  }
  specCache.set(id, spec)
  return spec
}

/** 按角色取 spec：docs 五角色 + data/onto/code/task 及其子 agent。 */
export function getDshAgentSpec(agentId: string): DshAgentSpec | null {
  const docs = getDshDocsAgentSpec(agentId)
  if (docs) return docs
  if (agentId in ROOT_AGENTS) return rootSpec(agentId as keyof typeof ROOT_AGENTS)
  return childSpec(agentId)
}

/** 主 Agent 阶段投影与子 Agent 派发历史共用同一策略入口。 */
export function contextManagerFor(agentId: string): SubagentContextManager {
  if (agentId === "docs-agent" || DOCS_CHILD_IDS.includes(agentId as DocsChildId)) return docsContextManager
  if (agentId === "code-agent" || agentId === "sql-developer" || agentId === "job-developer") return codeContextManager
  if (agentId === "task-agent" || agentId.startsWith("diag-")) return taskContextManager
  return defaultContextManager
}
