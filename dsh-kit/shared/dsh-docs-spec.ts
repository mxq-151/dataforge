/**
 * docs-agent 的 DSH 角色规格：从现有 docsGuard / DOCS_SUBAGENTS / docs tools
 * 派生，不复制阶段、工具名或 finalize 参数。
 */
import { z } from "zod"
import { docsAgent, docsFinalize } from "../agents/docs-agent/docs-agent"
import { DOCS_SUBAGENTS } from "../agents/docs-agent/doc-subagents"
import { docsGuard } from "../agents/docs-agent/state"
import type { ToolDefinition } from "../agents/types"
import type { LegacyToolDefinition } from "./lib/opencode"
import type { GuardConfig } from "./tools/state-guard"

export const DOCS_ROOT_ID = "docs-agent"
export const DOCS_CHILD_IDS = ["req-writer", "req-reviewer", "data-designer", "design-reviewer"] as const
export type DocsChildId = (typeof DOCS_CHILD_IDS)[number]
export type DocsAgentId = typeof DOCS_ROOT_ID | DocsChildId

export interface DshDocsToolSpec {
  name: string
  description: string
  inputSchema: z.ZodType
  /** 原始业务工具；finalize 是身份函数，由 DSH 层补契约校验和 done。 */
  raw?: ToolDefinition
  legacy: LegacyToolDefinition
  finalize: boolean
}

export interface DshDocsAgentSpec {
  id: DocsAgentId
  root: boolean
  prompt: string
  guard: GuardConfig
  tools: DshDocsToolSpec[]
  finalizeTool: string
}

const DSH_PROTOCOL = [
  "",
  "## DSH 工具调用协议",
  "你运行在 DSH 原生工具循环中：需要操作时直接调用工具，不要输出 {\"action\":\"tool\"} 形式的 JSON 决策信封。",
  "只能调用当前阶段可见工具；完成任务后必须调用本角色的 finalize 工具，不要用普通文本代替结构化结果。",
].join("\n")

function legacyFromRaw(raw: ToolDefinition, agentId: string): LegacyToolDefinition {
  const shape = (raw.inputSchema as unknown as { shape?: z.ZodRawShape }).shape
  if (!shape) throw new Error(`E_DSH_TOOL_SCHEMA: ${raw.name} 必须是 z.object`)
  return {
    description: raw.description,
    args: shape,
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
      if (typeof result === "string") return result
      if (result && typeof result === "object" && !Array.isArray(result)) {
        const { toolOk } = await import("./lib/http")
        return toolOk(result as Record<string, unknown>)
      }
      const { toolOk } = await import("./lib/http")
      return toolOk({ data: result })
    },
  }
}

function fromLegacy(name: string, legacy: LegacyToolDefinition, finalize: boolean): DshDocsToolSpec {
  return {
    name,
    description: legacy.description,
    inputSchema: z.object(legacy.args),
    legacy,
    finalize,
  }
}

const rawTools = new Map(docsAgent.tools.map((tool) => [tool.name, tool]))

function childSpec(id: DocsChildId): DshDocsAgentSpec {
  const sub = DOCS_SUBAGENTS[id]
  if (!sub) throw new Error(`未知 docs 子 agent: ${id}`)
  const tools = sub.toolNames.map((name) => {
    const raw = rawTools.get(name)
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

let cachedRoot: DshDocsAgentSpec | undefined
const cachedChildren = new Map<string, DshDocsAgentSpec>()

export function getDshDocsAgentSpec(agentId: string): DshDocsAgentSpec | null {
  if (agentId === DOCS_ROOT_ID) {
    if (cachedRoot) return cachedRoot
    const business = ["docs-validate", "docs-submit"].map((name) => {
      const raw = rawTools.get(name)
      if (!raw) throw new Error(`缺少 root 工具 ${name}`)
      const legacy = legacyFromRaw(raw, DOCS_ROOT_ID)
      return {
        name,
        description: raw.description,
        inputSchema: raw.inputSchema,
        raw,
        legacy,
        finalize: false,
      } satisfies DshDocsToolSpec
    })
    const finalize = fromLegacy("docs-finalize", docsFinalize, true)
    const dispatch: DshDocsToolSpec = {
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
    }
    cachedRoot = {
      id: DOCS_ROOT_ID,
      root: true,
      prompt: `${docsAgent.systemPrompt({ agent: docsAgent, state: docsGuard.initial })}\n${DSH_PROTOCOL}`,
      guard: docsGuard,
      tools: [dispatch, ...business, finalize],
      finalizeTool: "docs-finalize",
    }
    return cachedRoot
  }
  if ((DOCS_CHILD_IDS as readonly string[]).includes(agentId)) {
    const cached = cachedChildren.get(agentId)
    if (cached) return cached
    const spec = childSpec(agentId as DocsChildId)
    cachedChildren.set(agentId, spec)
    return spec
  }
  return null
}

export function allDshDocsToolNames(): Set<string> {
  const names = new Set<string>()
  const root = getDshDocsAgentSpec(DOCS_ROOT_ID)
  root?.tools.forEach((tool) => names.add(tool.name))
  for (const id of DOCS_CHILD_IDS) {
    getDshDocsAgentSpec(id)?.tools.forEach((tool) => names.add(tool.name))
  }
  return names
}
