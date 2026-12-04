/**
 * 代码智能体运行器（opencode client 驱动）。
 *
 * 每次决策由调用方注入的 `llm(prompt)` 完成（Theia 侧用 opencode client 调用模型），
 * 工具执行、状态推进、run 记录全部在本文件代码里完成，不再依赖 opencode 的
 * agent markdown 或工具循环。
 */
import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { ToolContext } from "../../shared/lib/opencode"
import {
  allowedDispatchTargets,
  applyDispatch,
  dispatchToolName,
  loadStateRecord,
  markFinalized,
} from "./state-guard"
import { getCodedAgent, type CodedAgentSpec } from "./registry"
import { contractPrompt, loadServerContract, validateOutput, type ServerContract } from "./server-contract"

export interface CodedEvent {
  type: string
  data: Record<string, unknown>
}

export interface RunCodedAgentInput {
  agentId: string
  sessionId: string
  workspace: string
  input: unknown
  /** opencode client 文本补全；由宿主注入。 */
  llm: (prompt: string) => Promise<string>
  signal?: AbortSignal
  onEvent?: (event: CodedEvent) => void
  /** run 记录目录；缺省不落盘。 */
  dataDir?: string
  /** 已钉定的发布版；缺省由公共库取当前发布版。 */
  publishVersion?: number
}

export interface CodedAgentResult {
  status: "completed" | "blocked" | "failed"
  output?: unknown
  error?: { code: string; message: string }
  events: CodedEvent[]
  steps: number
}

const DecisionSchema = z.object({
  action: z.enum(["tool", "finish"]),
  tool: z.string().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  summary: z.string().optional(),
})

const MAX_STEPS = 30
const MAX_PARSE_FAILURES = 3

export async function runCodedAgent(input: RunCodedAgentInput): Promise<CodedAgentResult> {
  const spec = getCodedAgent(input.agentId)
  if (!spec) {
    return { status: "failed", error: { code: "E_UNKNOWN_AGENT", message: `未知智能体：${input.agentId}` }, events: [], steps: 0 }
  }
  const events: CodedEvent[] = []
  const emit = (type: string, data: Record<string, unknown> = {}): void => {
    const event = { type, data }
    events.push(event)
    input.onEvent?.(event)
  }

  emit("run.created", { agentId: spec.id, initialState: loadStateRecord(input.sessionId, spec.guard).state })
  const emptyContract: ServerContract = { vocabulary: {}, entityClasses: [], relations: [], warnings: [] }
  const contractAgentId = spec.parentId ?? spec.id
  const needsContract = ["docs-agent", "code-agent", "data-agent", "onto-agent"].includes(contractAgentId)
  const contract = !needsContract
    ? emptyContract
    : await loadServerContract(input.publishVersion).catch(() => ({
        ...emptyContract,
        warnings: ["服务端契约读取失败"],
      }))
  emit("contract.loaded", {
    vocabularyKeys: Object.keys(contract.vocabulary).length,
    entityClasses: contract.entityClasses.length,
    relations: contract.relations.length,
    warnings: contract.warnings,
  })
  const transcript: string[] = []
  let steps = 0
  let parseFailures = 0
  let finalOutput: unknown
  let callSeq = 0
  let dispatchSeq = 0
  // 每次 run 独立命名子 agent 状态文件：同一父会话的新一轮不能复用上次子 agent 的 done。
  const runToken = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

  try {
    while (steps < MAX_STEPS) {
      if (input.signal?.aborted) {
        return finish("blocked", { code: "E_CANCELLED", message: "运行已取消" })
      }
      steps += 1
      const stateRecord = loadStateRecord(input.sessionId, spec.guard)
      const state = stateRecord.state
      if (spec.guard.blockedStages?.includes(state)) {
        const reason = blockedReason(stateRecord.facts)
        return finish("blocked", { code: "E_REVIEW_BLOCKED", message: reason })
      }
      const prompt = buildPrompt(spec, state, stateRecord.facts, input.input, transcript, contract)
      let text: string
      try {
        text = await input.llm(prompt)
      } catch (error) {
        return finish("failed", {
          code: "E_LLM",
          message: error instanceof Error ? error.message : String(error),
        })
      }
      const decision = parseDecision(text)
      if (!decision) {
        parseFailures += 1
        transcript.push(`助手返回了无法解析的响应：${preview(text)}`)
        if (parseFailures >= MAX_PARSE_FAILURES) {
          return finish("blocked", { code: "E_LLM_STRUCTURED", message: "连续返回非法 JSON 决策" })
        }
        continue
      }
      parseFailures = 0

      if (decision.action === "finish") {
        if (state !== "done") {
          transcript.push(`finish 被拒绝：当前阶段 ${state} 尚未完成 finalize。请继续调用允许的工具。`)
          continue
        }
        finalOutput = finalOutput ?? { summary: decision.summary ?? "completed" }
        return finish("completed")
      }

      const toolName = decision.tool?.trim()
      if (!toolName) {
        transcript.push("tool 决策缺少 tool 字段。")
        continue
      }

      // 子 agent 派发：<parent>-dispatch 是 runner 虚拟工具，由代码递归执行子 agent，
      // 成功后通过 applyDispatch 推进父状态机（审查通过/回退/阻断都在这里硬编码）。
      const dispatchName = dispatchToolName(spec.id)
      if (toolName === dispatchName) {
        const subAgents = spec.subAgents ?? []
        if (subAgents.length === 0 || !allowedNames(spec, state).includes(dispatchName)) {
          transcript.push(`当前状态 ${state} 不允许派发子智能体。`)
          continue
        }
        const dispatchEntry = spec.tools.find((item) => item.name === dispatchName)
        const parsedDispatch = dispatchEntry
          ? validateInput(dispatchEntry, decision.input)
          : { ok: false as const, message: "派发工具未注册" }
        if (!parsedDispatch.ok) {
          transcript.push(`工具 ${dispatchName} 输入不合法：${parsedDispatch.message}`)
          continue
        }
        const dispatchInput = parsedDispatch.value as { agentId?: string; instruction?: unknown }
        const target = String(dispatchInput.agentId ?? "")
        if (!subAgents.includes(target)) {
          transcript.push(`未知子智能体 ${target || "(空)"}；可用：${subAgents.join(", ")}`)
          continue
        }
        const targetWhitelist = allowedDispatchTargets(spec.guard, state)
        if (targetWhitelist && !targetWhitelist.includes(target)) {
          transcript.push(`当前阶段 ${state} 只能派发：${targetWhitelist.join(", ")}；不能派发 ${target}。`)
          continue
        }

        const dispatchCallId = `subagent_${++dispatchSeq}`
        emit("subagent.started", { agentId: target, state, callId: dispatchCallId })
        const subResult = await runCodedAgent({
          agentId: target,
          sessionId: `${input.sessionId}:${target}:${runToken}:${dispatchSeq}`,
          workspace: input.workspace,
          input: buildSubAgentInput(input.input, dispatchInput.instruction, stateRecord.facts),
          llm: input.llm,
          signal: input.signal,
          dataDir: input.dataDir,
          publishVersion: input.publishVersion,
          onEvent: (event) => emit("subagent.event", { agentId: target, callId: dispatchCallId, event: event.type }),
        })
        emit("subagent.completed", {
          agentId: target,
          status: subResult.status,
          callId: dispatchCallId,
          output: summarize(JSON.stringify(subResult.output ?? subResult.error ?? null)),
        })
        const detail = truncate(JSON.stringify(subResult.output ?? subResult.error ?? null, null, 2), 8_000)
        if (subResult.status !== "completed") {
          transcript.push(`子智能体 ${target} 未能完成（${subResult.status}）：\n${detail}\n父状态未推进；请根据原因重试或修复。`)
          continue
        }
        const outcome = asRecord(subResult.output) ?? { summary: subResult.output }
        const nextState = applyDispatch(input.sessionId, spec.guard, { agentId: target, instruction: dispatchInput.instruction }, outcome)
        if (nextState !== state) emit("state.entered", { state: nextState, from: state, via: dispatchName })
        transcript.push(
          `子智能体 ${target} 返回（completed）：\n${detail}\n父状态：${state} → ${nextState}。${
            nextState === "blocked" ? "审查连续未通过，运行将阻断。" : "请继续当前状态允许的下一步。"
          }`,
        )
        continue
      }

      const entry = spec.tools.find((item) => item.name === toolName)
      if (!entry) {
        transcript.push(`工具 ${toolName} 不存在；当前可用：${allowedNames(spec, state).join(", ")}`)
        continue
      }
      const parsedInput = validateInput(entry, decision.input)
      if (!parsedInput.ok) {
        transcript.push(`工具 ${toolName} 输入不合法：${parsedInput.message}`)
        continue
      }

      emit("tool.started", { tool: toolName, state, input: decision.input ?? {}, callId: `call_${++callSeq}` })
      const callId = `call_${callSeq}`
      try {
        const result = await entry.definition.execute(parsedInput.value as never, toolContext(input))
        const textResult = typeof result === "string" ? result : JSON.stringify(result)
        const failure = failureOf(textResult)
        if (failure) {
          emit("tool.failed", { tool: toolName, state, error: failure, callId })
          transcript.push(`工具 ${toolName} 失败：${failure}`)
          continue
        }
        if (toolName === spec.guard.finalizeTool) {
          const payload = parseEnvelope(textResult) ?? { summary: textResult }
          const contractIssues = validateOutput(contractAgentId, payload, contract)
          if (contractIssues.length > 0) {
            const message = `输出不符合服务端契约：${contractIssues.slice(0, 8).join("；")}`
            emit("tool.failed", { tool: toolName, state, error: message, callId })
            transcript.push(`finalize 被服务端契约拒绝：${message}。请修正后重新调用 ${toolName}。`)
            continue
          }
          markFinalized(input.sessionId, spec.guard)
          emit("tool.succeeded", { tool: toolName, state, output: summarize(textResult), callId })
          emit("state.entered", { state: "done", from: state })
          finalOutput = payload
          return finish("completed")
        }
        emit("tool.succeeded", { tool: toolName, state, output: summarize(textResult), callId })
        transcript.push(`工具 ${toolName} 返回：\n${truncate(textResult, 8_000)}`)
        const next = loadStateRecord(input.sessionId, spec.guard).state
        if (next !== state) {
          emit("state.entered", { state: next, from: state })
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        emit("tool.failed", { tool: toolName, state, error: message, callId })
        transcript.push(`工具 ${toolName} 失败：${message}`)
      }
    }

    return finish("blocked", { code: "E_MAX_STEPS", message: `超过最大步数 ${MAX_STEPS}` })
  } finally {
    saveRunRecord(input, spec, events, finalOutput)
  }

  function finish(
    status: "completed" | "blocked" | "failed",
    error?: { code: string; message: string },
  ): CodedAgentResult {
    const result: CodedAgentResult = { status, output: finalOutput, error, events, steps }
    emit(`run.${status}`, error ? { error, output: finalOutput } : { output: finalOutput })
    return result
  }
}

function buildPrompt(
  spec: CodedAgentSpec,
  state: string,
  facts: Record<string, unknown>,
  input: unknown,
  transcript: string[],
  contract: ServerContract,
): string {
  const allowed = allowedNames(spec, state)
  const tools = spec.tools
    .filter((entry) => allowed.includes(entry.name))
    .map((entry) => {
      let schema = "{}"
      try {
        schema = JSON.stringify(z.toJSONSchema(z.object(entry.definition.args), { target: "draft-07", io: "input" }))
      } catch {
        schema = "{}"
      }
      return `### ${entry.name}\n${entry.definition.description}\ninput schema: ${schema}`
    })
    .join("\n\n")
  return [
    spec.prompt,
    "",
    "## 当前状态",
    `${state}${spec.guard.labels?.[state] ? `（${spec.guard.labels[state]}）` : ""}`,
    ...(spec.guard.notes?.[state] ? [spec.guard.notes[state]] : []),
    "",
    "## 已记录事实（来自已成功的工具与子 agent 结论）",
    JSON.stringify(sanitizeFacts(facts), null, 2),
    "",
    "## 本状态允许的工具",
    allowed.length > 0 ? allowed.join(", ") : "（仅 finalize）",
    "",
    "## 工具清单",
    tools || "（无）",
    "",
    contractPrompt(contract),
    "",
    "## 用户输入",
    JSON.stringify(input, null, 2),
    "",
    "## 已完成步骤",
    transcript.length > 0 ? transcript.map((line, index) => `[${index + 1}] ${line}`).join("\n\n") : "（无）",
    "",
    "## 决策协议",
    "只返回一个 JSON 对象，不要 Markdown 或解释：",
    '{"action":"tool","tool":"工具名","input":{...}}',
    '或 {"action":"finish","summary":"..."}（仅在 finalize 已成功后）',
    "工具必须来自「本状态允许的工具」；越阶段调用会被代码拒绝。",
  ].join("\n")
}

function allowedNames(spec: CodedAgentSpec, state: string): string[] {
  if (state === "done") return []
  const allowed = spec.guard.allowed[state]
  const names = allowed ? [...allowed] : spec.tools.map((entry) => entry.name)
  const finalizeStages = spec.guard.finalizeStages ?? [spec.guard.finalStage]
  // 子 agent 的 allowed 通常只列取证工具；finalize 由 finalizeStages 单独授权，
  // 这里必须补进提示词，否则模型看不到 finalize 的 schema。
  if (finalizeStages.includes(state) && !names.includes(spec.guard.finalizeTool)) {
    names.push(spec.guard.finalizeTool)
  }
  return names
}

function validateInput(
  entry: { name: string; definition: { args: z.ZodRawShape } },
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  try {
    const schema = z.object(entry.definition.args)
    return { ok: true, value: schema.parse(input ?? {}) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

function toolContext(input: RunCodedAgentInput): ToolContext {
  return {
    sessionID: input.sessionId,
    messageID: "",
    directory: input.workspace,
    worktree: input.workspace,
    signal: input.signal,
  }
}

function parseDecision(text: string): z.infer<typeof DecisionSchema> | null {
  const json = firstBalancedObject(text) ?? text.trim()
  try {
    const parsed = DecisionSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function firstBalancedObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") depth += 1
    if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

function parseEnvelope(text: string): unknown {
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const { ok: _ok, ...rest } = parsed as Record<string, unknown>
      return rest
    }
    return parsed
  } catch {
    return null
  }
}

/**
 * 工具返回 `{ok:false}` 时按失败处理，不能推进状态或触发 finalize。
 *
 * 修复循环依赖失败详情：docs-validate 的 issues、code-check 的 issues、
 * data-validate 的 errors、状态闸的 expected/current 都必须带回去，
 * 否则模型只能盲目重试。按优先级拼装，整包 JSON 兜底。
 */
function failureOf(text: string): string | null {
  let parsed: Record<string, unknown> | undefined
  try {
    const value = JSON.parse(text) as unknown
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>
    }
  } catch {
    return null
  }
  if (!parsed || parsed.ok !== false) return null
  const code = String(parsed.code ?? "E_TOOL_FAILED")
  const message = String(parsed.message ?? "工具执行失败")
  const detailKeys = [
    "issues",
    "errors",
    "gaps",
    "warnings",
    "expected",
    "requirements",
    "hint",
    "next",
    "current",
  ]
  const details: string[] = []
  for (const key of detailKeys) {
    const value = parsed[key]
    if (value === undefined || value === null) continue
    const text2 = JSON.stringify(value)
    if (text2 && text2 !== "[]" && text2 !== "{}" && text2 !== '""') {
      details.push(`${key}=${text2.length > 800 ? `${text2.slice(0, 800)}…` : text2}`)
    }
  }
  const detail = details.length > 0 ? `；${details.join("；")}` : details.length === 0 && message === "工具执行失败" ? `；detail=${truncate(text, 1_200)}` : ""
  return `${code}: ${message}${detail}`
}

function saveRunRecord(
  input: RunCodedAgentInput,
  spec: CodedAgentSpec,
  events: CodedEvent[],
  output: unknown,
): void {
  if (!input.dataDir) return
  try {
    const id = `run_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const dir = path.join(input.dataDir, "runs")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, `${id}.json`),
      `${JSON.stringify(
        {
          id,
          agentId: spec.id,
          sessionId: input.sessionId,
          workspace: input.workspace,
          input: input.input,
          output,
          events,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    )
  } catch {
    // 记录失败不影响对话。
  }
}

/**
 * 子 agent 的输入：保留父级原始需求，并强制附上当前产物与最近审查问题。
 * 这样即使父模型的 instruction 写得简略，审查/修复也不会找错文件或漏掉上一轮 issues。
 */
function buildSubAgentInput(
  parentInput: unknown,
  instruction: unknown,
  facts: Record<string, unknown>,
): Record<string, unknown> {
  const base = asRecord(parentInput)
  return {
    ...(base ?? { requestText: parentInput }),
    instruction: instruction ?? base?.instruction,
    artifactPath: facts.artifactPath,
    docHash: facts.docHash,
    domain: facts.domain,
    previousIssues: facts.lastReviewIssues ?? [],
    requirementSummary: facts.requirementSummary,
    designSummary: facts.designSummary,
    tables: facts.tables,
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** 注入提示词的 facts 做体积约束，避免审查问题把上下文撑爆。 */
function sanitizeFacts(facts: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(facts)) {
    const text = JSON.stringify(value)
    if (text && text.length > 6_000) {
      out[key] = `${text.slice(0, 6_000)}…[truncated]`
    } else {
      out[key] = value
    }
  }
  return out
}

function blockedReason(facts: Record<string, unknown>): string {
  const issues = facts.lastReviewIssues
  if (Array.isArray(issues) && issues.length > 0) {
    const messages = issues
      .slice(0, 8)
      .map((issue) => {
        const item = issue as Record<string, unknown>
        return `${String(item.code ?? "ISSUE")}: ${String(item.message ?? "")}`
      })
      .join("；")
    return `审查连续未通过，流程已阻断。最后一轮问题：${messages}`
  }
  return "审查连续未通过，流程已阻断；请查看 lastReviewIssues。"
}

function summarize(text: string): unknown {
  return text.length <= 2_000 ? text : `${text.slice(0, 2_000)}…`
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated]`
}

function preview(text: string): string {
  return text.length <= 300 ? text : `${text.slice(0, 300)}…`
}
