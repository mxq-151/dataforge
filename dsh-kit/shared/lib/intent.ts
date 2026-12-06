/**
 * 主 agent 统一意图结构（设计 §6）。
 *
 * 本轮先使用确定性解析：显式引用 + 动词/关键词 + agent 能力边界。
 * 它只选择分支与 scope，不改变 GuardConfig，也不能绕过审查闸门。
 */
import crypto from "node:crypto"

export type IntentName =
  | "create"
  | "revise"
  | "review"
  | "implement"
  | "query"
  | "diagnose"
  | "validate_only"
  | "explain"
  | "handoff"

export type IntentMode = "new" | "continue" | "repair" | "retry"
export type Disposition = "execute" | "clarify" | "answer" | "handoff" | "unsupported"

export interface IntentResult {
  agentId?: string
  intent: IntentName
  objective: string
  mode: IntentMode
  disposition: Disposition
  scope: Record<string, unknown>
  missingInputs: string[]
  clarifyingQuestion?: string
  handoff?: { targetAgentId: string; reason: string; artifactRefs: string[] }
  resumeToken?: string
  source: "explicit" | "deterministic" | "conservative"
}

function record(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>
  if (typeof input === "string" && input.trim()) return { text: input.trim(), instruction: input.trim() }
  return {}
}

function textOf(input: Record<string, unknown>): string {
  return [input.text, input.instruction, input.objective, input.requestText, input.message]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
}

function firstString(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

function scopeOf(input: Record<string, unknown>): Record<string, unknown> {
  const explicit = input.scope && typeof input.scope === "object" && !Array.isArray(input.scope)
    ? (input.scope as Record<string, unknown>)
    : {}
  return {
    ...explicit,
    ...(firstString(input, ["domain"]) ? { domain: input.domain } : {}),
    ...(firstString(input, ["docPath", "documentPath", "artifactPath"])
      ? { docPath: firstString(input, ["docPath", "documentPath", "artifactPath"]) }
      : {}),
    ...(Array.isArray(input.tableAssetIds) ? { tableAssetIds: input.tableAssetIds } : {}),
    ...(Array.isArray(input.requirementIds) ? { requirementIds: input.requirementIds } : {}),
    ...(firstString(input, ["taskInstanceId", "jobId", "taskId"])
      ? {
          taskRef: {
            taskInstanceId: firstString(input, ["taskInstanceId", "taskId"]),
            jobId: firstString(input, ["jobId"]),
          },
        }
      : {}),
    ...(input.timeRange ? { timeRange: input.timeRange } : {}),
  }
}

function hasAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

export function recognizeIntent(agentId: string, rawInput: unknown, facts: Record<string, unknown> = {}): IntentResult {
  const input = record(rawInput)
  const text = textOf(input)
  const scope = scopeOf(input)
  const explicitIntent = firstString(input, ["intent"]) as IntentName | undefined
  const objective = firstString(input, ["objective", "instruction", "text", "requestText"]) ?? text.slice(0, 500)
  const source = explicitIntent ? "explicit" : "deterministic"
  const base: IntentResult = {
    agentId,
    intent: explicitIntent ?? "create",
    objective,
    mode: "new",
    disposition: "execute",
    scope,
    missingInputs: [],
    source,
  }

  if (input.disposition === "clarify" || input.disposition === "answer" || input.disposition === "handoff" || input.disposition === "unsupported") {
    return { ...base, disposition: input.disposition }
  }

  const wantsNew = hasAny(text, [/重新生成/, /重做/, /从头/, /新建/, /regenerate/i])
  const wantsRepair = hasAny(text, [/修复/, /修改/, /修正/, /继续/, /重试/, /fix/i])
  const wantsValidate = hasAny(text, [/只审查/, /只校验/, /只检查/, /validate[_ -]?only/i]) || explicitIntent === "validate_only"
  // task 的“为什么这么慢/为什么失败”是诊断诉求，不是解释既有结论；
  // 只有不带诊断关键词时才按 explain 直接回答。
  const diagnosticRequest = hasAny(text, [/诊断/, /排查/, /失败/, /慢/, /报错/, /异常/, /diagnose/i])
  const wantsExplain =
    hasAny(text, [/解释/, /为什么/, /查看结论/, /只看/, /说明一下/, /what is|why/i]) &&
    (agentId !== "task-agent" || !diagnosticRequest) ||
    explicitIntent === "explain"
  const wantsHandoff = hasAny(text, [/交给/, /移交/, /转给/, /handoff/i]) || explicitIntent === "handoff"
  const referencesResume = hasAny(text, [/继续上次/, /上次的/, /接着上次/, /恢复进度/, /继续刚才/])

  if (wantsHandoff) {
    const target = /code|编码|开发/.test(text)
      ? "code-agent"
      : /onto|本体/.test(text)
        ? "onto-agent"
        : /task|诊断|任务/.test(text)
          ? "task-agent"
          : "docs-agent"
    return {
      ...base,
      intent: "handoff",
      disposition: "handoff",
      handoff: {
        targetAgentId: target,
        reason: objective,
        artifactRefs: [String(scope.docPath ?? ""), ...(Array.isArray(scope.files) ? scope.files.map(String) : [])].filter(Boolean),
      },
    }
  }
  if (wantsExplain && !wantsRepair) {
    return { ...base, intent: "explain", disposition: "answer", mode: referencesResume ? "continue" : "new" }
  }
  if (wantsValidate) {
    return { ...base, intent: "validate_only", disposition: "execute", mode: "continue" }
  }

  if (agentId === "data-agent") {
    if (wantsExplain) return { ...base, intent: "explain", disposition: "answer" }
    // 后端 QueryController/BusinessReadController 已下线，不能让模型进入工具循环编造结果。
    return {
      ...base,
      intent: "query",
      disposition: "unsupported",
      missingInputs: [],
      objective,
      source: "conservative",
    }
  }

  if (agentId === "code-agent") {
    const docPath = scope.docPath ?? facts.docPath
    if (!docPath) {
      return {
        ...base,
        intent: wantsRepair ? "revise" : "implement",
        disposition: "clarify",
        missingInputs: ["docPath"],
        clarifyingQuestion: "要基于哪份开发需求文档继续？请提供 docs/<domain>/<domain>_开发需求.md 路径。",
        source: "conservative",
      }
    }
    return {
      ...base,
      intent: wantsRepair ? "revise" : wantsValidate ? "review" : "implement",
      mode: wantsNew ? "new" : wantsRepair ? "repair" : referencesResume ? "continue" : "new",
    }
  }

  if (agentId === "task-agent") {
    const hasTaskRef = Boolean(scope.taskRef)
    if (hasTaskRef || wantsRepair || /诊断|排查|失败|慢|diagnose/i.test(text)) {
      if (!hasTaskRef && !firstString(input, ["taskInstanceId", "jobId", "taskId"])) {
        return {
          ...base,
          intent: "diagnose",
          disposition: "clarify",
          missingInputs: ["taskInstanceId"],
          clarifyingQuestion: "要诊断哪个任务实例或作业？请提供 taskInstanceId / jobId。",
          source: "conservative",
        }
      }
      return { ...base, intent: "diagnose", mode: wantsRepair ? "repair" : "new" }
    }
    return { ...base, intent: "diagnose", disposition: "execute" }
  }

  if (agentId === "onto-agent") {
    return { ...base, intent: wantsRepair ? "revise" : "create", mode: wantsRepair ? "repair" : "new" }
  }

  // docs-agent
  return {
    ...base,
    intent: wantsRepair ? "revise" : wantsValidate ? "review" : "create",
    mode: wantsNew ? "new" : wantsRepair ? "repair" : referencesResume ? "continue" : "new",
  }
}

/** 与 recognizeIntent 的 validate_only 判定保持一致；guard 层也用它识别只读运行。 */
export function requestsValidationOnly(rawInput: unknown): boolean {
  const input = record(rawInput)
  if (input.intent === "validate_only" || input.mode === "validate_only" || input.validateOnly === true) return true
  return hasAny(textOf(input), [/只审查/, /只校验/, /只检查/, /validate[_ -]?only/i])
}

/** 与 runner 的写入工具判定共用；名称启发式只用于只读模式的额外防线。 */
export function isWriteToolName(toolName: string): boolean {
  return /write|submit|merge|plan$|run-harness|save-report|record-evidence|dispatch|finalize/i.test(toolName)
}

export function newResumeToken(): string {
  return `rt_${crypto.randomBytes(12).toString("hex")}`
}

export interface PendingCandidate {
  sessionId: string
  score: number
  phase?: string
}

export interface PendingIntent {
  token: string
  intent: IntentResult
  createdAt: string
  /** 候选恢复澄清时的编号映射；其他澄清为空。 */
  candidates?: PendingCandidate[]
}

export function serializePending(pending: PendingIntent): Record<string, unknown> {
  return { pendingIntent: pending }
}

export function parsePending(facts: Record<string, unknown>): PendingIntent | null {
  const value = facts.pendingIntent
  if (!value || typeof value !== "object") return null
  const pending = value as Partial<PendingIntent>
  if (typeof pending.token !== "string" || !pending.intent) return null
  return pending as PendingIntent
}

/**
 * 解析候选编号回复。
 * 返回 null 表示不是编号选择（可能是普通澄清答案）；越界编号返回 undefined，
 * 由调用方继续追问，绝不能默认选第一个候选。
 */
export function selectPendingCandidate(
  pending: PendingIntent,
  answer: unknown,
): { sessionId: string } | null | undefined {
  if (!pending.candidates?.length) return null
  const text = textOf(record(answer)).trim()
  if (/^(?:新任务|不用了|取消|new[_\s-]?task|cancel)$/i.test(text)) return null
  const match = text.match(/^(?:选择|恢复|继续|选)?\s*[#[]?(\d{1,2})\]?\s*$/)
  if (!match) return null
  const index = Number(match[1]) - 1
  if (index < 0 || index >= pending.candidates.length) return undefined
  return { sessionId: pending.candidates[index].sessionId }
}

export function applyIntentAnswer(
  pending: PendingIntent,
  answer: unknown,
  rerecognize: (answer: unknown, facts?: Record<string, unknown>) => IntentResult = (answer, facts) =>
    recognizeIntent(pending.intent.agentId ?? "docs-agent", answer, facts),
  facts: Record<string, unknown> = {},
): IntentResult {
  const recordValue = record(answer)
  const answerText = textOf(recordValue)
  const previousScope = pending.intent.scope
  const mergedScope = { ...previousScope, ...scopeOf(recordValue) }
  const targetChanged =
    (typeof mergedScope.docPath === "string" && mergedScope.docPath !== previousScope.docPath) ||
    JSON.stringify(mergedScope.taskRef ?? null) !== JSON.stringify(previousScope.taskRef ?? null) ||
    JSON.stringify(mergedScope.requirementIds ?? null) !== JSON.stringify(previousScope.requirementIds ?? null)
  if (targetChanged) {
    // 答案更换了文档/任务/需求范围：不得继续沿用旧 objective、缺失项或恢复候选意图。
    return rerecognize({ ...recordValue, scope: mergedScope, text: answerText || pending.intent.objective }, facts)
  }
  return {
    ...pending.intent,
    objective: answerText || pending.intent.objective,
    scope: mergedScope,
    missingInputs: [],
    clarifyingQuestion: undefined,
    disposition: "execute",
    source: "explicit",
  }
}
